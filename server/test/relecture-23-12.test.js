// Relecture des corrections du 23/12/2026 : ce qu'elles laissaient passer. Chaque test échoue sans sa correction.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import request from 'supertest';
import express from 'express';
import { app } from '../src/server.js';
import { db, purgeExpired } from '../src/db.js';
import { signToken, hashPassword } from '../src/auth.js';
import { errorHandler } from '../src/util/errors.js';
import { paquetComplet, reconstruire } from '../src/services/demenagement.js';
import { recevoirAnnonce } from '../src/federation/demenagement.js';
import { runReminderTick } from '../src/services/reminders.js';
import { purger } from '../src/services/conservation.js';
import { signState } from '../src/services/oauth.js';
import { voit, audienceDe } from '../src/services/visibilite.js';
import { streamBlob } from '../src/routes/attachments.js';

let server;
const compte = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const LEA = 'lea@comet.mail'; const MARC = 'marc@comet.mail'; const SOPHIE = 'sophie@comet.mail';
const auth = (r, email) => r.set('Authorization', `Bearer ${signToken(compte(email))}`);
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const avant = process.env.COMET_DOMAINE;
beforeAll(async () => {
  server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  process.env.COMET_DOMAINE = 'arrivee.test'; process.env.COMET_ARRIVEES = 'ouvertes';
});
afterAll(async () => { if (avant === undefined) delete process.env.COMET_DOMAINE; else process.env.COMET_DOMAINE = avant; delete process.env.COMET_ARRIVEES; await new Promise((ok) => server.close(ok)); });

describe('Ce qui arrêtait encore le serveur', () => {
  const fatales = [];
  const noter = (e) => fatales.push(e);
  // server.js arrête le processus sur ces deux événements : ici on les compte, sans mourir.
  const GENRES = ['unhandledRejection', 'uncaughtException']; const ecouteurs = {};
  beforeAll(() => { for (const g of GENRES) { ecouteurs[g] = process.listeners(g); process.removeAllListeners(g); process.on(g, noter); } });
  afterAll(() => { for (const g of GENRES) { process.removeAllListeners(g); for (const f of ecouteurs[g]) process.on(g, f); } });

  it('répondre à un message éphémère n’empêche plus son effacement (la purge s’arrêtait, et le serveur avec elle)', async () => {
    const envoi = (qui, corps) => auth(request(server).post('/api/mail'), qui).send({ encrypted: true, ciphertext: 'x', iv: 'y', keys: { [LEA]: 'k', [MARC]: 'k' }, ...corps });
    const a = await envoi(LEA, { to: [MARC], ephemeral: { ttlSeconds: 60 } }); expect(a.status).toBe(201);
    const b = await envoi(MARC, { to: [LEA], inReplyTo: a.body.message.id }); expect(b.status).toBe(201);
    db.prepare("UPDATE messages SET expires_at = datetime('now', '-1 minute') WHERE id = ?").run(a.body.message.id);
    expect(() => purgeExpired()).not.toThrow();
    expect(db.prepare('SELECT id, in_reply_to FROM messages WHERE id IN (?, ?)').all(a.body.message.id, b.body.message.id)).toEqual([{ id: b.body.message.id, in_reply_to: null }]);
  });

  it('un fichier illisible coupe SA réponse, et un client parti ne laisse pas le fichier ouvert', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'blob-'));
    const gros = join(dossier, 'gros'); writeFileSync(gros, Buffer.alloc(30 * 1024 * 1024)); mkdirSync(join(dossier, 'casse'));
    const a = express(); let ouvert;
    a.get('/casse', (req, res) => streamBlob(req, res, { path: join(dossier, 'casse'), filename: 'f' }));
    a.get('/gros', (req, res) => { res.once('pipe', (f) => { ouvert = f; }); streamBlob(req, res, { path: gros, filename: 'f' }); });
    a.use(errorHandler);
    const s = await new Promise((ok) => { const x = a.listen(0, '127.0.0.1', () => ok(x)); });
    const base = `http://127.0.0.1:${s.address().port}`;
    await fetch(`${base}/casse`).then((r) => r.arrayBuffer()).catch(() => {});
    for (const entetes of [{}, { Range: 'bytes=0-29999999' }]) {
      ouvert = null;
      const c = new AbortController(); const r = await fetch(`${base}/gros`, { signal: c.signal, headers: entetes }); await r.body.getReader().read(); c.abort();
      await pause(300); expect(ouvert.destroyed).toBe(true);
    }
    s.closeAllConnections(); await new Promise((ok) => s.close(ok)); await pause(50);
    rmSync(dossier, { recursive: true, force: true });
    expect(fatales).toEqual([]);
  });

  it('rejets sans raison, next appelé deux fois, réponse déjà finie : une seule réponse, aucun détail', async () => {
    const a = express();
    a.get('/rien', async () => Promise.reject()); a.get('/texte', async () => Promise.reject('secret')); // eslint-disable-line prefer-promise-reject-errors
    a.get('/deux', async (req, res, next) => { next(); throw new Error('secret'); }, async (req, res) => { await pause(20); res.json({ ok: 1 }); });
    a.get('/fini', async (req, res) => { res.json({ ok: 1 }); throw new Error('secret'); });
    a.use(errorHandler);
    for (const [chemin, statut] of [['/rien', 500], ['/texte', 500], ['/deux', 500], ['/fini', 200]]) {
      const r = await request(a).get(chemin); expect([chemin, r.status]).toEqual([chemin, statut]); expect(r.text).not.toContain('secret');
    }
    await pause(60); expect(fatales).toEqual([]);
  });
});

