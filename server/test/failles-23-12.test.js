// Failles signalées le 23/12/2026 : chaque test échoue si l'on retire sa correction.
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import express from 'express';
import * as cc from '../../client/src/crypto.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken, hashPassword, verifyPassword } from '../src/auth.js';
import { errorHandler } from '../src/util/errors.js';
import { paquetComplet, reconstruire } from '../src/services/demenagement.js';
import { recevoirAnnonce } from '../src/federation/demenagement.js';
import { correspondant } from '../src/federation/service.js';
import { listerInvitations } from '../src/federation/agenda.js';
import { runScheduledTick } from '../src/services/scheduled.js';
import { recuperer, masquer } from '../src/services/updater.js';
import { signState } from '../src/services/oauth.js';
import { BASE_ENTREPRISES } from '../src/services/entreprises.js';
import { revoquerExtension } from '../src/services/reauth.js';

let server;
const compte = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const LEA = 'lea@comet.mail'; const MARC = 'marc@comet.mail'; const SOPHIE = 'sophie@comet.mail';
const auth = (r, email) => r.set('Authorization', `Bearer ${signToken(compte(email))}`);
const avant = process.env.COMET_DOMAINE;
beforeAll(async () => {
  server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  process.env.COMET_DOMAINE = 'arrivee.test'; process.env.COMET_ARRIVEES = 'ouvertes';
});
afterAll(async () => { if (avant === undefined) delete process.env.COMET_DOMAINE; else process.env.COMET_DOMAINE = avant; delete process.env.COMET_ARRIVEES; await new Promise((ok) => server.close(ok)); });

describe('F-5AF3FA : une route asynchrone en erreur n’arrête pas le serveur', () => {
  const rejets = [];
  const noter = (e) => rejets.push(e);
  beforeAll(() => process.on('unhandledRejection', noter));
  afterAll(() => process.off('unhandledRejection', noter));
  it('un rejet va au gestionnaire d’erreurs, même sans asyncHandler, dans un sous-routeur ou un middleware', async () => {
    const a = express(); const r = express.Router();
    r.get('/x', async () => { throw new Error('boum'); });
    a.use('/r', r); a.use('/m', async () => { throw new Error('boum'); });
    a.get('/commence', async (req, res) => { res.write('a'); throw new Error('après le début'); });
    a.use(errorHandler);
    const muet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await request(a).get('/r/x')).status).toBe(500);
    expect((await request(a).get('/m')).status).toBe(500);
    await expect(request(a).get('/commence')).rejects.toThrow();
    muet.mockRestore();
    await new Promise((ok) => setTimeout(ok, 20)); expect(rejets).toEqual([]);
  });
  it('accepter une invitation en étant déjà ailleurs : 409', async () => {
    const id = BASE_ENTREPRISES + 123; const m = compte(MARC);
    db.prepare("INSERT OR IGNORE INTO entreprises (id, nom, motif, demandeur_id, statut) VALUES (?, 'Atelier', 'essai', ?, 'active')").run(id, m.id);
    db.prepare('UPDATE users SET org_id = 77, org_name = ? WHERE id = ?').run('Autre', m.id);
    const inv = Number(db.prepare("INSERT INTO org_invites (org_id, org_name, inviter_id, invitee_id, invitee_email, token, role, status) VALUES (?, 'Atelier', ?, ?, 'm@x', 'jeton-essai', 'member', 'pending')").run(id, compte(LEA).id, m.id).lastInsertRowid);
    const r = await auth(request(server).post(`/api/invites/${inv}/accept`), MARC);
    expect([r.status, r.body.code]).toEqual([409, 'deja_membre']);
    await new Promise((ok) => setTimeout(ok, 20)); expect(rejets).toEqual([]);
    db.prepare('UPDATE users SET org_id = NULL, org_name = NULL WHERE id = ?').run(m.id);
  });
});

