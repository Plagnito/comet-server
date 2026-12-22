// Post-quantique, étape 2 (docs/post-quantique.md) : le VRAI module de l'appareil
// (client/src/migration-pq.js) ré-enveloppe en X-Wing les clés déjà stockées, contre le vrai
// serveur (routes/cles-pq.js).
//
// Ce que ces tests protègent :
//   • une clé laissée en RSA dans une des sources (courrier, coffre, canal, boîte partagée,
//     agenda, tâche) ;
//   • une clé remplacée par une enveloppe qui ne redonne pas la même clé (contenu perdu) ;
//   • une clé d'un AUTRE compte touchée ;
//   • une clé remplacée alors qu'elle a changé entre la lecture et l'écriture.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import * as cc from '../../client/src/crypto.js';
import { migrerClesVersPQ } from '../../client/src/migration-pq.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken, hashPassword } from '../src/auth.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const appelPour = (jeton) => ({
  get: async (c) => (await request(app).get(`/api${c}`).set(auth(jeton))).body,
  post: async (c, corps) => (await request(app).post(`/api${c}`).set(auth(jeton)).send(corps)).body,
});

async function compte(email, avecPq) {
  const kdf = cc.nouveauKdf();
  const cles = await cc.deriverCles('mdp-migration', kdf);
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  if (avecPq) cc.creerClePQ(kp.privateKey);
  const id = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, kdf, password_set, pq_public_key)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(email, email, hashPassword(cles.authKey), publicKey,
    await cc.envelopperClePriveeV2(kp.privateKey, cles.wrapKey), JSON.stringify(kdf), cc.clePubliquePQ(kp.privateKey)).lastInsertRowid);
  return { id, email, privee: kp.privateKey, publicKey, jeton: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) };
}

const A = {}; // ce que Zoé a stocké, en RSA, avant la migration
let zoe, yann;

beforeAll(async () => {
  cc.oublierClesPQ(); // aucune clé X-Wing retenue : tout ce qui suit s'enveloppe en RSA
  zoe = await compte('pqm-zoe@comet.mail', true);
  yann = await compte('pqm-yann@comet.mail', false);
  const pour = { [zoe.email]: zoe.publicKey, [yann.email]: yann.publicKey };

  // Trois courriers (pour passer plusieurs pages), lus par Zoé ET Yann.
  A.messages = [];
  for (const sujet of ['un', 'deux', 'trois']) {
    const m = await cc.encryptMessage({ subject: sujet, body: `corps ${sujet}` }, pour);
    const id = Number(db.prepare("INSERT INTO messages (sender_id, thread_id, subject, body, ciphertext, iv, is_sent) VALUES (?, ?, '', '', ?, ?, 1)")
      .run(zoe.id, `t-${sujet}`, m.ciphertext, m.iv).lastInsertRowid);
    db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?), (?, ?, ?)').run(id, zoe.id, m.keys[zoe.email], id, yann.id, m.keys[yann.email]);
    A.messages.push({ id, m, sujet });
  }
  // Coffre.
  const v = await cc.encryptMessage({ secret: 'code du portail' }, { [zoe.email]: zoe.publicKey });
  A.coffre = { id: Number(db.prepare('INSERT INTO vault_entries (owner_id, ciphertext, iv, enc_key) VALUES (?, ?, ?, ?)').run(zoe.id, v.ciphertext, v.iv, v.keys[zoe.email]).lastInsertRowid), v };
  // Canal.
  A.canalCle = cc.randomChannelKey();
  A.canal = Number(db.prepare("INSERT INTO channels (name, created_by) VALUES ('pqm', ?)").run(zoe.id).lastInsertRowid);
  db.prepare('INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, ?)').run(A.canal, zoe.id, await cc.wrapKeyFor(A.canalCle, zoe.publicKey));
  // Boîte partagée.
  A.boiteCle = cc.randomChannelKey();
  db.prepare("INSERT INTO shared_mailbox_members (box_id, user_id, enc_key, role) VALUES (?, ?, ?, 'owner')").run(yann.id, zoe.id, await cc.wrapKeyFor(A.boiteCle, zoe.publicKey));
  // Agenda et tâche chiffrés, avec Yann comme second lecteur.
  A.evCle = cc.randomChannelKey();
  const ev = await cc.encryptWithKeyB64({ title: 'Rendez-vous' }, A.evCle);
  A.ev = Number(db.prepare("INSERT INTO events (owner_id, title, starts_at, ends_at, chiffre) VALUES (?, '', '2034-01-01T10:00', '2034-01-01T11:00', ?)")
    .run(zoe.id, JSON.stringify({ v: 1, ct: ev.ciphertext, iv: ev.iv, cles: { [zoe.id]: await cc.wrapKeyFor(A.evCle, zoe.publicKey), [yann.id]: await cc.wrapKeyFor(A.evCle, yann.publicKey) } })).lastInsertRowid);
  A.tacheCle = cc.randomChannelKey();
  const ta = await cc.encryptWithKeyB64({ title: 'Payer' }, A.tacheCle);
  A.tache = Number(db.prepare("INSERT INTO tasks (owner_id, title, chiffre) VALUES (?, '', ?)")
    .run(zoe.id, JSON.stringify({ v: 1, ct: ta.ciphertext, iv: ta.iv, cles: { [zoe.id]: await cc.wrapKeyFor(A.tacheCle, zoe.publicKey) } })).lastInsertRowid);
  // Une clé abîmée : elle ne s'ouvre pas, elle doit rester telle quelle.
  A.abimee = (await cc.wrapKeyFor(cc.randomChannelKey(), yann.publicKey)); // pas pour Zoé
  A.canalAbime = Number(db.prepare("INSERT INTO channels (name, created_by) VALUES ('pqm-abime', ?)").run(zoe.id).lastInsertRowid);
  db.prepare('INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, ?)').run(A.canalAbime, zoe.id, A.abimee);
}, 60_000);

