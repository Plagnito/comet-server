// Inviter à un événement une personne d'un AUTRE serveur (docs/agenda-entre-serveurs.md) : deux
// vrais serveurs jetables, et le chiffrement de l'appareil exécuté ici.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import * as cc from '../../client/src/crypto.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const MDP = 'Agenda-entre-serveurs-2026!';
const S = {
  a: { domaine: 'serveur-a.test', secret: 'secret-serveur-A-agenda-federe-0123456789' },
  b: { domaine: 'serveur-b.test', secret: 'secret-serveur-B-agenda-federe-9876543210' },
};
const dossier = mkdtempSync(join(tmpdir(), 'comet-agenda-federe-'));
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
const portLibre = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function jusqua(fn, delai = 15_000) {
  const fin = Date.now() + delai;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > fin) throw new Error('délai dépassé'); await attendre(100); }
}

function lancer(s, autre, plus = {}) {
  const env = { ...process.env };
  delete env.COMET_SEED_DEMO; delete env.COMET_VOLUMES;
  const pieces = join(dossier, `${s.domaine}-p`); mkdirSync(pieces, { recursive: true });
  Object.assign(env, {
    NODE_ENV: 'test', PORT: String(s.port), HOST: '127.0.0.1', JWT_SECRET: s.secret, COMET_DB_PATH: s.db, COMET_INSCRIPTION: 'ouverte',
    COMET_DOMAINE: s.domaine, COMET_FEDERATION: 'ouverte', COMET_FEDERATION_HOTES: `${autre.domaine}=http://127.0.0.1:${autre.port}`,
    COMET_ATTACHMENTS_DIR: pieces, COMET_VOLUMES_FILE: join(dossier, `${s.domaine}-v.json`), COMET_UPLOAD_MIN_FREE_BYTES: '0', ...plus,
  });
  s.proc = spawn(process.execPath, [join(ICI, '..', 'src', 'server.js')], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = ''; s.proc.stdout.on('data', (d) => { s.journal += d; }); s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => { try { return (await fetch(`${s.url}/api/health`)).ok; } catch { return false; } }, 30_000);
}
const arreter = async (s) => { if (!s.proc || s.proc.exitCode !== null) return; const fini = new Promise((r) => s.proc.once('exit', r)); s.proc.kill(); await fini; };
const base = (s, faire) => { const b = new DatabaseSync(s.db); try { return faire(b); } finally { b.close(); } };

async function inscrire(s, local, nom) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const r = await fetch(`${s.url}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${local}@comet.mail`, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey: await cc.wrapPrivateKey(kp, MDP) }),
  });
  const json = await r.json();
  expect(r.status, JSON.stringify(json)).toBe(201);
  return { s, jeton: json.token, email: `${local}@comet.mail`, adresse: `${local}@${s.domaine}`, publicKey, privee: kp.privateKey };
}
async function api(u, methode, chemin, corps) {
  const r = await fetch(`${u.s.url}/api${chemin}`, { method: methode, headers: { authorization: `Bearer ${u.jeton}`, 'content-type': 'application/json' }, body: corps === undefined ? undefined : JSON.stringify(corps) });
  return { statut: r.status, json: await r.json().catch(() => null) };
}