describe('Déménagement', () => {
  let paquet;
  const copie = () => structuredClone(paquet);
  let n = 0;
  const arriver = (p) => reconstruire(p, { email: `arrive${++n}@crymios.mail` });
  beforeAll(async () => {
    const kdf = cc.nouveauKdf(); const cles = await cc.deriverCles('une phrase assez longue 42', kdf); const kp = await cc.generateKeyPair();
    const id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, kdf, recovery_codes, listed) VALUES (?, ?, ?, ?, ?, ?, ?, 0)')
      .run('partante@comet.mail', 'Partante', hashPassword(cles.authKey), await cc.exportPublicKey(kp), await cc.envelopperClePriveeV2(kp.privateKey, cles.wrapKey), JSON.stringify(kdf), JSON.stringify([hashPassword('AAAAA-BBBBB')])).lastInsertRowid);
    const mid = Number(db.prepare("INSERT INTO messages (thread_id, sender_id, subject, body, is_encrypted) VALUES ('fil-commun', ?, 'Bonjour', 'corps', 0)").run(compte(LEA).id).lastInsertRowid);
    db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(mid, id);
    db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(id, mid);
    process.env.COMET_DOMAINE = 'depart.test'; paquet = paquetComplet(id); process.env.COMET_DOMAINE = 'arrivee.test';
    expect(paquet[1].correspondants[0].adresse).toBe('lea@depart.test');
  });
  it('un paquet ordinaire arrive', () => { expect(arriver(copie())).toMatchObject({ messages: 1, elements: 1 }); });

  it('F-DE272F : coût bcrypt, codes de secours et dérivation bornés', () => {
    const cher = '$2a$31$' + 'a'.repeat(53);
    for (const change of [
      (c) => { c.password_hash = cher; }, (c) => { c.password_hash = 'x'; },
      (c) => { c.recovery_codes = JSON.stringify([cher]); }, (c) => { c.recovery_codes = JSON.stringify(Array(21).fill(c.password_hash)); },
      (c) => { c.recovery_codes = '{}'; }, (c) => { c.kdf = JSON.stringify({ ...JSON.parse(c.kdf), iter: 1e12 }); },
    ]) { const p = copie(); change(p[0].compte); expect(() => arriver(p)).toThrow(/refusé/); }
    const debut = Date.now(); expect(verifyPassword('x', cher)).toBe(false); expect(Date.now() - debut).toBeLessThan(200);
  });

  it('F-E7DDC5 : une adresse d’ici retrouve le compte d’ici, et rien ne le masque', () => {
    const p = copie(); p[1].correspondants[0].adresse = 'lea@arrivee.test'; p[1].correspondants[0].cle = 'CLE-FAUSSE';
    Object.assign(p[1].messages[0], { is_encrypted: 1, ciphertext: 'x', iv: 'y' }); // en clair, il n'arriverait pas sous son nom
    const { userId } = arriver(p);
    const m = db.prepare('SELECT m.sender_id FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ?').get(userId);
    expect(m.sender_id).toBe(compte(LEA).id); expect(compte(LEA).public_key).not.toBe('CLE-FAUSSE');
    // Personne de ce nom ici : le message reste, sous un nom qu'aucun compte ne portera.
    const q = copie(); q[1].correspondants[0].adresse = 'fantome@arrivee.test'; expect(arriver(q).messages).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM users WHERE distant_domaine IN ('arrivee.test', 'crymios.mail', 'comet.mail')").get().n).toBe(0);
    for (const a of ['lea@arrivee.test', 'lea@crymios.mail', 'nouveau@comet.mail']) expect(() => correspondant(a)).toThrow(/de ce serveur/);
  });

  it('F-6D8DA8 : rien d’interne à l’ancien serveur ne suit un message', () => {
    const p = copie(); const lea = compte(LEA).id;
    Object.assign(p[1].messages[0], { archive_volume: 'vol-1', archive_octets: 9, scheduled_at: '2020-01-01T00:00:00Z', ext_message_id: 'pris', fed_entete: '{abîmé' });
    p[1].items[0].folder = 'scheduled'; p[1].correspondants.push({ ref: 999, adresse: 'lea@arrivee.test' }); p[1].recipients.push({ message_id: p[1].messages[0].id, user_id: 999, kind: 'to' });
    const { userId } = arriver(p);
    const m = db.prepare('SELECT m.*, i.folder FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ?').get(userId);
    expect(m).toMatchObject({ archive_volume: null, archive_octets: null, scheduled_at: null, ext_message_id: null, fed_entete: null, body: 'corps', folder: 'drafts' });
    expect(m.thread_id).not.toBe('fil-commun');
    runScheduledTick();
    expect(db.prepare('SELECT 1 FROM mail_items WHERE user_id = ? AND message_id = ?').get(lea, m.id ?? 0)).toBeUndefined();
  });

  it('F-C32DC0 : un serveur n’annule pas l’arrivée annoncée par un autre', () => {
    const annonce = (d, id) => recevoirAnnonce(d, { id, de: `zoe@${d}`, vers: 'zoe@arrivee.test', jeton: `j-${id}`, cle: 'c', cleSignature: 's' });
    annonce('un.test', 'a1'); annonce('deux.test', 'b1');
    const etat = (id) => db.prepare('SELECT etat FROM demenagement_arrivees WHERE id = ?').get(id).etat;
    expect(etat('a1')).toBe('annonce'); annonce('un.test', 'a2'); expect([etat('a1'), etat('a2'), etat('b1')]).toEqual(['echec', 'annonce', 'annonce']);
  });
});