describe('ré-envelopper ce qui est déjà stocké', () => {
  it('refuse tant que le compte n’a pas de clé X-Wing', async () => {
    const r = await request(app).get('/api/cles-pq').set(auth(yann.jeton));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('pq_absente');
  });

  it('passe toutes les sources de Zoé en X-Wing, par pages, et chaque contenu se relit', async () => {
    const avant = (await request(app).get('/api/cles-pq').set(auth(zoe.jeton))).body.restant;
    expect(avant).toBe(9); // 3 courriers, coffre, 2 canaux, boîte partagée, événement, tâche
    const progres = [];
    const r = await migrerClesVersPQ({ privateKey: zoe.privee, cleRsa: zoe.publicKey, limite: 2, appel: appelPour(zoe.jeton), surProgres: (f) => progres.push(f) });
    expect(r).toEqual({ faits: 8, echecs: 1 });
    expect(progres.length).toBeGreaterThan(3);

    for (const { id, m, sujet } of A.messages) {
      const k = db.prepare('SELECT enc_key FROM message_keys WHERE message_id = ? AND user_id = ?').get(id, zoe.id).enc_key;
      expect(k.startsWith('xw1:')).toBe(true);
      expect((await cc.decryptMessage(m.ciphertext, m.iv, k, zoe.privee)).subject).toBe(sujet);
    }
    const kv = db.prepare('SELECT enc_key FROM vault_entries WHERE id = ?').get(A.coffre.id).enc_key;
    expect((await cc.decryptMessage(A.coffre.v.ciphertext, A.coffre.v.iv, kv, zoe.privee)).secret).toBe('code du portail');
    expect(await cc.unwrapKey(db.prepare('SELECT enc_key FROM channel_members WHERE channel_id = ? AND user_id = ?').get(A.canal, zoe.id).enc_key, zoe.privee)).toBe(A.canalCle);
    expect(await cc.unwrapKey(db.prepare('SELECT enc_key FROM shared_mailbox_members WHERE user_id = ?').get(zoe.id).enc_key, zoe.privee)).toBe(A.boiteCle);
    const ev = JSON.parse(db.prepare('SELECT chiffre FROM events WHERE id = ?').get(A.ev).chiffre);
    expect(await cc.unwrapKey(ev.cles[zoe.id], zoe.privee)).toBe(A.evCle);
    const ta = JSON.parse(db.prepare('SELECT chiffre FROM tasks WHERE id = ?').get(A.tache).chiffre);
    expect(await cc.unwrapKey(ta.cles[zoe.id], zoe.privee)).toBe(A.tacheCle);

    // La clé abîmée est restée telle quelle ; il ne reste qu'elle.
    expect(db.prepare('SELECT enc_key FROM channel_members WHERE channel_id = ?').get(A.canalAbime).enc_key).toBe(A.abimee);
    expect((await request(app).get('/api/cles-pq').set(auth(zoe.jeton))).body.restant).toBe(1);
  });

  it('ne touche à rien de ce qui appartient à Yann', async () => {
    for (const { id } of A.messages) {
      expect(db.prepare('SELECT enc_key FROM message_keys WHERE message_id = ? AND user_id = ?').get(id, yann.id).enc_key.startsWith('xw1:')).toBe(false);
    }
    const ev = JSON.parse(db.prepare('SELECT chiffre FROM events WHERE id = ?').get(A.ev).chiffre);
    expect(ev.cles[yann.id].startsWith('xw1:')).toBe(false);
    expect(await cc.unwrapKey(ev.cles[yann.id], yann.privee)).toBe(A.evCle);
  });

  it('refuse une clé qui a changé entre-temps, et tout ce qui n’est pas une enveloppe X-Wing', async () => {
    const k = cc.randomChannelKey();
    const ch = Number(db.prepare("INSERT INTO channels (name, created_by) VALUES ('pqm-course', ?)").run(zoe.id).lastInsertRowid);
    cc.oublierClesPQ();
    const rsa = await cc.wrapKeyFor(k, zoe.publicKey);
    db.prepare('INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, ?)').run(ch, zoe.id, rsa);
    cc.noterMaClePQ(zoe.publicKey, zoe.privee);
    const nouvelle = await cc.wrapKeyFor(k, zoe.publicKey);
    const perime = await request(app).post('/api/cles-pq').set(auth(zoe.jeton)).send({ elements: [{ t: 'c', id: ch, ancienne: 'autre-chose', nouvelle }] });
    expect(perime.body.remplaces).toBe(0);
    const enClair = await request(app).post('/api/cles-pq').set(auth(zoe.jeton)).send({ elements: [{ t: 'c', id: ch, ancienne: rsa, nouvelle: rsa }] });
    expect(enClair.body.remplaces).toBe(0);
    const autreCompte = await request(app).post('/api/cles-pq').set(auth(zoe.jeton)).send({ elements: [{ t: 'm', id: A.messages[0].id, ancienne: db.prepare('SELECT enc_key FROM message_keys WHERE message_id = ? AND user_id = ?').get(A.messages[0].id, yann.id).enc_key, nouvelle }] });
    expect(autreCompte.body.remplaces).toBe(0);
    expect(db.prepare('SELECT enc_key FROM channel_members WHERE channel_id = ?').get(ch).enc_key).toBe(rsa);
  });
});