it('un membre ne coupe pas les rappels de tout le serveur avec un événement absurde', async () => {
  const cree = (b) => auth(request(server).post('/api/calendar'), LEA).send({ title: 'T', startsAt: '2030-01-01T09:00', endsAt: '2030-01-01T10:00', reminderMinutes: 10, fuseau: 'Europe/Paris', ...b });
  expect((await cree({ reminderMinutes: 2 ** 60 })).status).toBeLessThan(500);
  expect((await cree({ startsAt: '+275760-09-13T00:00', endsAt: '+275760-09-13T00:00' })).status).toBeLessThan(500);
  await cree({ startsAt: '+275760-09-12T00:00', endsAt: '+275760-09-13T00:00', recurrence: 'daily' });
  expect(() => runReminderTick()).not.toThrow();
  db.prepare('DELETE FROM events WHERE owner_id = ?').run(compte(LEA).id);
});

describe('Déménagement', () => {
  let paquet; let n = 0;
  const copie = () => structuredClone(paquet);
  const arriver = (p, email = `venue${++n}@crymios.mail`) => reconstruire(p, { email });
  const recu = (userId) => db.prepare('SELECT m.*, u.email AS de FROM mail_items i JOIN messages m ON m.id = i.message_id JOIN users u ON u.id = m.sender_id WHERE i.user_id = ?').get(userId);
  beforeAll(() => {
    const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, listed) VALUES ('sortante@comet.mail', 'Sortante', ?, 'cle', '{\"salt\":\"a\",\"iv\":\"b\",\"data\":\"c\"}', 0)").run(hashPassword('x')).lastInsertRowid);
    const mid = Number(db.prepare("INSERT INTO messages (thread_id, sender_id, is_encrypted, ciphertext, iv) VALUES ('f', ?, 1, 'x', 'y')").run(compte(LEA).id).lastInsertRowid);
    db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(mid, id);
    db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(id, mid);
    db.prepare("INSERT INTO events (owner_id, title, starts_at, ends_at, reminder_minutes) VALUES (?, 'R', '2030-01-01T09:00', '2030-01-01T10:00', 5)").run(id);
    db.prepare("INSERT INTO mail_categories (user_id, name) VALUES (?, 'C')").run(id);
    process.env.COMET_DOMAINE = 'depart.test'; paquet = paquetComplet(id); process.env.COMET_DOMAINE = 'arrivee.test';
  });

  it('un nombre que SQLite ne sait pas relire, ou un texte à la place d’un nombre, est refusé', () => {
    for (const change of [
      (p) => { p[0].perso.events[0].reminder_minutes = 2 ** 60; }, (p) => { p[0].perso.mail_categories[0].retention_days = 2 ** 60; },
      (p) => { p[0].compte.conservation_mois = 2 ** 60; }, (p) => { p[0].perso.events[0].reminder_minutes = 'abc'; },
      (p) => { p[1].items[0].is_read = -(2 ** 60); },
    ]) { const p = copie(); change(p); expect(() => arriver(p)).toThrow(/refusé/); }
    expect(() => runReminderTick()).not.toThrow(); purger();
  });

  it('le profil est borné comme celui d’un compte d’ici', () => {
    const p = copie();
    Object.assign(p[0].compte, { display_name: `A\u0000${'a'.repeat(5000)}`, avatar_color: 'url(https://espion.test/x)', job_title: 'j'.repeat(5000), signature: 's'.repeat(90000), presence: 'x'.repeat(5000) });
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(arriver(p).userId);
    expect(u.display_name.length).toBeLessThanOrEqual(80); expect(u.display_name).not.toContain('\u0000');
    expect(u.avatar_color).toMatch(/^#[0-9a-f]{6}$/i); expect(u.job_title.length).toBe(100); expect(u.signature.length).toBe(2000); expect(u.presence).toBe('available');
  });

  it('une adresse prise ENTRE l’annonce et l’arrivée (alias, liste, autre domaine maison) reste à son titulaire', () => {
    db.prepare("INSERT INTO aliases (owner_id, alias_email, label, active) VALUES (?, 'compta@crymios.mail', 'x', 1)").run(compte(LEA).id);
    expect(() => arriver(copie(), 'compta@crymios.mail')).toThrow(/déjà prise/);
    expect(() => arriver(copie(), 'lea@crymios.mail')).toThrow(/déjà prise/);
  });

  it('l’ancien serveur ne fait parler ni l’équipe d’ici, ni un membre d’ici en clair', () => {
    const de = (adresse, m = {}) => { const p = copie(); p[1].correspondants[0].adresse = adresse; Object.assign(p[1].messages[0], m); return recu(arriver(p).userId); };
    expect(de('lea@arrivee.test').de).toBe(LEA); // chiffré : la signature du message, vérifiée par l'appareil, fait foi
    const clair = { is_encrypted: 0, ciphertext: null, iv: null, subject: 'Urgent', body: 'Payez ici' };
    expect(de('lea@arrivee.test', clair).de).toBe('lea@introuvable.invalid');
    expect(de('equipe@arrivee.test', clair).de).toBe('equipe@introuvable.invalid');
    expect(de('equipe@crymios.mail').de).toBe('equipe@introuvable.invalid');
    // L'adresse affichée à la place de celle du compte ne peut pas être une adresse d'ici.
    expect(de('zoe@depart.test', { from_email: 'direction@crymios.mail' }).from_email).toBeNull();
    expect(de('zoe@depart.test', { from_email: 'direction@arrivee.test' }).from_email).toBeNull();
    expect(de('zoe@depart.test', { from_email: 'client@ailleurs.test' }).from_email).toBe('client@ailleurs.test');
  });

  it('une seconde arrivée ne renomme pas l’expéditeur introuvable de la première', () => {
    const p = copie(); p[1].correspondants[0] = { ...p[1].correspondants[0], adresse: 'parti@arrivee.test', nom: 'Premier' }; arriver(p);
    const q = copie(); q[1].correspondants[0] = { ...q[1].correspondants[0], adresse: 'parti@arrivee.test', nom: 'Banque' }; arriver(q);
    expect(compte('parti@introuvable.invalid').display_name).toBe('Premier');
  });

  it('un serveur ne remplace pas l’arrivée d’un autre en reprenant son numéro', () => {
    const annonce = (d, id, nom) => recevoirAnnonce(d, { id, de: `${nom}@${d}`, vers: `${nom}@arrivee.test`, jeton: 'j', cle: 'c', cleSignature: 's' });
    annonce('un.test', 'commun', 'ines');
    expect(() => annonce('deux.test', 'commun', 'paul')).toThrow();
    expect(db.prepare("SELECT domaine FROM demenagement_arrivees WHERE id = 'commun'").get().domaine).toBe('un.test');
  });
});

