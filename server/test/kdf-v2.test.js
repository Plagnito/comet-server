// Connexion protégée (KDF v2), de bout en bout, avec la VRAIE cryptographie du client.
//
// Avant : le mot de passe partait au serveur à chaque connexion ET dérivait la clé qui
// enveloppe la clé privée stockée sur ce même serveur — qui avait donc tout pour lire le
// courrier « chiffré de bout en bout ». Ces tests vérifient la migration d'un compte
// existant, qu'après elle le mot de passe n'ouvre plus rien côté serveur, et que les
// chemins de preuve (2FA, changement de mot de passe) suivent.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { verifyPassword } from '../src/auth.js';
import {
  generateKeyPair, exportPublicKey, wrapPrivateKey, nouveauKdf, deriverCles,
  envelopperClePriveeV2, deballerClePriveeV2, encryptMessage, decryptMessage,
} from '../../client/src/crypto.js';

const EMAIL = 'lea@comet.mail';
const PASSWORD = 'comet1234';
const ligne = () => db.prepare('SELECT * FROM users WHERE email = ?').get(EMAIL);
const prelogin = (email) => request(app).post('/api/auth/prelogin').send({ email });
const login = (body) => request(app).post('/api/auth/login').send({ email: EMAIL, ...body });
const post = (route, token, body) => request(app).post(`/api/auth/${route}`).set('Authorization', `Bearer ${token}`).send(body);

let kp, publicKey;

beforeAll(async () => {
  // Léa est un compte « ancien » : clé privée enveloppée par le mot de passe lui-même.
  kp = await generateKeyPair();
  publicKey = await exportPublicKey(kp);
  db.prepare('UPDATE users SET public_key = ?, enc_private_key = ?, kdf = NULL WHERE email = ?')
    .run(publicKey, await wrapPrivateKey(kp, PASSWORD), EMAIL);
});

describe('POST /auth/prelogin', () => {
  it('un compte ancien n’a pas de paramètres (null)', async () => {
    const r = await prelogin(EMAIL);
    expect(r.status).toBe(200);
    expect(r.body.kdf).toBeNull();
  });

  it('une adresse inconnue reçoit une réponse stable et plausible, jamais « inconnu »', async () => {
    const vues = [];
    for (let i = 0; i < 24; i++) {
      const email = `personne-${i}@comet.mail`;
      const a = (await prelogin(email)).body.kdf;
      const b = (await prelogin(email)).body.kdf;
      expect(b).toEqual(a); // déterministe : redemander ne trahit rien
      if (a) expect(a).toMatchObject({ v: 2, alg: 'PBKDF2-SHA256', iter: 600000 });
      vues.push(a === null);
    }
    // Les deux formes existent, comme dans la vraie population pendant la migration.
    expect(vues).toContain(true);
    expect(vues).toContain(false);
  });
});

