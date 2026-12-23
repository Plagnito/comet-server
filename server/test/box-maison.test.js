// Box maison, étape 1 : une VRAIE box (le programme box/index.js, dans son propre
// processus et sa propre base) branchée sur un vrai serveur central.
//
// Ce que ces tests protègent, par ordre de gravité :
//   • un message que le central efface alors que la box ne l'a pas réellement : perdu ;
//   • l'effacement du central relayé à la box comme une suppression : la box jette sa
//     copie à son tour, et le courrier disparaît des deux côtés sans une erreur ;
//   • un jeton de box qui ouvrirait autre chose que la relève de SA boîte ;
//   • une box injoignable qui ferait une boîte vide au lieu d'une boîte partielle annoncée.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { attachWebSocket } from '../src/ws.js';
import WebSocket from 'ws';

const ICI = dirname(fileURLToPath(import.meta.url));
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

// Retient l'accusé de la box (`/api/box/recu`) : sa relève reste « en cours », journal déjà lu.
let retenir = null;
let serveur, wss, base, lea, marc, jeton, leaToken, box, dossierBox, sortieBox = '';

function deposer(dest, de, sujet, { chiffre = false } = {}) {
  const m = db.prepare(`
    INSERT INTO messages (sender_id, thread_id, subject, body, is_sent, sent_at, is_encrypted, ciphertext, iv)
    VALUES (?, ?, ?, ?, 1, datetime('now'), ?, ?, ?)
  `).run(de.id, randomUUID(), chiffre ? '' : sujet, chiffre ? '' : 'corps', chiffre ? 1 : 0,
    chiffre ? 'Y2hpZmZyw6k=' : null, chiffre ? 'aXY=' : null);
  if (chiffre) db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)').run(m.lastInsertRowid, dest.id, 'Y2xlLWxlYQ==');
  db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(m.lastInsertRowid, dest.id);
  const it = db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(dest.id, m.lastInsertRowid);
  return Number(it.lastInsertRowid);
}