it('F-237ADF : quitter une organisation fait quitter ses salons', async () => {
  const s = compte(SOPHIE); db.prepare('UPDATE users SET org_id = 501 WHERE id IN (?, ?)').run(s.id, compte(LEA).id);
  const c = Number(db.prepare("INSERT INTO channels (name, created_by, org_id, kind) VALUES ('Général', ?, 501, 'general')").run(compte(LEA).id).lastInsertRowid);
  const libre = Number(db.prepare("INSERT INTO channels (name, created_by) VALUES ('Amis', ?)").run(s.id).lastInsertRowid);
  for (const id of [c, libre]) db.prepare("INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, 'k')").run(id, s.id);
  db.prepare("INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, 'k')").run(c, compte(LEA).id); // la clé reste chez quelqu'un
  const lire = (id) => auth(request(server).get(`/api/chat/channels/${id}/messages`), SOPHIE);
  expect((await lire(c)).status).toBe(200);
  db.prepare('UPDATE users SET org_id = NULL WHERE id = ?').run(s.id);
  expect(db.prepare('SELECT channel_id FROM channel_members WHERE user_id = ? AND channel_id IN (?, ?)').all(s.id, c, libre)).toEqual([{ channel_id: libre }]);
  // Même une adhésion restée en base ne suffit plus.
  db.prepare("INSERT INTO channel_members (channel_id, user_id, enc_key) VALUES (?, ?, 'k')").run(c, s.id);
  expect((await lire(c)).status).toBeGreaterThanOrEqual(403);
  expect((await auth(request(server).post(`/api/chat/channels/${c}/messages`), SOPHIE).send({ ciphertext: 'x', iv: 'y' })).status).toBeGreaterThanOrEqual(403);
  expect((await lire(libre)).status).toBe(200);
  db.prepare('UPDATE users SET org_id = NULL WHERE org_id = 501').run();
});

it('F-3070BA : le jeton GitHub n’est ni dans l’erreur, ni dans le journal', () => {
  const jeton = 'jeton-factice-0123456789'; const cwd = mkdtempSync(join(tmpdir(), 'maj-'));
  let e; try { recuperer('http://127.0.0.1:9/x.git', 'main', { jeton, cwd }); } catch (x) { e = x; }
  expect(e).toBeTruthy(); expect([e.message, String(e.stderr), JSON.stringify(e.spawnargs)].join()).not.toContain(jeton);
  expect(masquer(`git fetch "https://x-access-token:${jeton}@github.com/a" ${Buffer.from(`x-access-token:${jeton}`).toString('base64')}`, jeton)).toBe('git fetch "https://x-access-token:***@github.com/a" ***');
  expect(readFileSync(new URL('../src/services/updater.js', import.meta.url), 'utf8')).not.toMatch(/x-access-token:\$\{TOKEN\}@/);
  rmSync(cwd, { recursive: true, force: true });
});

it('F-62D92C : les extensions reliées se voient et se déconnectent', async () => {
  const id = compte(LEA).id; db.prepare("INSERT INTO extension_tokens (token_hash, user_id) VALUES ('h1', ?)").run(id);
  expect((await auth(request(server).get('/api/extension/appareils'), LEA)).body.appareils).toHaveLength(1);
  expect((await auth(request(server).delete('/api/extension/appareils'), LEA)).body.revoques).toBe(1);
  expect(revoquerExtension(id)).toBe(0);
});