let camille; let lea; let dominique; let eve;
const FAUSSE = { v: 1, cle: 'QUJD', sig: 'QUJD', le: 1 }; // les serveurs la transportent sans la juger
const nouvelUid = () => randomBytes(16).toString('base64url');
async function contenu(titre, lecteurs, distants) {
  const cle = cc.randomChannelKey();
  const { ciphertext, iv } = await cc.encryptWithKeyB64({ title: titre, description: 'Dossier rouge', location: 'Quai 9' }, cle);
  const cles = {};
  for (const u of lecteurs) cles[u.email] = await cc.wrapKeyFor(cle, u.publicKey);
  return {
    chiffre: { v: 1, ct: ciphertext, iv, cles }, signature: FAUSSE,
    distants: await Promise.all(distants.map(async (u) => ({ email: u.adresse, cle: await cc.wrapKeyFor(cle, u.publicKey) }))),
  };
}
const lire = async (ev, u) => cc.decryptWithKeyB64(ev.chiffre.ct, ev.chiffre.iv, await cc.unwrapKey(ev.chiffre.cle, u.privee));
const agenda = async (u, de = '2027-03-01', a = '2027-03-31') => (await api(u, 'GET', `/calendar?from=${de}&to=${a}`)).json.events;
const chez = (u, uid, de, a) => agenda(u, de, a).then((l) => l.filter((e) => e.uid === uid));
const premier = async (u, uid) => (await chez(u, uid))[0];
async function creer(titre, { distants = [dominique], plus = {} } = {}) {
  const uid = nouvelUid();
  const r = await api(camille, 'POST', '/calendar', { uid, fuseau: 'Europe/Paris', startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', color: '#0d9488', reminderMinutes: 15, ...(await contenu(titre, [camille], distants)), ...plus });
  expect(r.statut, JSON.stringify(r.json)).toBe(201);
  return { uid, id: r.json.event.id, event: r.json.event };
}
const vueDe = async (uid) => (await premier(camille, uid)).distants;

beforeAll(async () => {
  [S.a.port, S.b.port] = await Promise.all([portLibre(), portLibre()]);
  S.a.db = join(dossier, 'a.db'); S.b.db = join(dossier, 'b.db');
  await Promise.all([lancer(S.a, S.b), lancer(S.b, S.a)]);
  camille = await inscrire(S.a, 'camille', 'Camille'); lea = await inscrire(S.a, 'lea', 'Léa');
  dominique = await inscrire(S.b, 'dominique', 'Dominique'); eve = await inscrire(S.b, 'eve', 'Ève');
  const r = await api(camille, 'GET', `/users/recipients?emails=${dominique.adresse},${eve.adresse}`);
  expect(r.json.recipients).toHaveLength(2);
}, 90_000);
afterAll(async () => {
  await Promise.all([arreter(S.a), arreter(S.b)]);
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* dossier temporaire */ }
});

describe('inviter une personne d’un autre serveur', () => {
  it('elle reçoit l’événement, le lit, répond ; l’organisateur voit la réponse', async () => {
    const { uid, event } = await creer('Réunion Hirondelle');
    expect(event.distants).toMatchObject([{ email: dominique.adresse, domaine: S.b.domaine, status: 'pending' }]);
    const recu = await jusqua(() => premier(dominique, uid));
    expect(recu).toMatchObject({
      id: `d:${S.a.domaine}:${uid}`, startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', fuseau: 'Europe/Paris', color: '#0d9488', isOwner: false,
      myStatus: 'pending', reminderMinutes: 15, invitees: [], distants: [], distant: { domaine: S.a.domaine }, organisateur: { email: camille.adresse, nom: 'Camille' }, signature: FAUSSE, annule: false,
    });
    expect(await lire(recu, dominique)).toMatchObject({ title: 'Réunion Hirondelle', location: 'Quai 9' });
    expect(await premier(eve, uid)).toBeUndefined();

    const r = await api(dominique, 'PATCH', `/calendar/distants/${S.a.domaine}/${uid}`, { status: 'accepted', reminderMinutes: 60 });
    expect(r.json.event).toMatchObject({ myStatus: 'accepted', reminderMinutes: 60 });
    await jusqua(async () => (await vueDe(uid))[0].status === 'accepted');
    expect((await vueDe(uid))[0]).toMatchObject({ envoi: 'remis', raison: null });
  });

  it('aucun des deux serveurs ne connaît le titre ni le lieu', () => {
    for (const s of [S.a, S.b]) base(s, (b) => {
      for (const t of ['events', 'agenda_invites_distants', 'agenda_invitations']) expect(JSON.stringify(b.prepare(`SELECT * FROM ${t}`).all())).not.toMatch(/Hirondelle|Quai 9|Dossier rouge/);
      expect(s.journal).not.toMatch(/Hirondelle/);
    });
  });

  it('un collègue invité voit qui vient ; la personne d’en face ne voit pas les autres', async () => {
    const uid = nouvelUid();
    const r = await api(camille, 'POST', '/calendar', { uid, startsAt: '2027-03-11T09:00', endsAt: '2027-03-11T10:00', invitees: [lea.email], ...(await contenu('À trois', [camille, lea], [dominique])) });
    expect(r.statut).toBe(201);
    expect((await premier(lea, uid)).distants).toEqual([{ email: dominique.adresse, nom: 'Dominique', domaine: S.b.domaine, status: 'pending' }]);
    const recu = await jusqua(() => premier(dominique, uid));
    expect(JSON.stringify(recu)).not.toContain('lea');
  });

  it('changer le titre garde la réponse ; changer l’heure la redemande des deux côtés', async () => {
    const { uid, id } = await creer('Avant');
    await jusqua(() => premier(dominique, uid));
    await api(dominique, 'PATCH', `/calendar/distants/${S.a.domaine}/${uid}`, { status: 'accepted' });
    await jusqua(async () => (await vueDe(uid))[0].status === 'accepted');

    expect((await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu('Après', [camille], [dominique])) })).statut).toBe(200);
    await jusqua(async () => (await lire(await premier(dominique, uid), dominique)).title === 'Après');
    expect((await premier(dominique, uid)).myStatus).toBe('accepted');
    expect((await vueDe(uid))[0].status).toBe('accepted');

    await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', startsAt: '2027-03-12T14:00', endsAt: '2027-03-12T15:00', ...(await contenu('Après', [camille], [dominique])) });
    expect((await vueDe(uid))[0].status).toBe('pending');
    const change = await jusqua(async () => { const e = await premier(dominique, uid); return e.startsAt === '2027-03-12T14:00' && e; });
    expect(change.myStatus).toBe('pending');
  });

  it('un collègue garde sa réponse quand seul le titre change, pas quand l’heure change', async () => {
    const uid = nouvelUid();
    const corps = async (titre) => ({ invitees: [lea.email], chiffre: (await contenu(titre, [camille, lea], [])).chiffre });
    const { json } = await api(camille, 'POST', '/calendar', { uid, startsAt: '2027-03-15T09:00', endsAt: '2027-03-15T10:00', ...(await corps('Un')) });
    const statut = async () => (await agenda(lea)).find((e) => e.id === json.event.id).myStatus;
    expect((await api(lea, 'PATCH', `/calendar/${json.event.id}/rsvp`, { status: 'accepted' })).statut).toBe(200);
    await api(camille, 'PATCH', `/calendar/${json.event.id}`, await corps('Deux'));
    expect(await statut()).toBe('accepted');
    await api(camille, 'PATCH', `/calendar/${json.event.id}`, { ...(await corps('Deux')), startsAt: '2027-03-15T11:00', endsAt: '2027-03-15T12:00' });
    expect(await statut()).toBe('pending');
  });

  it('une application qui n’est pas à jour ne peut pas laisser l’invité avec un événement faux', async () => {
    const { uid, id } = await creer('Protégé');
    const vieux = await contenu('Changé', [camille], []);
    for (const corps of [{ startsAt: '2027-03-13T09:00', endsAt: '2027-03-13T10:00' }, { chiffre: vieux.chiffre }]) {
      expect(await api(camille, 'PATCH', `/calendar/${id}`, corps)).toMatchObject({ statut: 409, json: { code: 'distants_requis' } });
    }
    expect((await api(camille, 'PATCH', `/calendar/${id}`, { reminderMinutes: 30 })).statut).toBe(200); // propre à ce serveur
    expect((await premier(camille, uid)).startsAt).toBe('2027-03-10T09:00');
    // Une adresse d'un autre serveur mise avec les collègues : ignorée, et dite.
    const r = await api(camille, 'POST', '/calendar', { startsAt: '2027-03-14T09:00', endsAt: '2027-03-14T10:00', invitees: [dominique.adresse, lea.email], chiffre: vieux.chiffre });
    expect(r.json.nonInvites).toEqual([dominique.adresse]);
    expect(r.json.event.invitees.map((i) => i.displayName)).toEqual(['Léa']);
  });

  it('annuler : accepté, il reste barré jusqu’à ce qu’on le retire ; sans réponse, il disparaît', async () => {
    const oui = await creer('Accepté'); const rien = await creer('Sans réponse');
    await jusqua(async () => (await premier(dominique, oui.uid)) && (await premier(dominique, rien.uid)));
    await api(dominique, 'PATCH', `/calendar/distants/${S.a.domaine}/${oui.uid}`, { status: 'accepted' });
    await jusqua(async () => (await vueDe(oui.uid))[0].status === 'accepted');
    for (const { id } of [oui, rien]) expect((await api(camille, 'DELETE', `/calendar/${id}`)).statut).toBe(200);
    await jusqua(async () => (await premier(dominique, oui.uid)).annule && !(await premier(dominique, rien.uid)));
    expect((await api(dominique, 'PATCH', `/calendar/distants/${S.a.domaine}/${oui.uid}`, { status: 'declined' })).statut).toBe(409);
    expect((await api(dominique, 'DELETE', `/calendar/distants/${S.a.domaine}/${oui.uid}`)).statut).toBe(200);
    expect(await premier(dominique, oui.uid)).toBeUndefined();
    await jusqua(() => base(S.a, (b) => !b.prepare('SELECT 1 FROM agenda_invites_distants WHERE annule = 1').get()));
  });

  it('retirer de son agenda refuse, et rien ne revient ; enlevée puis remise, la personne est réinvitée', async () => {
    const { uid, id } = await creer('Insistant');
    await jusqua(() => premier(dominique, uid));
    await api(dominique, 'DELETE', `/calendar/distants/${S.a.domaine}/${uid}`);
    await jusqua(async () => (await vueDe(uid))[0].status === 'declined');
    const patch = async (titre, distants) => expect((await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu(titre, [camille], distants)) })).statut).toBe(200);
    await patch('Encore', [dominique, eve]);
    await jusqua(() => premier(eve, uid)); // l'avis est passé…
    expect(await premier(dominique, uid)).toBeUndefined(); // … mais pas pour Dominique
    await patch('Sans elle', [eve]);
    await patch('Remise', [dominique, eve]);
    expect(await lire(await jusqua(() => premier(dominique, uid)), dominique)).toMatchObject({ title: 'Remise' });
  });

  it('retirée puis remise avant que l’annulation ne parte : les deux côtés gardent la même réponse', async () => {
    const { uid, id } = await creer('Aller-retour');
    await jusqua(() => premier(dominique, uid));
    await api(dominique, 'PATCH', `/calendar/distants/${S.a.domaine}/${uid}`, { status: 'accepted' });
    await jusqua(async () => (await vueDe(uid))[0].status === 'accepted');
    for (const d of [[], [dominique]]) await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu('Aller-retour', [camille], d)) });
    await jusqua(async () => (await vueDe(uid))[0].envoi === 'remis');
    expect((await vueDe(uid))[0].status).toBe((await premier(dominique, uid)).myStatus);
  });

  it('une série : occurrences, une déplacée, une annulée, et le changement d’heure', async () => {
    const { uid, id } = await creer('Hebdo', { plus: { recurrence: 'weekly', recurrenceUntil: '2027-04-14' } });
    const c = await contenu('Hebdo, salle bleue', [camille], [dominique]);
    expect((await api(camille, 'POST', `/calendar/${id}/exception`, { date: '2027-03-17', startsAt: '2027-03-18T11:00', endsAt: '2027-03-18T12:00', color: '#db2777', ...c })).statut).toBe(200);
    expect((await api(camille, 'POST', `/calendar/${id}/exception`, { date: '2027-03-24', cancelled: true })).statut).toBe(200);
    expect(await api(camille, 'POST', `/calendar/${id}/exception`, { date: '2027-03-31', startsAt: '2027-03-31T11:00', endsAt: '2027-03-31T12:00', chiffre: c.chiffre })).toMatchObject({ statut: 409, json: { code: 'distants_requis' } });
    const l = await jusqua(async () => { const x = await chez(dominique, uid, '2027-03-01', '2027-04-30'); return x.length === 5 && x.some((e) => e.isException) && x; });
    // Depuis l'occurrence déplacée, l'organisateur retrouve le contenu de la série ; l'invité, non.
    const [, dep] = await chez(camille, uid, '2027-03-01', '2027-04-30');
    expect((await lire(dep, camille)).title).toBe('Hebdo, salle bleue');
    expect((await lire(dep.serie, camille)).title).toBe('Hebdo');
    expect(l[1].serie).toBeUndefined();
    // Occupé à chaque occurrence, déplacée comprise, et pas à sa date d'origine.
    const occupe = async (j) => (await api(camille, 'GET', `/calendar/freebusy?emails=${camille.email}&from=${j}&to=${j}T23:59`)).json.busy[camille.email].map((o) => o.startsAt);
    expect(await occupe('2027-04-07')).toEqual(['2027-04-07T09:00']);
    expect(await occupe('2027-03-18')).toEqual(['2027-03-18T11:00']);
    expect(await occupe('2027-03-24')).toEqual([]);
    // Paris change d'heure le 28 mars : 9 h reste 9 h.
    expect(l.map((e) => [e.occurrenceDate, e.startsAt])).toEqual([
      ['2027-03-10', '2027-03-10T09:00'], ['2027-03-17', '2027-03-18T11:00'], ['2027-03-31', '2027-03-31T09:00'], ['2027-04-07', '2027-04-07T09:00'], ['2027-04-14', '2027-04-14T09:00']]);
    expect(l[1]).toMatchObject({ isException: true, color: '#db2777', seriesStartsAt: '2027-03-10T09:00' });
    expect((await lire(l[1], dominique)).title).toBe('Hebdo, salle bleue');
    expect((await chez(camille, uid, '2027-03-01', '2027-04-30')).map((e) => e.startsAt)).toEqual(l.map((e) => e.startsAt));
  });

  it('un compte supprimé prévient les personnes invitées ailleurs', async () => {
    const nora = await inscrire(S.a, 'nora', 'Nora');
    await api(nora, 'GET', `/users/recipients?emails=${dominique.adresse}`);
    const uid = nouvelUid();
    expect((await api(nora, 'POST', '/calendar', { uid, startsAt: '2027-03-20T09:00', endsAt: '2027-03-20T10:00', ...(await contenu('Départ', [nora], [dominique])) })).statut).toBe(201);
    await jusqua(() => premier(dominique, uid));
    base(S.a, (b) => b.prepare("UPDATE users SET is_admin = 1 WHERE email LIKE 'camille@%'").run());
    const { id } = base(S.a, (b) => b.prepare("SELECT id FROM users WHERE email LIKE 'nora@%'").get());
    const r = await api(camille, 'DELETE', `/admin/users/${id}`);
    expect(r.statut, JSON.stringify(r.json)).toBe(200);
    await jusqua(async () => !(await premier(dominique, uid)), 25_000);
  }, 40_000);
});