describe('Migration d’un compte ancien', () => {
  let token, kdf, cles;

  it('la connexion à l’ancienne marche encore, une dernière fois', async () => {
    const r = await login({ password: PASSWORD, protocole: 2 });
    expect(r.status).toBe(200);
    expect(r.body.kdf).toBeNull();
    token = r.body.token;
    kdf = nouveauKdf();
    cles = await deriverCles(PASSWORD, kdf);
  });

  it('refuse sans le bon mot de passe actuel', async () => {
    const env = await envelopperClePriveeV2(kp.privateKey, cles.wrapKey);
    const r = await post('kdf-upgrade', token, { currentPassword: 'pas-le-bon', kdf, authKey: cles.authKey, encPrivateKey: env });
    expect(r.status).toBe(403);
    expect(ligne().kdf).toBeNull();
  });

  it('refuse une enveloppe restée à l’ancien format (le compte deviendrait illisible)', async () => {
    const r = await post('kdf-upgrade', token, { currentPassword: PASSWORD, kdf, authKey: cles.authKey, encPrivateKey: await wrapPrivateKey(kp, PASSWORD) });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('envelope_mismatch');
  });

  it('refuse des paramètres affaiblis', async () => {
    const r = await post('kdf-upgrade', token, { currentPassword: PASSWORD, kdf: { ...kdf, iter: 1000 }, authKey: cles.authKey, encPrivateKey: 'x' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('kdf_invalid');
  });

  it('migre : le serveur ne garde plus rien qui dérive du mot de passe en clair', async () => {
    const env = await envelopperClePriveeV2(kp.privateKey, cles.wrapKey);
    const r = await post('kdf-upgrade', token, { currentPassword: PASSWORD, kdf, authKey: cles.authKey, encPrivateKey: env });
    expect(r.status).toBe(200);
    const u = ligne();
    expect(JSON.parse(u.kdf)).toEqual(kdf);
    expect(verifyPassword(PASSWORD, u.password_hash)).toBe(false);
    expect(verifyPassword(cles.authKey, u.password_hash)).toBe(true);
    expect(JSON.parse(u.enc_private_key).v).toBe(2);
    // La session qui a migré reste valable : rien de ce qu'elle détient n'a changé.
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(200);
  });

  it('ne se refait pas : la suite passe par le changement de mot de passe', async () => {
    const r = await post('kdf-upgrade', token, { currentPassword: PASSWORD, kdf, authKey: cles.authKey, encPrivateKey: 'x' });
    expect(r.status).toBe(409);
  });

  it('prelogin rend désormais les paramètres du compte', async () => {
    expect((await prelogin(EMAIL)).body.kdf).toEqual(kdf);
  });

  it('un ancien client (mot de passe en clair) est refusé et invité à se mettre à jour', async () => {
    const r = await login({ password: PASSWORD });
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/mettez-la à jour/);
  });

  it('le même message vaut pour une adresse inconnue : il ne trahit pas les comptes migrés', async () => {
    const r = await request(app).post('/api/auth/login').send({ email: 'inconnu@comet.mail', password: 'x' });
    expect(r.body.error).toMatch(/mettez-la à jour/);
  });

  it('le client v2 se connecte avec la clé dérivée et déballe sa clé privée lui-même', async () => {
    const pl = (await prelogin(EMAIL)).body.kdf;
    const c = await deriverCles(PASSWORD, pl);
    const r = await login({ password: c.authKey, protocole: 2 });
    expect(r.status).toBe(200);
    expect(r.body.kdf).toEqual(kdf);
    const priv = await deballerClePriveeV2(r.body.encPrivateKey, c.wrapKey);
    const m = await encryptMessage({ subject: 'S', body: 'B' }, { [EMAIL]: publicKey });
    expect(await decryptMessage(m.ciphertext, m.iv, m.keys[EMAIL], priv)).toEqual({ subject: 'S', body: 'B' });
    token = r.body.token;
  });

  it('les preuves de sécurité (2FA) attendent la clé dérivée, plus le mot de passe', async () => {
    expect((await post('2fa/setup', token, { currentPassword: PASSWORD })).status).toBe(403);
    const ok = await post('2fa/setup', token, { currentPassword: cles.authKey });
    expect(ok.status).toBe(200);
    token = ok.body.token;
  });

  it('changer de mot de passe : nouvelle clé, nouveau sel, enveloppe v2 obligatoire', async () => {
    const kdf2 = nouveauKdf();
    const c2 = await deriverCles('Nouveau-Mot-De-Passe-Comete-77', kdf2);
    const mauvais = await post('set-password', token, {
      currentPassword: cles.authKey, newPassword: c2.authKey, kdf: kdf2, encPrivateKey: await wrapPrivateKey(kp, 'x'),
    });
    expect(mauvais.status).toBe(400);
    expect(mauvais.body.code).toBe('envelope_mismatch');

    const r = await post('set-password', token, {
      currentPassword: cles.authKey, newPassword: c2.authKey, kdf: kdf2, encPrivateKey: await envelopperClePriveeV2(kp.privateKey, c2.wrapKey),
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(ligne().kdf)).toEqual(kdf2);
    expect(r.body.kdf).toEqual(kdf2);
    expect(verifyPassword(c2.authKey, ligne().password_hash)).toBe(true);
    token = r.body.token; // un changement de mot de passe révoque les sessions
  });

  it('une clé d’authentification malformée est refusée (le serveur ne juge plus la force)', async () => {
    const r = await post('set-password', token, { currentPassword: 'x', newPassword: 'trop-court', kdf: nouveauKdf(), encPrivateKey: 'x' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('auth_key_invalid');
  });
});

describe('Ancien client sur un compte ancien', () => {
  it('reset-password sans kdf garde l’ancien contrôle de force et refuse une enveloppe v2', async () => {
    const t = (await request(app).post('/api/auth/login').send({ email: 'marc@comet.mail', password: PASSWORD })).body.token;
    const faible = await post('reset-password', t, { newPassword: 'motdepasse', publicKey: 'cA==', encPrivateKey: JSON.stringify({ salt: 'AA==', iv: 'AA==', data: 'AA==' }), confirm: true, currentPassword: PASSWORD });
    expect(faible.body.code).toBe('weak_password');
    const melange = await post('reset-password', t, { newPassword: 'Comet-Nebuleuse-42-Xyz!', publicKey: 'cA==', encPrivateKey: JSON.stringify({ v: 2, iv: 'AA==', data: 'AA==' }), confirm: true, currentPassword: PASSWORD });
    expect(melange.status).toBe(400);
    expect(melange.body.code).toBe('envelope_mismatch');
  });
});
