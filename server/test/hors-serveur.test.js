// L7 — le courrier hors du serveur, obligatoire pour les nouveaux comptes
// (docs/stockage-et-fichiers.md, services/hors-serveur.js).
//
// Ce que ces tests protègent :
//   • un compte d'avant la mesure soumis à ses bornes (la décision vise les nouveaux comptes) ;
//   • un compte L7 qui réussirait à laisser son courrier sur le serveur (« non », ou couper) ;
//   • un message accepté au-delà des bornes du transit — ou refusé SANS que l'expéditeur
//     sache pourquoi ;
//   • le courrier reçu pendant le délai, resté sur le serveur pour toujours ;
//   • un réglage coupé qui continuerait d'imposer quoi que ce soit.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';

process.env.COMET_INSCRIPTION = 'ouverte';
process.env.COMET_BOOTSTRAP_TOKEN = 'test-bootstrap-l7-0123456789abcdef0123';
const { app } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { hashPassword, signToken } = await import('../src/auth.js');
const HS = await import('../src/services/hors-serveur.js');
const { placeDisponible } = await import('../src/services/quota.js');

function compte(prefixe, { l7 = false } = {}) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key) VALUES (?, ?, ?, 'pk', 'env')")
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!')).lastInsertRowid);
  if (l7) HS.marquerCompteNeuf(id);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const envoyer = (de, a, corps = 'Bonjour') => request(app).post('/api/mail').set(auth(de)).send({ to: [a.email], subject: 'Essai', body: corps });
const vieillir = (u, jours) => db.prepare(`UPDATE mail_items SET created_at = datetime('now', '-${jours} days') WHERE user_id = ?`).run(u.id);

beforeAll(() => { process.env.COMET_COURRIER_HORS_SERVEUR = '1'; process.env.COMET_TRANSIT_OCTETS = '20000'; });
afterAll(() => { delete process.env.COMET_COURRIER_HORS_SERVEUR; delete process.env.COMET_TRANSIT_OCTETS; });
beforeEach(() => { process.env.COMET_COURRIER_HORS_SERVEUR = '1'; });

describe('qui est concerné', () => {
  it('un compte créé par l’inscription est marqué ; la page d’inscription le sait', async () => {
    db.prepare("INSERT INTO settings (k, v) VALUES ('bootstrap_complete', '1') ON CONFLICT(k) DO UPDATE SET v = '1'").run();
    expect((await request(app).get('/api/auth/options')).body.courrierHorsServeur).toBe(true);
    const email = `inscrit-${randomUUID().slice(0, 8)}@comet.mail`;
    const r = await request(app).post('/api/auth/register').send({ email, displayName: 'Inscrit', password: 'Lune-Verte!42xQ-Orbite' });
    expect(r.status).toBe(201);
    const id = r.body.user.id;
    expect(id).toBeTruthy();
    expect(HS.horsServeurImpose(id)).toBe(true);
  });

  it('un compte d’avant n’est pas concerné, et le réglage coupé n’impose plus rien', async () => {
    const ancien = compte('ancien');
    expect((await request(app).get('/api/appareils').set(auth(ancien))).body.horsServeur).toBeNull();
    const neuf = compte('neuf', { l7: true });
    expect(HS.horsServeurImpose(neuf.id)).toBe(true);
    process.env.COMET_COURRIER_HORS_SERVEUR = '0';
    expect(HS.horsServeurImpose(neuf.id)).toBe(false);
    expect((await request(app).get('/api/appareils').set(auth(neuf))).body.horsServeur).toBeNull();
    expect((await request(app).post('/api/appareils/remise-directe').set(auth(neuf)).send({ actif: false })).status).toBe(200);
    // Sans le réglage, on ne marque plus personne.
    const autre = compte('autre');
    expect(HS.marquerCompteNeuf(autre.id)).toBe(false);
  });
});