describe('Salons d’organisation', () => {
  it('le dernier détenteur de la clé la garde (sans accès), et la retrouve à son retour', async () => {
    const s = compte(SOPHIE); const l = compte(LEA); const org = (id, o) => db.prepare('UPDATE users SET org_id = ? WHERE id = ?').run(o, id);
    org(s.id, 601); org(l.id, 601);
    const c = Number(db.prepare("INSERT INTO channels (name, created_by, org_id, kind) VALUES ('Général', ?, 601, 'general')").run(s.id).lastInsertRowid);
    for (const u of [s, l]) db.prepare("INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, 'k')").run(c, u.id);
    db.prepare("INSERT INTO chat_messages (channel_id, sender_id, ciphertext, iv) VALUES (?, ?, 'x', 'y')").run(c, s.id);
    org(s.id, null);
    // Son passage dans le salon ne montre plus sa présence à son ancienne organisation.
    expect(voit(l.id, s.id)).toBe(false); expect(audienceDe(s.id).has(l.id)).toBe(false);
    expect(db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(c)).toEqual([{ user_id: l.id }]);
    org(l.id, null); // toute l'organisation disparaît un instant
    expect((await auth(request(server).get('/api/chat/channels'), LEA)).body.channels.map((x) => x.id)).not.toContain(c);
    expect((await auth(request(server).get(`/api/chat/channels/${c}/messages`), LEA)).status).toBe(403);
    org(l.id, 601);
    expect((await auth(request(server).get('/api/chat/general'), LEA)).body.channel.encKey).toBe('k');
    org(l.id, null);
  });
});

