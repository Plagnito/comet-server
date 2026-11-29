// Signature de l'auteur (docs/signature-auteur.md) : publication de la clé, distribution,
// effacement quand la clé RSA change, et implémentation de référence contre le vecteur
// commun que les applications Android et Entreprise doivent retrouver.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID, generateKeyPairSync, createPrivateKey, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import * as S from '../src/services/signature-auteur.js';

const V = JSON.parse(readFileSync(new URL('../../docs/vecteur-signature-v1.json', import.meta.url), 'utf8'));

function compte(prefixe) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const pk = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key) VALUES (?, ?, ?, ?, 'env')")
    .run(email, prefixe, hashPassword('Comet-Signe-Solide-42!'), pk).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, privateKey, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
function identite(u) {
  const graine = randomBytes(32);
  return { graine, publicKey: S.paireDepuisGraine(graine).publique, enveloppe: S.scellerGraine(graine, S.materielPrive(u.privateKey)) };
}
const publier = (u, corps) => request(app).post('/api/users/cle-signature').set('Authorization', `Bearer ${u.token}`).send(corps);

describe('publication de la clé de signature', () => {
  it('publie une fois, accepte la répétition identique, refuse un remplacement', async () => {
    const lea = compte('lea');
    const a = identite(lea), b = identite(lea);
    expect((await publier(lea, a)).status).toBe(201);
    expect((await publier(lea, a)).status).toBe(200);
    const r = await publier(lea, b);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('cle_signature_existe');
    expect(r.body.signPublicKey).toBe(a.publicKey); // l'appareil reprend la clé existante
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${lea.token}`);
    expect(me.body).toMatchObject({ signPublicKey: a.publicKey, encSignKey: a.enveloppe });
  });

  it('refuse une clé ou une enveloppe mal formée', async () => {
    const lea = compte('lea');
    const a = identite(lea);
    for (const corps of [
      { ...a, publicKey: 'AAAA' },
      { ...a, publicKey: Buffer.alloc(44).toString('base64') },
      { ...a, enveloppe: '{"v":1,"iv":"AAAA","data":"AAAA"}' },
      { ...a, enveloppe: 'pas du json' },
      { publicKey: a.publicKey },
    ]) expect((await publier(lea, corps)).status).toBe(400);
  });

  it('une boîte partagée ou un compte sans clé RSA ne publie pas', async () => {
    const boite = compte('boite');
    db.prepare('UPDATE users SET is_box = 1 WHERE id = ?').run(boite.id);
    expect((await publier(boite, identite(boite))).status).toBe(409);
  });

  it('remplacer la clé RSA efface la clé de signature, et l’appareil peut en publier une neuve', async () => {
    const lea = compte('lea');
    expect((await publier(lea, identite(lea))).status).toBe(201);
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), lea.id);
    expect(db.prepare('SELECT sign_public_key, enc_sign_key FROM users WHERE id = ?').get(lea.id)).toEqual({ sign_public_key: null, enc_sign_key: null });
    expect((await publier(lea, identite(lea))).status).toBe(201);
  });

  it('une mise à jour qui fournit sa propre enveloppe la garde (rotation future)', async () => {
    const lea = compte('lea');
    const a = identite(lea);
    expect((await publier(lea, a)).status).toBe(201);
    db.prepare('UPDATE users SET public_key = ?, enc_sign_key = ? WHERE id = ?').run('autre-cle', 'enveloppe-rescellee', lea.id);
    expect(db.prepare('SELECT sign_public_key, enc_sign_key FROM users WHERE id = ?').get(lea.id)).toEqual({ sign_public_key: a.publicKey, enc_sign_key: 'enveloppe-rescellee' });
  });
});

describe('distribution', () => {
  it('/users/keys donne les clés de signature sur demande, et rien de neuf sinon', async () => {
    const lea = compte('lea'), marc = compte('marc');
    const a = identite(marc);
    await publier(marc, a);
    const avec = await request(app).get(`/api/users/keys?signature=1&emails=${marc.email},inconnu@comet.mail`).set('Authorization', `Bearer ${lea.token}`);
    expect(avec.body.signatureKeys).toEqual({ [marc.email]: a.publicKey, 'inconnu@comet.mail': null });
    const sans = await request(app).get(`/api/users/keys?emails=${marc.email}`).set('Authorization', `Bearer ${lea.token}`);
    expect(Object.keys(sans.body)).toEqual(['keys']);
  });

  it('le message lu porte la clé de signature de son expéditeur', async () => {
    const lea = compte('lea'), marc = compte('marc');
    const a = identite(marc);
    await publier(marc, a);
    const envoi = await request(app).post('/api/mail').set('Authorization', `Bearer ${marc.token}`)
      .send({ encrypted: true, to: [lea.email], ciphertext: 'Y2hpZmZyZQ==', iv: 'aXY=', keys: { [lea.email]: 'Y2xl' } });
    expect(envoi.status).toBe(201);
    const liste = await request(app).get('/api/mail?folder=inbox').set('Authorization', `Bearer ${lea.token}`);
    const item = liste.body.items.find((m) => m.messageId === envoi.body.message.id);
    expect(item.from.signPublicKey).toBe(a.publicKey);
  });
});

describe('implémentation de référence et vecteur commun', () => {
  const rsa = createPrivateKey({ key: Buffer.from(V.rsaPkcs8, 'base64'), format: 'der', type: 'pkcs8' });
  const d = S.materielPrive(rsa);
  const graine = Buffer.from(V.graine, 'base64');

  it('retrouve chaque champ du vecteur', () => {
    expect(d.toString('base64')).toBe(V.materiel);
    expect(S.cleSceau(d).toString('base64')).toBe(V.cleSceau);
    expect(S.paireDepuisGraine(graine).publique).toBe(V.clePublique);
    expect(S.scellerGraine(graine, d, Buffer.from(V.ivEnveloppe, 'base64'))).toBe(V.enveloppe);
    expect(S.lecteursCanoniques(V.lecteurs)).toEqual(V.lecteursCanoniques);
    expect(S.signerContenu(V.objet, { lecteurs: V.lecteurs, date: V.date, graine })).toBe(V.clairSigne);
    expect(JSON.parse(V.clairSigne).signe.contenu).toBe(JSON.stringify(V.objet));
    expect(S.texteASigner({ ...JSON.parse(V.clairSigne).signe })).toBe(V.texteASigner);
  });

  it('ouvre l’enveloppe avec la bonne clé RSA, et seulement avec elle', () => {
    expect(S.ouvrirGraine(V.enveloppe, d).equals(graine)).toBe(true);
    const autre = S.materielPrive(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey);
    expect(() => S.ouvrirGraine(V.enveloppe, autre)).toThrow();
    const e = JSON.parse(V.enveloppe);
    const altere = Buffer.from(e.data, 'base64'); altere[0] ^= 1;
    expect(() => S.ouvrirGraine(JSON.stringify({ ...e, data: altere.toString('base64') }), d)).toThrow();
  });

  it('la signature tient, et toute retouche la casse', () => {
    const signe = JSON.parse(V.clairSigne).signe;
    expect(S.verifierSignature(signe)).toBe(true);
    expect(S.verifierSignature({ ...signe, contenu: signe.contenu.replace('Ligne 1', 'Ligne 9') })).toBe(false);
    expect(S.verifierSignature({ ...signe, lecteurs: [...signe.lecteurs, 'intrus@comet.mail'] })).toBe(false);
    expect(S.verifierSignature({ ...signe, date: '2026-11-21T12:00:00.000Z' })).toBe(false);
    expect(S.verifierSignature({ ...signe, cle: S.paireDepuisGraine(randomBytes(32)).publique })).toBe(false);
    expect(S.verifierSignature({ ...signe, lecteurs: ['a,b@comet.mail'] })).toBe(false);
  });
});