describe('le compte L7', () => {
  it('voit son délai de 14 jours et ne peut pas laisser son courrier sur le serveur', async () => {
    const u = compte('delai', { l7: true });
    const e = (await request(app).get('/api/appareils').set(auth(u))).body;
    expect(e.aProposer).toBe(true);
    expect(e.horsServeur).toMatchObject({ joursRestants: 14, delaiEcoule: false, transit: { octets: 0, limite: 20000, joursMax: 30, refuse: false } });
    const non = await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: false });
    expect(non.status).toBe(403);
    expect(non.body.code).toBe('hors_serveur_impose');
    // Le « non » n'a rien enregistré : la question reste posée.
    expect((await request(app).get('/api/appareils').set(auth(u))).body).toMatchObject({ choix: null, aProposer: true });
    db.prepare("UPDATE users SET hors_serveur_depuis = datetime('now', '-15 days') WHERE id = ?").run(u.id);
    expect((await request(app).get('/api/appareils').set(auth(u))).body.horsServeur).toMatchObject({ joursRestants: 0, delaiEcoule: true });
  });

  it('le courrier reçu pendant le délai part du serveur une fois copié par l’app', async () => {
    const u = compte('rattrape', { l7: true }); const exp = compte('exp');
    expect((await envoyer(exp, u, 'reçu dans le navigateur')).status).toBe(201);
    const item = db.prepare("SELECT id FROM mail_items WHERE user_id = ? AND folder = 'inbox'").get(u.id).id;
    await request(app).post('/api/appareils').set(auth(u)).send({ cle: 'pc-1', nom: 'PC', plateforme: 'bureau' });
    expect((await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: true })).status).toBe(200);
    expect((await request(app).get('/api/appareils/en-attente?cle=pc-1').set(auth(u))).body.items).toEqual([item]);
    await request(app).post('/api/appareils/recu').set(auth(u)).send({ cle: 'pc-1', items: [item] }).expect(200);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE id = ?').get(item)).toBeUndefined();
  });

  it('un premier appareil arrivé après l’activation rattrape aussi le courrier déjà là', async () => {
    const u = compte('tardif', { l7: true }); const exp = compte('exp');
    await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: true }).expect(200);
    await envoyer(exp, u).expect(201); // aucun appareil : rien n'est suivi
    await request(app).post('/api/appareils').set(auth(u)).send({ cle: 'tel', nom: 'Téléphone', plateforme: 'android' }).expect(200);
    expect((await request(app).get('/api/appareils/en-attente?cle=tel').set(auth(u))).body.items).toHaveLength(1);
  });
});

describe('le transit borné', () => {
  it('au-delà de 30 jours sans relève, les nouveaux messages sont refusés avec le motif', async () => {
    const u = compte('oublie', { l7: true }); const exp = compte('exp');
    await envoyer(exp, u, 'premier').expect(201);
    vieillir(u, 31);
    const r = await envoyer(exp, u, 'second');
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'boite_non_relevee', destinataires: [u.email] });
    expect(r.body.error).toMatch(/pas été relevée depuis plus de 30 jours/);
    // Rien n'a été effacé, rien n'a été écrit.
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_items WHERE user_id = ?').get(u.id).n).toBe(1);
    expect(placeDisponible(u.id, 10)).toMatchObject({ ok: false, raison: 'boite_non_relevee' });
  });

  it('les envois, la corbeille et l’éphémère ne comptent pas dans le transit', async () => {
    const u = compte('envoie', { l7: true }); const autre = compte('autre');
    await envoyer(u, autre, 'x'.repeat(30000)).expect(201); // copie « Envoyés » de 30 Ko
    vieillir(u, 40);
    expect(HS.refusTransit(u.id, 100)).toBeNull();
  });

  it('au-delà de la limite de taille, refusé ; les autres destinataires ne sont pas touchés par un compte ancien', async () => {
    const u = compte('plein', { l7: true }); const ancien = compte('ancien'); const exp = compte('exp');
    await envoyer(exp, u, 'y'.repeat(15000)).expect(201);
    const r = await request(app).post('/api/mail').set(auth(exp)).send({ to: [u.email, ancien.email], subject: 'Gros', body: 'z'.repeat(8000) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('transit_plein');
    expect(r.body.destinataires).toEqual([u.email]);
    // Le même message, sans lui, part.
    await request(app).post('/api/mail').set(auth(exp)).send({ to: [ancien.email], subject: 'Gros', body: 'z'.repeat(8000) }).expect(201);
    // Une fois relevé, le transit se vide et la boîte reçoit de nouveau.
    await request(app).post('/api/appareils').set(auth(u)).send({ cle: 'pc', nom: 'PC', plateforme: 'bureau' }).expect(200);
    await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: true }).expect(200);
    const items = (await request(app).get('/api/appareils/en-attente?cle=pc').set(auth(u))).body.items;
    await request(app).post('/api/appareils/recu').set(auth(u)).send({ cle: 'pc', items }).expect(200);
    await envoyer(exp, u, 'z'.repeat(8000)).expect(201);
  });

  it('un compte d’avant garde les règles d’avant (quota global seulement)', async () => {
    const ancien = compte('ancien'); const exp = compte('exp');
    await envoyer(exp, ancien, 'w'.repeat(30000)).expect(201);
    vieillir(ancien, 60);
    await envoyer(exp, ancien).expect(201);
  });
});