describe('Connexion d’une boîte Gmail ou Outlook', () => {
  const etat = () => signState({ uid: compte(LEA).id, provider: 'gmail', n: 'x' });
  it('la page d’accord laisse le navigateur dire son origine (sinon « Origin: null », refusé)', async () => {
    const r = await request(server).get(`/api/accounts/oauth/gmail/callback?state=${etat()}&code=c1`);
    expect(r.headers['referrer-policy']).toBe('strict-origin');
    expect((await request(server).post('/api/accounts/oauth/gmail/accord').set('Origin', 'null').type('form').send({ state: 's' })).status).toBe(403);
  });
  it('en https, le témoin ne peut pas être posé par un sous-domaine voisin (__Host-)', async () => {
    process.env.COMET_BASE_URL = 'https://crymios.test'; process.env.COMET_GOOGLE_CLIENT_ID = 'c'; process.env.COMET_GOOGLE_CLIENT_SECRET = 's';
    try {
      const pose = 'A'.repeat(43);
      const d = await auth(request(server).get('/api/accounts/oauth/gmail/start').set('Cookie', `crymios_oauth=${pose}`), LEA);
      const c = d.headers['set-cookie'].find((x) => x.includes('crymios_oauth='));
      expect(c).toMatch(/^__Host-crymios_oauth=/); expect(c).toMatch(/Path=\/;/); expect(c).toMatch(/Secure/); expect(c).not.toContain(pose);
    } finally { delete process.env.COMET_BASE_URL; delete process.env.COMET_GOOGLE_CLIENT_ID; delete process.env.COMET_GOOGLE_CLIENT_SECRET; }
  });
});

it('mise à jour : le jeton ne suit pas une redirection vers un autre hôte', async () => {
  const jeton = 'jeton-factice-0123456789'; const recus = [];
  const base64 = Buffer.from(`x-access-token:${jeton}`).toString('base64');
  // Un vrai dépôt, servi comme GitHub sert un dépôt privé : 401 d'abord, puis un renvoi.
  const annonce = (() => { const l = (s) => (s.length + 4).toString(16).padStart(4, '0') + s; return `${l('# service=git-upload-pack\n')}0000${l(`${'1'.repeat(40)} HEAD\0symref=HEAD:refs/heads/main\n`)}${l(`${'1'.repeat(40)} refs/heads/main\n`)}0000`; })();
  const ecouter = (faire) => new Promise((ok) => { const s = createServer(faire); s.listen(0, '127.0.0.1', () => ok(s)); });
  const b = await ecouter((req, res) => {
    recus.push(req.headers.authorization || '');
    if (req.method === 'GET') { res.setHeader('Content-Type', 'application/x-git-upload-pack-advertisement'); res.end(annonce); } else { res.statusCode = 500; res.end(); }
  });
  const vus = [];
  const a = await ecouter((req, res) => {
    vus.push(req.headers.authorization || '');
    if (!req.headers.authorization) { res.statusCode = 401; res.setHeader('WWW-Authenticate', 'Basic realm="x"'); return res.end(); }
    res.statusCode = 302; res.setHeader('Location', `http://localhost:${b.address().port}${req.url}`); return res.end();
  });
  const cwd = mkdtempSync(join(tmpdir(), 'maj-')); execFileSync('git', ['init', '-q'], { cwd });
  const code = `import(process.argv[1]).then((m) => m.recuperer(process.argv[2], 'main', { jeton: process.argv[3], cwd: process.argv[4] })).catch(() => {}).finally(() => process.exit(0))`;
  await new Promise((ok) => spawn(process.execPath, ['--input-type=module', '-e', code, new URL('../src/services/updater.js', import.meta.url).href, `http://127.0.0.1:${a.address().port}/x.git`, jeton, cwd], { env: process.env }).on('close', ok));
  a.close(); b.close(); rmSync(cwd, { recursive: true, force: true });
  expect(vus).toContain(`Basic ${base64}`); // le premier hôte, lui, le reçoit
  expect(recus.length).toBeGreaterThan(0); expect(recus.join()).not.toContain(base64);
});