it('F-8D57A3 : un compte absent coûte la même comparaison', async () => {
  const espion = vi.spyOn(bcrypt, 'compareSync');
  for (const email of [LEA, 'personne-de-ce-nom@comet.mail']) {
    espion.mockClear(); const r = await request(server).post('/api/auth/login').send({ email, password: 'faux' });
    expect(r.status).toBe(401); expect(espion).toHaveBeenCalledTimes(1); expect(espion.mock.calls[0][1]).toMatch(/^\$2[aby]\$10\$/);
  }
  espion.mockRestore();
});

describe('F-11C643 : la boîte se relie dans le navigateur qui l’a demandé', () => {
  const etat = () => signState({ uid: compte(LEA).id, provider: 'gmail', n: 'x', t: 1 });
  let echanges; let vrai;
  beforeAll(() => { vrai = globalThis.fetch; echanges = 0; globalThis.fetch = async () => { echanges += 1; return new Response('{"error":"essai"}', { status: 400 }); }; process.env.COMET_GOOGLE_CLIENT_ID = 'c'; process.env.COMET_GOOGLE_CLIENT_SECRET = 's'; });
  afterAll(() => { globalThis.fetch = vrai; delete process.env.COMET_GOOGLE_CLIENT_ID; delete process.env.COMET_GOOGLE_CLIENT_SECRET; });
  it('sans le témoin : rien n’est échangé, la page nomme le compte et demande l’accord', async () => {
    const s = etat(); const r = await request(server).get(`/api/accounts/oauth/gmail/callback?state=${s}&code=c1`);
    expect(r.status).toBe(200); expect(r.text).toContain(LEA); expect(echanges).toBe(0);
    const post = (b, cookie) => { const q = request(server).post('/api/accounts/oauth/gmail/accord').type('form'); if (cookie) q.set('Cookie', cookie); return q.send(b); };
    const temoin = r.headers['set-cookie'].find((c) => c.startsWith('crymios_oauth_accord=')); expect(temoin).toMatch(/HttpOnly.*SameSite=Strict/i);
    const cookie = temoin.split(';')[0];
    expect((await post({ state: s, code: 'c1' })).status).toBe(400);
    expect((await post({ state: signState({ uid: compte(MARC).id, provider: 'gmail', t: 2 }), code: 'c1' }, cookie)).status).toBe(400);
    expect(echanges).toBe(0);
    await post({ state: s, code: 'c1' }, cookie); expect(echanges).toBe(1);
  });
  it('avec le témoin posé au départ : relié sans question', async () => {
    const d = await auth(request(server).get('/api/accounts/oauth/gmail/start'), LEA);
    expect(d.status).toBe(200); echanges = 0;
    const cookie = d.headers['set-cookie'].find((c) => c.startsWith('crymios_oauth=')).split(';')[0];
    await request(server).get(`/api/accounts/oauth/gmail/callback?state=${new URL(d.body.url).searchParams.get('state')}&code=c1`).set('Cookie', cookie);
    expect(echanges).toBe(1);
  });
});

it('un serveur ne rend pas l’agenda impossible à charger avec des séries géantes', () => {
  const id = compte(SOPHIE).id;
  const ev = { debut: '2026-01-01T09:00', fin: '2026-12-31T09:00', jour: false, fuseau: 'Europe/Paris', recurrence: 'daily', jusqua: null, couleur: '#4f46e5', exceptions: {}, chiffre: { v: 1, ct: 'QUJD', iv: 'QUJD' }, cle: 'k'.repeat(1000), signature: { v: 1, sig: 's'.repeat(400) } };
  const poser = db.prepare("INSERT INTO agenda_invitations (membre_id, domaine, uid, adresse, organisateur, revision, evenement, statut, recu_le) VALUES (?, ?, ?, 'a@b.test', 'x@y.test', 1, ?, ?, 1)");
  for (let i = 0; i < 60; i += 1) poser.run(id, 'enorme.test', `u${i}`, JSON.stringify(ev), i ? 'pending' : 'accepted');
  poser.run(id, 'sage.test', 'v', JSON.stringify({ ...ev, recurrence: null }), 'pending');
  const jour = 86_400_000; const de = Date.UTC(2026, 11, 1);
  const l = listerInvitations(id, de, de + 60 * jour);
  expect(JSON.stringify(l).length).toBeLessThan(11 * 1024 * 1024);
  expect(l.filter((v) => v.uid === 'u0').length).toBeGreaterThan(300);
  expect(l.some((v) => v.uid === 'v')).toBe(true);
  db.prepare('DELETE FROM agenda_invitations WHERE membre_id = ?').run(id);
});