const centralGarde = (userId) =>
  db.prepare("SELECT COUNT(*) AS n FROM mail_items WHERE user_id = ? AND folder NOT IN ('drafts','scheduled')").get(userId).n;

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortieBox}`);
    await attendre(100);
  }
}

function lancerBox() {
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jeton, COMET_BOX_DATA: dossierBox, COMET_BOX_RELEVE_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortieBox += d; });
  box.stderr.on('data', (d) => { sortieBox += d; });
}

async function arreterBox() {
  if (!box || box.exitCode !== null) return;
  const fini = new Promise((r) => box.once('exit', r));
  box.kill();
  await fini;
}

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  marc = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
  leaToken = signToken(lea);
  serveur = await new Promise((ok) => { const s = createServer((req, res) => {
    if (retenir && req.url.startsWith('/api/box/recu')) retenir(() => app(req, res)); else app(req, res);
  }).listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box-'));
});

afterAll(async () => {
  await arreterBox();
  wss?.close();
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows garde parfois la base ouverte un instant */ }
});

describe('box maison — appairage', () => {
  it('crée la box, rend le jeton une fois, et l\'inscrit parmi les appareils', async () => {
    const r = await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Pi du salon' });
    expect(r.status).toBe(201);
    expect(r.body.jeton).toMatch(/^cbx_/);
    jeton = r.body.jeton;
    expect(db.prepare('SELECT jeton_hash FROM boxes WHERE user_id = ?').get(lea.id).jeton_hash).not.toContain(jeton);

    const ap = await request(app).get('/api/appareils').set(auth(leaToken));
    expect(ap.body.appareils.some((a) => a.plateforme === 'box' && a.nom === 'Pi du salon')).toBe(true);

    const etat = await request(app).get('/api/box').set(auth(leaToken));
    expect(etat.body.box).toMatchObject({ nom: 'Pi du salon', connectee: false, oubli: false });
  });

  it('le jeton de box n\'ouvre QUE la relève : ni le courrier, ni le compte', async () => {
    for (const chemin of ['/api/mail', '/api/auth/me', '/api/box', '/api/contacts']) {
      const r = await request(app).get(chemin).set(auth(jeton));
      expect(r.status, chemin).toBe(401);
    }
    expect((await request(app).get('/api/box/journal')).status).toBe(401);
    expect((await request(app).get('/api/box/journal').set(auth(leaToken))).status).toBe(401);
    expect((await request(app).get('/api/box/journal').set(auth('cbx_faux'))).status).toBe(401);
  });

  it('le journal ne livre ni le hachage du mot de passe ni les clés des autres lecteurs', async () => {
    const id = deposer(lea, marc, 'chiffré pour deux', { chiffre: true });
    const mid = db.prepare('SELECT message_id FROM mail_items WHERE id = ?').get(id).message_id;
    db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)').run(mid, marc.id, 'Y2xlLW1hcmM=');
    const r = await request(app).get('/api/box/journal?depuis=0').set(auth(jeton));
    expect(r.status).toBe(200);
    expect(r.body.userId).toBe(lea.id);
    expect(r.body.lignes.comptes.every((c) => c.password_hash === '')).toBe(true);
    expect(r.body.lignes.comptes.some((c) => 'private_key' in c || 'enc_private_key' in c)).toBe(false);
    expect(r.body.lignes.cles.every((k) => k.user_id === lea.id)).toBe(true);
    // Rien d'autre que la boîte de Léa.
    expect(r.body.lignes.items.every((i) => i.user_id === lea.id)).toBe(true);
  });
});

describe('box maison — une vraie box branchée sur le central', () => {
  let clair, chiffre;

  it('se connecte par le tunnel et relève toute la boîte', async () => {
    clair = deposer(lea, marc, 'Bonjour depuis le central');
    chiffre = deposer(lea, marc, '', { chiffre: true });
    lancerBox();
    await jusqua(async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box?.connectee);

    const r = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(r.status).toBe(200);
    expect(r.headers['x-comet-box']).toBe('box');
    const ids = r.body.items.map((i) => i.itemId);
    expect(ids).toEqual(expect.arrayContaining([clair, chiffre]));
    const c = r.body.items.find((i) => i.itemId === chiffre);
    // La box sert le chiffré tel quel, avec la clé de message de Léa : elle ne lit rien.
    expect(c).toMatchObject({ isEncrypted: true, ciphertext: 'Y2hpZmZyw6k=', encKey: 'Y2xlLWxlYQ==' });
    expect(r.body.items.find((i) => i.itemId === clair).from.email).toBe('marc@comet.mail');
  });

  it('sans l\'option « oubli », le central garde sa copie', async () => {
    expect(centralGarde(lea.id)).toBeGreaterThan(0);
  });

  it('avec l\'option, le central efface ce que la box a confirmé — et elle, non', async () => {
    const r = await request(app).post('/api/box/oubli').set(auth(leaToken)).send({ actif: true, currentPassword: 'comet1234' });
    expect(r.status).toBe(200);
    await jusqua(() => centralGarde(lea.id) === 0);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE id = ?').get(clair)).toBeUndefined();

    // La box a toujours tout : l'effacement du central ne lui a pas été relayé comme une
    // suppression (sinon le courrier aurait disparu des deux côtés).
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.headers['x-comet-box']).toBe('box');
    expect(liste.body.items.map((i) => i.itemId)).toEqual(expect.arrayContaining([clair, chiffre]));

    const detail = await request(app).get(`/api/mail/${clair}`).set(auth(leaToken));
    expect(detail.status).toBe(200);
    expect(detail.headers['x-comet-box']).toBe('box');
  });

  it('les modifications d\'un message que seule la box détient se font chez elle', async () => {
    const p = await request(app).patch(`/api/mail/${clair}`).set(auth(leaToken)).send({ isStarred: true, isRead: false });
    expect(p.status).toBe(200);
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.body.items.find((i) => i.itemId === clair)).toMatchObject({ isStarred: true, isRead: false });

    const s = await request(app).post(`/api/mail/${clair}/snooze`).set(auth(leaToken)).send({ until: new Date(Date.now() + 3_600_000).toISOString() });
    expect(s.status).toBe(200);
    const c = await request(app).get('/api/mail/counts').set(auth(leaToken));
    expect(c.headers['x-comet-box']).toBe('box');
    expect(c.body.counts.snoozed.total).toBe(1);
  });

  it('un message arrivé ensuite est relevé avant de répondre, puis oublié par le central', async () => {
    const nouveau = deposer(lea, marc, 'Arrivé après la box');
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.body.items.map((i) => i.itemId)).toContain(nouveau);
    await jusqua(() => !db.prepare('SELECT 1 FROM mail_items WHERE id = ?').get(nouveau));
  });

  it('les brouillons restent au central, qui en a besoin pour les envoyer', async () => {
    const d = await request(app).post('/api/mail/draft').set(auth(leaToken)).send({ ciphertext: 'YnJvdWlsbG9u', iv: 'aXY=', encKey: 'Y2xl' });
    expect(d.status).toBe(200);
    await attendre(1_500); // au moins une relève et un accusé
    expect(db.prepare('SELECT folder FROM mail_items WHERE id = ?').get(d.body.draftId)?.folder).toBe('drafts');
    const liste = await request(app).get('/api/mail?folder=drafts').set(auth(leaToken));
    expect(liste.body.items.map((i) => i.itemId)).toContain(d.body.draftId);
  });

  it('une vraie suppression faite au central est bien relayée à la box', async () => {
    db.prepare('UPDATE boxes SET oubli = 0 WHERE user_id = ?').run(lea.id);
    const jete = deposer(lea, marc, 'À jeter');
    await jusqua(async () => (await request(app).get('/api/mail?folder=inbox').set(auth(leaToken))).body.items.some((i) => i.itemId === jete));
    // Le central a encore ce message : la suppression se fait chez lui, puis la box suit.
    db.prepare('DELETE FROM mail_items WHERE id = ?').run(jete);
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.body.items.map((i) => i.itemId)).not.toContain(jete);
    db.prepare('UPDATE boxes SET oubli = 1 WHERE user_id = ?').run(lea.id);
  });

  it('une suppression faite pendant une relève déjà en cours est vue quand même', async () => {
    db.prepare('UPDATE boxes SET oubli = 0 WHERE user_id = ?').run(lea.id);
    const jete = deposer(lea, marc, 'À jeter pendant la relève');
    const liste = async () => (await request(app).get('/api/mail?folder=inbox').set(auth(leaToken))).body.items.map((i) => i.itemId);
    await jusqua(async () => (await liste()).includes(jete));
    let liberer = null;
    retenir = (suite) => { retenir = null; liberer = suite; };
    await jusqua(() => liberer);
    // La relève en cours a déjà lu le journal : elle ne verra pas cette suppression.
    db.prepare('DELETE FROM mail_items WHERE id = ?').run(jete);
    const vue = liste();
    setTimeout(liberer, 400);
    expect(await vue).not.toContain(jete);
    db.prepare('UPDATE boxes SET oubli = 1 WHERE user_id = ?').run(lea.id);
  });

  it('la synchronisation des appareils a ses propres curseurs chez la box', async () => {
    const complet = await request(app).get('/api/mail/sync').set(auth(leaToken));
    expect(complet.status).toBe(200);
    expect(complet.body.complet).toBe(true);
    expect(complet.body.curseur).toBeGreaterThanOrEqual(1_000_000_000_000);
    expect(complet.body.items.map((i) => i.itemId)).toEqual(expect.arrayContaining([clair, chiffre]));

    // Un curseur du central ne veut rien dire chez la box : instantané complet.
    const ancien = await request(app).get('/api/mail/sync?since=5').set(auth(leaToken));
    expect(ancien.body.complet).toBe(true);

    const delta = await request(app).get(`/api/mail/sync?since=${complet.body.curseur}`).set(auth(leaToken));
    expect(delta.body.complet).toBe(false);
  });

  it('ce que la box rend est servi en JSON, jamais comme une page', async () => {
    const r = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(r.headers['content-type']).toMatch(/^application\/json/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('box injoignable : boîte partielle annoncée, et 503 clair pour ce qu\'elle seule détient', async () => {
    await arreterBox();
    await jusqua(async () => !(await request(app).get('/api/box').set(auth(leaToken))).body.box?.connectee);

    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.status).toBe(200);
    expect(liste.headers['x-comet-box']).toBe('injoignable');

    const detail = await request(app).get(`/api/mail/${clair}`).set(auth(leaToken));
    expect(detail.status).toBe(503);
    expect(detail.body.code).toBe('box-injoignable');
  });

  it('au redémarrage, la box reprend à son curseur et retrouve tout', async () => {
    lancerBox();
    await jusqua(async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box?.connectee);
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.headers['x-comet-box']).toBe('box');
    expect(liste.body.items.map((i) => i.itemId)).toContain(chiffre);
  });

  it('retirer la box coupe le tunnel et rend la main au central', async () => {
    const r = await request(app).delete('/api/box').set(auth(leaToken));
    expect(r.status).toBe(200);
    await new Promise((ok) => (box.exitCode !== null ? ok() : box.once('exit', ok)));
    expect(box.exitCode).toBe(3); // jeton refusé : la box s'arrête au lieu de réessayer
    const liste = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(liste.headers['x-comet-box']).toBeUndefined();
  });
});

describe('box maison — une box qui ment', () => {
  it('une page HTML rendue par la box est servie comme un fichier, pas comme une page', async () => {
    const { body } = await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Box piégée' });
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/box/tunnel`);
    await new Promise((ok, ko) => { ws.once('open', ok); ws.once('error', ko); });
    ws.send(JSON.stringify({ type: 'auth', jeton: body.jeton }));
    let statut = 200;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type !== 'requete') return;
      ws.send(JSON.stringify({ type: 'reponse', id: m.id, statut,
        entetes: { 'content-type': 'text/html', 'content-disposition': 'inline' },
        corps: Buffer.from('<script>alert(1)</script>').toString('base64') }));
    });
    await jusqua(async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box?.connectee);

    const r = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-disposition']).toBe('attachment');
    expect(r.headers['x-content-type-options']).toBe('nosniff');

    // Un 401 de la box ne doit pas passer pour la fin de CETTE session : le navigateur la fermerait.
    statut = 401;
    const refus = await request(app).get('/api/mail?folder=inbox').set(auth(leaToken));
    expect(refus.headers['x-comet-box']).toBe('box');
    expect(refus.status).toBe(502);
    ws.close();
    await request(app).delete('/api/box').set(auth(leaToken));
  });
});