describe('quand l’autre serveur ne suit pas', () => {
  it('refus nets avant d’enregistrer : inconnu, signature, horaire, clair', async () => {
    const bon = { uid: nouvelUid(), startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', ...(await contenu('X', [camille], [dominique])) };
    const avant = (await agenda(camille)).length;
    for (const [code, corps] of [
      ['distant_inconnu', { ...bon, distants: [{ email: `zoe@${S.b.domaine}`, cle: bon.distants[0].cle }] }], ['signature_invalide', { ...bon, signature: { v: 1 } }],
      ['horaire_invalide', { ...bon, endsAt: '2027-03-10T08:00' }], ['horaire_invalide', { ...bon, fuseau: 'Mars/Olympus' }], ['uid_invalide', { ...bon, uid: 'x' }], ['chiffre_requis', { ...bon, chiffre: undefined, title: 'En clair' }],
    ]) expect(await api(camille, 'POST', '/calendar', corps), code).toMatchObject({ statut: 400, json: { code } });
    expect((await agenda(camille)).length).toBe(avant);
  });

  it('éteint : l’avis attend, l’état du moment part au réveil ; la réponse aussi', async () => {
    const { uid, id } = await creer('Patient');
    await jusqua(() => premier(dominique, uid));
    await arreter(S.b);
    await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu('Un', [camille], [dominique])) });
    expect((await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu('Deux', [camille], [dominique])) })).statut).toBe(200); // déjà invitée : pas recontrôlée
    await jusqua(async () => (await vueDe(uid))[0].raison);
    expect((await vueDe(uid))[0]).toMatchObject({ envoi: 'attente', raison: expect.stringContaining('ne répond pas') });
    // Une personne nouvelle, elle, est refusée tout de suite, sans rien enregistrer.
    const r = await api(camille, 'PATCH', `/calendar/${id}`, { uid, fuseau: 'Europe/Paris', ...(await contenu('Trois', [camille], [dominique, eve])) });
    expect([200, 502]).toContain(r.statut); // 200 : sa capacité est encore en mémoire
    await lancer(S.b, S.a);
    base(S.a, (b) => b.exec('UPDATE agenda_invites_distants SET prochain = 0'));
    await jusqua(async () => ['Deux', 'Trois'].includes((await lire(await premier(dominique, uid), dominique)).title), 40_000);
  }, 90_000);

  it('un serveur plus ancien : on le dit, rien n’est enregistré', async () => {
    await arreter(S.a);
    const { writeFileSync } = await import('node:fs');
    const vieux = join(dossier, 'vieux.cjs');
    writeFileSync(vieux, `const f = JSON.stringify; JSON.stringify = (v, ...a) => (v && Array.isArray(v.capacites) ? f({ ...v, capacites: undefined }, ...a) : f(v, ...a));`);
    await arreter(S.b);
    await Promise.all([lancer(S.b, S.a, { NODE_OPTIONS: `--require "${vieux.replaceAll('\\', '/')}"` }), lancer(S.a, S.b)]);
    const avant = (await agenda(camille)).length;
    const r = await api(camille, 'POST', '/calendar', { uid: nouvelUid(), startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', ...(await contenu('Trop tôt', [camille], [dominique])) });
    expect(r).toMatchObject({ statut: 409, json: { code: 'distant_ancien', domaine: S.b.domaine, adresse: dominique.adresse } });
    expect((await agenda(camille)).length).toBe(avant);
  }, 60_000);
});
