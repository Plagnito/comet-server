// Clé post-quantique X-Wing (docs/post-quantique.md) : le VRAI code de l'appareil
// (client/src/crypto.js, exécuté dans Node) contre le vrai serveur.
//
// Ce que ces tests protègent :
//   • un contenu chiffré pour un destinataire qui a une clé X-Wing certifiée, mais enveloppé
//     quand même en RSA (que casserait un ordinateur quantique futur) ;
//   • une clé X-Wing glissée par le serveur (sans le certificat de l'identité) qu'un appareil
//     utiliserait : le serveur lirait alors tout ;
//   • un changement de mot de passe qui perdrait la graine X-Wing : ce qui a été chiffré pour
//     elle deviendrait illisible sur tous les appareils ;
//   • une clé X-Wing restée publiée après le remplacement de la clé RSA.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import * as cc from '../../client/src/crypto.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken, hashPassword } from '../src/auth.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const MDP = 'mot-de-passe-post-quantique';
const comptes = {};

/** Un compte en connexion protégée (KDF v2), avec sa clé RSA et son identité de signature. */
async function compte(email) {
  const kdf = cc.nouveauKdf();
  const cles = await cc.deriverCles(MDP, kdf);
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const id = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, kdf, password_set)
    VALUES (?, ?, ?, ?, ?, ?, 1)`).run(email, email, hashPassword(cles.authKey), publicKey,
    await cc.envelopperClePriveeV2(kp.privateKey, cles.wrapKey), JSON.stringify(kdf)).lastInsertRowid);
  const identite = await cc.creerIdentiteSignature(kp.privateKey);
  db.prepare('UPDATE users SET sign_public_key = ?, enc_sign_key = ?, cert_cle_chiffrement = ? WHERE id = ?')
    .run(identite.publicKey, identite.enveloppe, await cc.certifierCle(identite, publicKey), id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return { id, email, kdf, cles, privee: kp.privateKey, publicKey, identite, jeton: signToken(u) };
}

/** Ce que fait l'appareil à la connexion (auth.jsx, preparerClePQ). */
async function publierClePQ(c) {
  const pq = cc.creerClePQ(c.privee);
  return request(app).put('/api/users/cle-pq').set(auth(c.jeton)).send({
    pqPublicKey: pq, certPq: await cc.certifierClePQ(c.identite, c.publicKey, pq),
    encPrivateKey: await cc.envelopperClePriveeV2(c.privee, c.cles.wrapKey),
  });
}

beforeAll(async () => {
  comptes.alice = await compte('pq-alice@comet.mail');
  comptes.bruno = await compte('pq-bruno@comet.mail');
  comptes.carla = await compte('pq-carla@comet.mail'); // reste sur RSA (appareil ancien)
});

describe('la clé X-Wing du compte', () => {
  it('se publie avec son certificat, et sa graine voyage dans l’enveloppe du mot de passe', async () => {
    for (const c of [comptes.alice, comptes.bruno]) {
      const r = await publierClePQ(c);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const ligne = db.prepare('SELECT pq_public_key, cert_pq, enc_private_key FROM users WHERE id = ?').get(comptes.alice.id);
    expect(ligne.pq_public_key).toBe(cc.clePubliquePQ(comptes.alice.privee));
    expect(JSON.parse(ligne.enc_private_key).pq).toBeTruthy();
    // Un autre appareil qui ouvre l'enveloppe retrouve la même clé X-Wing.
    const ailleurs = await cc.deballerClePriveeV2(ligne.enc_private_key, comptes.alice.cles.wrapKey);
    expect(cc.clePubliquePQ(ailleurs)).toBe(ligne.pq_public_key);
  });

  it('refuse un certificat faux, une enveloppe sans la graine, et le remplacement d’une clé publiée', async () => {
    const c = comptes.carla;
    const pq = cc.creerClePQ(c.privee);
    const faux = await cc.certifierClePQ(comptes.bruno.identite, c.publicKey, pq);
    const env = await cc.envelopperClePriveeV2(c.privee, c.cles.wrapKey);
    const r1 = await request(app).put('/api/users/cle-pq').set(auth(c.jeton)).send({ pqPublicKey: pq, certPq: faux, encPrivateKey: env });
    expect(r1.status).toBe(400);
    const sansGraine = JSON.stringify({ ...JSON.parse(env), pq: undefined });
    const r2 = await request(app).put('/api/users/cle-pq').set(auth(c.jeton))
      .send({ pqPublicKey: pq, certPq: await cc.certifierClePQ(c.identite, c.publicKey, pq), encPrivateKey: sansGraine });
    expect(r2.body.code).toBe('pq_manquant');
    // Alice a déjà la sienne : une autre clé est refusée.
    const autre = await cc.generateKeyPair();
    cc.creerClePQ(autre.privateKey);
    const pq2 = cc.clePubliquePQ(autre.privateKey);
    const r3 = await request(app).put('/api/users/cle-pq').set(auth(comptes.alice.jeton)).send({
      pqPublicKey: pq2, certPq: await cc.certifierClePQ(comptes.alice.identite, comptes.alice.publicKey, pq2),
      encPrivateKey: await cc.envelopperClePriveeV2(comptes.alice.privee, comptes.alice.cles.wrapKey),
    });
    expect(r3.body.code).toBe('cle_pq_existe');
    // Carla reste sans clé X-Wing pour la suite.
    expect(db.prepare('SELECT pq_public_key FROM users WHERE id = ?').get(c.id).pq_public_key).toBeNull();
  });
});

describe('chiffrer pour quelqu’un', () => {
  it('X-Wing pour qui en a une certifiée, RSA pour les autres ; chacun ouvre avec SA clé', async () => {
    const r = await request(app).get('/api/users/recipients?emails=pq-bruno@comet.mail,pq-carla@comet.mail').set(auth(comptes.alice.jeton));
    const bruno = r.body.recipients.find((x) => x.email === 'pq-bruno@comet.mail');
    expect(bruno.pqPublicKey).toBeTruthy();
    expect(await cc.noterClesPQ(r.body.recipients)).toBe(1);
    const parAdresse = Object.fromEntries(r.body.recipients.map((x) => [x.email, x.publicKey]));
    const m = await cc.encryptMessage({ subject: 'Plan', body: 'secret' }, parAdresse);
    expect(m.keys['pq-bruno@comet.mail'].startsWith('xw1:')).toBe(true);
    expect(m.keys['pq-carla@comet.mail'].startsWith('xw1:')).toBe(false);
    expect((await cc.decryptMessage(m.ciphertext, m.iv, m.keys['pq-bruno@comet.mail'], comptes.bruno.privee)).body).toBe('secret');
    expect((await cc.decryptMessage(m.ciphertext, m.iv, m.keys['pq-carla@comet.mail'], comptes.carla.privee)).body).toBe('secret');
    // wrapKeyFor / unwrapKey (canaux, agenda, contacts…) suivent la même règle.
    const k = cc.randomChannelKey();
    const w = await cc.wrapKeyFor(k, bruno.publicKey);
    expect(w.startsWith('xw1:')).toBe(true);
    expect(await cc.unwrapKey(w, comptes.bruno.privee)).toBe(k);
    // Sans la graine X-Wing (appareil ancien), le message le dit au lieu de planter en silence.
    const sansPq = await cc.generateKeyPair();
    await expect(cc.unwrapKey(w, sansPq.privateKey)).rejects.toThrow(/post-quantique/);
  });

  it('une clé X-Wing glissée par le serveur, sans le certificat de l’identité, est ignorée', async () => {
    cc.oublierClesPQ();
    const intrus = await cc.generateKeyPair();
    const pqIntrus = cc.creerClePQ(intrus.privateKey);
    const n = await cc.noterClesPQ([{
      publicKey: comptes.carla.publicKey, pqPublicKey: pqIntrus, signPublicKey: comptes.carla.identite.publicKey,
      certPq: await cc.certifierClePQ(comptes.bruno.identite, comptes.carla.publicKey, pqIntrus),
    }]);
    expect(n).toBe(0);
    expect((await cc.wrapKeyFor(cc.randomChannelKey(), comptes.carla.publicKey)).startsWith('xw1:')).toBe(false);
  });

  it('l’agenda chiffré accepte les clés X-Wing', async () => {
    await cc.noterClesPQ((await request(app).get('/api/users/recipients?emails=pq-bruno@comet.mail').set(auth(comptes.alice.jeton))).body.recipients);
    cc.noterMaClePQ(comptes.alice.publicKey, comptes.alice.privee);
    const cle = cc.randomChannelKey();
    const { ciphertext, iv } = await cc.encryptWithKeyB64({ title: 'Comité', description: '', location: '' }, cle);
    const chiffre = { v: 1, ct: ciphertext, iv, cles: {
      'pq-alice@comet.mail': await cc.wrapKeyFor(cle, comptes.alice.publicKey),
      'pq-bruno@comet.mail': await cc.wrapKeyFor(cle, comptes.bruno.publicKey),
    } };
    expect(Object.values(chiffre.cles).every((x) => x.startsWith('xw1:'))).toBe(true);
    const r = await request(app).post('/api/calendar').set(auth(comptes.alice.jeton))
      .send({ chiffre, startsAt: '2033-03-01T10:00', endsAt: '2033-03-01T11:00', invitees: ['pq-bruno@comet.mail'] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const vus = await request(app).get('/api/calendar?from=2033-03-01&to=2033-03-02').set(auth(comptes.bruno.jeton));
    const ev = vus.body.events.find((e) => e.id === r.body.event.id);
    const ouverte = await cc.unwrapKey(ev.chiffre.cle, comptes.bruno.privee);
    expect((await cc.decryptWithKeyB64(ev.chiffre.ct, ev.chiffre.iv, ouverte)).title).toBe('Comité');
  });
});

describe('perte de la clé post-quantique d’un correspondant', () => {
  // Les destinataires tels que /api/users/recipients les rend ; un serveur qui voudrait
  // forcer RSA seul n'aurait qu'à omettre pqPublicKey (ou à fausser certPq).
  const destinataires = async (qui) => (await request(app).get(`/api/users/recipients?emails=${qui}`).set(auth(comptes.alice.jeton))).body.recipients;

  it('chiffré en X-Wing : l’adresse est rendue pour être retenue, rien à demander', async () => {
    cc.oublierClesPQ();
    const r = await cc.verifierClesDestinataires(await destinataires('pq-bruno@comet.mail'), { retenue: () => null, certifie: () => false, pqVue: () => false });
    expect(r.pqCertifiees).toEqual(['pq-bruno@comet.mail']);
    expect(r.confirmations).toEqual([]);
  });

  it('la clé X-Wing disparaît (ou perd son certificat) : l’envoi demande confirmation', async () => {
    for (const altere of [(d) => ({ ...d, pqPublicKey: undefined, certPq: undefined }), (d) => ({ ...d, certPq: d.certificat })]) {
      cc.oublierClesPQ();
      const recus = (await destinataires('pq-bruno@comet.mail')).map(altere);
      const r = await cc.verifierClesDestinataires(recus, { retenue: () => null, certifie: () => false, pqVue: (a) => a === 'pq-bruno@comet.mail' });
      expect(r.erreurs).toEqual([]);
      expect(r.pqCertifiees).toEqual([]);
      expect(r.confirmations.join(' ')).toMatch(/pq-bruno@comet\.mail avait une clé post-quantique/);
      // Et c'est bien vrai : le message partirait en RSA.
      expect((await cc.wrapKeyFor(cc.randomChannelKey(), recus[0].publicKey)).startsWith('xw1:')).toBe(false);
    }
  });

  it('jamais vue en X-Wing (appareil ancien) : rien à signaler', async () => {
    cc.oublierClesPQ();
    const r = await cc.verifierClesDestinataires(await destinataires('pq-carla@comet.mail'), { retenue: () => null, certifie: () => false, pqVue: () => false });
    expect(r.confirmations).toEqual([]);
    expect(r.pqCertifiees).toEqual([]);
  });

  it('clé déjà retenue par la liste des clés X-Wing : pas de fausse alerte si la réponse l’omet', async () => {
    cc.oublierClesPQ();
    const recus = await destinataires('pq-bruno@comet.mail');
    await cc.noterClesPQ(recus);
    const r = await cc.verifierClesDestinataires(recus.map((d) => ({ ...d, pqPublicKey: undefined })), { retenue: () => null, certifie: () => false, pqVue: () => true });
    expect(r.confirmations).toEqual([]);
    expect(r.pqCertifiees).toEqual(['pq-bruno@comet.mail']);
  });
});

describe('changer de mot de passe ou de clé', () => {
  it('une enveloppe qui a perdu la graine X-Wing est refusée ; celle qui la porte passe', async () => {
    const c = comptes.bruno;
    const kdf2 = cc.nouveauKdf();
    const c2 = await cc.deriverCles('nouveau-mot-de-passe-pq', kdf2);
    // Ce que ferait un appareil ancien : re-sceller la seule clé RSA.
    const pkcs8 = await globalThis.crypto.subtle.exportKey('pkcs8', c.privee);
    const nue = await globalThis.crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
    const ancienne = await request(app).post('/api/auth/set-password').set(auth(c.jeton)).send({
      currentPassword: c.cles.authKey, newPassword: c2.authKey, kdf: kdf2, encPrivateKey: await cc.envelopperClePriveeV2(nue, c2.wrapKey),
    });
    expect(ancienne.status).toBe(400);
    expect(ancienne.body.code).toBe('pq_manquant');
    const bonne = await request(app).post('/api/auth/set-password').set(auth(c.jeton)).send({
      currentPassword: c.cles.authKey, newPassword: c2.authKey, kdf: kdf2, encPrivateKey: await cc.envelopperClePriveeV2(c.privee, c2.wrapKey),
    });
    expect(bonne.status, JSON.stringify(bonne.body)).toBe(200);
    const env = db.prepare('SELECT enc_private_key FROM users WHERE id = ?').get(c.id).enc_private_key;
    expect(cc.clePubliquePQ(await cc.deballerClePriveeV2(env, c2.wrapKey))).toBe(cc.clePubliquePQ(c.privee));
  });

  it('remplacer la clé RSA retire la clé X-Wing publiée', async () => {
    const autre = await cc.generateKeyPair();
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(await cc.exportPublicKey(autre), comptes.alice.id);
    expect(db.prepare('SELECT pq_public_key, cert_pq FROM users WHERE id = ?').get(comptes.alice.id)).toEqual({ pq_public_key: null, cert_pq: null });
  });
});
