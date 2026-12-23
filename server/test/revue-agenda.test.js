// Revue hostile des invitations entre serveurs (docs/agenda-entre-serveurs.md).
//
// Notre serveur (ici.test) face à un serveur écrit ici (ailleurs.test), qui a une vraie clé de
// fédération et répond ce qu'il veut ; puis l'appareil face à un serveur qui ment.
// `it.fails` : limite connue, écrite dans la doc (« Ce qu'on ne promet pas ») ; le test décrit l'idéal.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ICI = dirname(fileURLToPath(import.meta.url));
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, delai = 8000) {
  const fin = Date.now() + delai;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > fin) throw new Error('délai dépassé'); await attendre(20); }
}

// ── Le serveur d'en face ─────────────────────────────────────────────────────
const CLE_B = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const b = { recu: [], repondre: () => ({ ok: true }), port: 0 };
const serveurB = createServer((q, r) => {
  let c = ''; q.on('data', (d) => { c += d; });
  q.on('end', async () => {
    if (q.url === '/.well-known/comet') return r.end(JSON.stringify({ comet: 1, domaine: 'ailleurs.test', cle: CLE_B, api: `http://127.0.0.1:${b.port}/v1`, capacites: ['agenda'] }));
    const o = JSON.parse(c); const quoi = q.url.split('/').pop();
    b.recu.push({ quoi, o });
    const v = await b.repondre(quoi, o);
    r.statusCode = v?.code || 200;
    return r.end(typeof v === 'string' ? v : JSON.stringify(v?.corps ?? v));
  });
});
await new Promise((ok) => { serveurB.listen(0, '127.0.0.1', ok); });
b.port = serveurB.address().port;

const REGLAGES = { COMET_DOMAINE: 'ici.test', COMET_FEDERATION: 'ouverte', COMET_FEDERATION_HOTES: `ailleurs.test=http://127.0.0.1:${b.port}` };
const avant = Object.fromEntries(Object.keys(REGLAGES).map((k) => [k, process.env[k]]));
Object.assign(process.env, REGLAGES);

// ── L'appareil ───────────────────────────────────────────────────────────────
const cases = new Map();
vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, String(v)); }, removeItem: (k) => { cases.delete(k); } });
const monde = { annuaire: new Map(), appels: [] };
const appel = (m) => async (chemin, corps) => {
  if (chemin.startsWith('/users/recipients')) {
    const demandes = decodeURIComponent(chemin.split('emails=')[1]).split(',');
    return { recipients: demandes.filter((e) => monde.annuaire.has(e)).map((e) => structuredClone(monde.annuaire.get(e))) };
  }
  monde.appels.push({ m, chemin, corps });
  return { event: { id: 7, distants: corps?.distants || [] }, events: [] };
};
vi.mock('../../client/src/api.js', () => ({ api: { get: appel('GET'), post: appel('POST'), patch: appel('PATCH'), del: appel('DELETE') } }));

const { app } = await import('../src/server.js');
const { default: request } = await import('supertest');
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const A = await import('../src/federation/agenda.js');
const { correspondant } = await import('../src/federation/service.js');
const { terminerDepart } = await import('../src/federation/demenagement.js');
const { runReminderTick } = await import('../src/services/reminders.js');
const { msDuMur, instantDe } = await import('../src/services/agenda-occurrences.js');
const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/federation.js');
const C = await import('../../client/src/agenda-chiffre.js');
const D = await import('../../client/src/agenda-distant.js');
const E = await import('../../client/src/agenda-enregistrer.js');

const DE = 'ailleurs.test'; const DOM = `dominique@${DE}`;
const uid = () => randomBytes(16).toString('base64url');
const compte = (nom) => db.prepare("SELECT * FROM users WHERE email LIKE ? AND distant_domaine IS NULL").get(`${nom}@%`);
const http = (u, m, chemin, corps) => request(app)[m](`/api/calendar${chemin}`).set({ Authorization: `Bearer ${signToken(u)}` }).send(corps);
let lea; let marc;
beforeAll(() => {
  lea = compte('lea'); marc = compte('marc');
  correspondant(DOM, { nom: 'Dominique', cle: 'QUJD' });
});
beforeEach(() => {
  db.exec('DELETE FROM agenda_invitations; DELETE FROM events; DELETE FROM agenda_invites_distants');
  b.recu.length = 0; b.repondre = () => ({ ok: true }); monde.appels.length = 0; monde.annuaire.clear(); cases.clear(); D.oublierAttestations();
});
afterAll(() => {
  serveurB.close();
  for (const [k, v] of Object.entries(avant)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

// Ce que l'autre serveur nous envoie.
const evenement = (plus = {}) => ({ uid: uid(), revision: 1, debut: '2027-03-10T09:00', fin: '2027-03-10T10:00', jour: false, fuseau: 'Europe/Paris', couleur: '#0d9488', rappel: 0, recurrence: null, jusqua: null, chiffre: { v: 1, ct: 'QUJD', iv: 'QUJD' }, cle: 'QUJD', signature: null, exceptions: [], ...plus });
const recevoir = (e, plus = {}) => A.recevoirInvitation(DE, { v: 1, pour: 'lea@ici.test', de: { adresse: DOM, nom: 'Dominique' }, evenement: e, ...plus });
const refuse = (f) => { try { f(); } catch (e) { return e.code; } return null; };
// Ce que Léa envoie à son serveur.
const corps = (plus = {}) => ({ uid: uid(), fuseau: 'Europe/Paris', startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', chiffre: { v: 1, ct: 'QUJD', iv: 'QUJD', cles: { [lea.email]: 'QUJD' } }, signature: { v: 1, cle: 'QUJD', sig: 'QUJD', le: 1 }, distants: [{ email: DOM, cle: 'QUJD' }], ...plus });
const envoi = (u) => { const x = db.prepare('SELECT * FROM agenda_invites_distants WHERE uid = ?').get(u); return x && { ...x }; };

describe('un membre ou un autre serveur ne doit pas arrêter ce serveur', () => {
  it('une série mensuelle demandée aux limites du calendrier se termine', () => {
    const module = pathToFileURL(join(ICI, '..', 'src', 'services', 'agenda-occurrences.js')).href;
    const code = `const O = await import(${JSON.stringify(module)}); for (const d of ['2027-01-31T09:00', '+275760-01-31T09:00']) O.occurrencesDe({ debut: d, fin: d, repetition: 'monthly' }, {}, d[0] === '+' ? -Infinity : O.msDuMur('+275760-09-01T00:00'), Infinity); console.log('fini');`;
    expect(spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 5000, encoding: 'utf8' }).stdout).toMatch(/fini/);
  });

  it('200 séries journalières au contenu énorme : l’agenda répond, sans arrêter le serveur', async () => {
    const gros = { v: 1, ct: 'A'.repeat(64_000), iv: 'QUJD' };
    const normal = evenement({ recurrence: 'daily' }); recevoir(normal);
    for (let i = 0; i < 199; i += 1) refuse(() => recevoir(evenement({ recurrence: 'daily', chiffre: gros })));
    for (const q of ['?from=2027-04-01&to=2027-05-12T23:59', '']) {
      const r = await http(lea, 'get', `/${q}`);
      expect(r.status).toBe(200);
      expect(r.text.length).toBeLessThan(20e6);
      expect(r.body.events.some((e) => e.uid === normal.uid)).toBe(true);
    }
  }, 40_000);

  it('la place prise chez un membre par un autre serveur est bornée', () => {
    const c = { v: 1, ct: 'A'.repeat(4500), iv: 'QUJD' };
    const exceptions = Array.from({ length: 200 }, (_, i) => ({ date: new Date(Date.UTC(2027, 3, 1 + i)).toISOString().slice(0, 10), annulee: false, debut: '2050-03-10T09:00', fin: '2050-03-10T10:00', chiffre: c, cle: 'QUJD' }));
    const codes = Array.from({ length: 30 }, () => refuse(() => recevoir(evenement({ recurrence: 'daily', exceptions }))));
    expect(codes[0]).toBe(null); expect(codes.at(-1)).toBe('trop');
    expect(db.prepare('SELECT SUM(LENGTH(evenement)) AS n FROM agenda_invitations').get().n).toBeLessThan(9e6);
    // Gonfler une petite invitation déjà là ne contourne pas la borne.
    const petite = evenement({ recurrence: 'daily' });
    db.exec('DELETE FROM agenda_invitations WHERE rowid = (SELECT MAX(rowid) FROM agenda_invitations)'); recevoir(petite);
    expect(refuse(() => recevoir({ ...petite, revision: 2, exceptions }))).toBe(null);
    expect(refuse(() => { const p = evenement(); recevoir(p); recevoir({ ...p, revision: 2, recurrence: 'daily', exceptions }); })).toBe('trop');
  });
});

describe('file et concurrence', () => {
  const creer = async (c) => { const r = await http(lea, 'post', '/', c); expect(r.status, r.text).toBe(201); await jusqua(() => envoi(c.uid)?.envoi !== 'attente'); return r.body.event.id; };

  it('réponses tordues : aucune ne devient un statut, ni une phrase affichée', async () => {
    for (const v of ['null', '<html>', { statut: 'partie' }, { statut: '__proto__' }, { statut: { a: 1 } }, { code: 400, corps: { code: 'x', error: '<img src=x>' } }]) {
      b.repondre = () => v; const c = corps(); await creer(c);
      expect(envoi(c.uid)).toMatchObject({ statut: 'pending', parti: 0 });
      expect(envoi(c.uid).raison || '').not.toMatch(/img/);
    }
    b.repondre = () => 'x'.repeat(5e6); const c = corps(); await http(lea, 'post', '/', c);
    await jusqua(() => envoi(c.uid).raison);
    expect(envoi(c.uid)).toMatchObject({ envoi: 'attente', statut: 'pending' });
  });

  it('modifié, puis supprimé pendant un envoi ; retiré puis remis pendant l’annulation', async () => {
    const retenir = () => { let ouvrir; const porte = new Promise((r) => { ouvrir = r; }); let n = 0; b.repondre = async () => { n += 1; if (n === 1) await porte; return { ok: true, statut: 'pending' }; }; b.recu.length = 0; return ouvrir; };
    const c = corps(); let ouvrir = retenir();
    const { id } = (await http(lea, 'post', '/', c)).body.event; await jusqua(() => b.recu.length);
    await http(lea, 'patch', `/${id}`, { ...c, startsAt: '2027-03-11T09:00', endsAt: '2027-03-11T10:00' }); ouvrir();
    await jusqua(() => envoi(c.uid).envoi === 'remis');
    expect(b.recu.map((x) => x.o.evenement.debut)).toEqual(['2027-03-10T09:00', '2027-03-11T09:00']);

    ouvrir = retenir(); await http(lea, 'patch', `/${id}`, { ...c, distants: [] }); await jusqua(() => b.recu.length);
    await http(lea, 'patch', `/${id}`, c); ouvrir(); await jusqua(() => envoi(c.uid).envoi === 'remis');
    expect(b.recu.map((x) => x.quoi)).toEqual(['annulation', 'invitation']);
    expect(b.recu[1].o.evenement.revision).toBeGreaterThan(b.recu[0].o.revision);

    ouvrir = retenir(); await http(lea, 'patch', `/${id}`, c); await jusqua(() => b.recu.length);
    await http(lea, 'delete', `/${id}`); ouvrir(); await jusqua(() => !envoi(c.uid));
    expect(b.recu.map((x) => x.quoi)).toEqual(['invitation', 'annulation']);
  });

  it('réponse arrivée avant la fin de l’envoi : elle l’emporte ; réponse à l’ancien horaire : ignorée', async () => {
    const c = corps(); const repondre = (statut, revision, plus = {}) => refuse(() => A.recevoirReponse(DE, { v: 1, pour: 'lea@ici.test', de: DOM, uid: c.uid, statut, revision, ...plus }));
    b.repondre = (_, o) => { repondre('accepted', o.evenement.revision); return { ok: true, statut: 'pending' }; };
    const id = await creer(c); const premiere = b.recu[0].o.evenement.revision;
    expect(envoi(c.uid).statut).toBe('accepted');
    b.repondre = () => ({ ok: true, statut: 'pending' });
    await http(lea, 'patch', `/${id}`, { ...c, startsAt: '2027-03-11T09:00', endsAt: '2027-03-11T10:00' });
    repondre('accepted', premiere);
    expect(envoi(c.uid).statut).toBe('pending');
    // Au nom d'un autre, ou à un autre organisateur.
    expect(repondre('accepted', Number.MAX_SAFE_INTEGER, { de: `eve@${DE}` })).toBe('introuvable');
    expect(repondre('accepted', Number.MAX_SAFE_INTEGER, { de: 'dominique@banque.test' })).toBe('usurpation');
    expect(repondre('accepted', Number.MAX_SAFE_INTEGER, { pour: 'marc@ici.test' })).toBe('introuvable');
    expect(envoi(c.uid).statut).toBe('pending');
  });

  it('base restaurée depuis une sauvegarde : les changements suivants ne passent pas pour des retards', async () => {
    const c = corps(); const id = await creer(c);
    const sauvegarde = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    for (const h of ['11', '12']) { await http(lea, 'patch', `/${id}`, { ...c, startsAt: `2027-03-10T${h}:00`, endsAt: `2027-03-10T${h}:30` }); await jusqua(() => envoi(c.uid).envoi === 'remis'); }
    const vue = b.recu.at(-1).o.evenement.revision;
    db.prepare('UPDATE events SET revision = ?, revision_horaires = ?, starts_at = ?, ends_at = ? WHERE id = ?').run(sauvegarde.revision, sauvegarde.revision_horaires, sauvegarde.starts_at, sauvegarde.ends_at, id);
    await attendre(5);
    await http(lea, 'patch', `/${id}`, { ...c, startsAt: '2027-03-10T15:00', endsAt: '2027-03-10T16:00' }); await jusqua(() => envoi(c.uid).envoi === 'remis');
    expect(b.recu.at(-1).o.evenement.revision).toBeGreaterThan(vue);
    const derniere = b.recu.at(-1).o.evenement.revision;
    db.prepare('UPDATE events SET revision = 1 WHERE id = ?').run(id); await attendre(5);
    await http(lea, 'delete', `/${id}`); await jusqua(() => !envoi(c.uid));
    expect(b.recu.at(-1)).toMatchObject({ quoi: 'annulation' });
    expect(b.recu.at(-1).o.revision).toBeGreaterThanOrEqual(derniere);
  });

  it('répondre depuis un écran resté à l’ancien horaire ne vaut pas pour le nouveau', async () => {
    const e = evenement(); recevoir(e); recevoir({ ...e, revision: 2, debut: '2027-03-10T06:00', fin: '2027-03-10T07:00' });
    const repondre = (vu) => http(lea, 'patch', `/distants/${DE}/${e.uid}`, { status: 'accepted', ...(vu ? { vu } : {}) });
    const r = await repondre({ startsAt: e.debut, endsAt: e.fin, recurrence: null, recurrenceUntil: null });
    expect(r.status).toBe(409); expect(r.body.code).toBe('horaire_change');
    expect(A.listerInvitations(lea.id, -Infinity, Infinity)[0].myStatus).toBe('pending');
    expect((await repondre({ startsAt: '2027-03-10T06:00', endsAt: '2027-03-10T07:00', recurrence: null, recurrenceUntil: null })).status).toBe(200);
    expect((await repondre(null)).status).toBe(200); // une application qui ne le dit pas : comme avant
  });
});

describe('événements déjà là, comptes qui bougent', () => {
  it('le fuseau d’un événement sans invité d’ailleurs est gardé pour plus tard', async () => {
    const r = await http(lea, 'post', '/', { title: 'x', startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', fuseau: 'Asia/Tokyo' });
    expect(r.body.event.fuseau).toBe('Asia/Tokyo');
    for (const f of ['Mars/Olympus', {}, 5]) expect((await http(lea, 'post', '/', { title: 'x', startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', fuseau: f })).body.event.fuseau).toBe(null);
  });

  it('une ancienne série, écrite « 2027-03-10 09:00:00 », peut recevoir un invité d’ailleurs', async () => {
    const id = db.prepare("INSERT INTO events (owner_id, title, starts_at, ends_at, recurrence) VALUES (?, 'v', '2027-03-10 09:00', '2027-03-10 10:00:00', 'weekly')").run(lea.id).lastInsertRowid;
    const c = corps({ recurrence: 'weekly' }); delete c.startsAt; delete c.endsAt;
    const r = await http(lea, 'patch', `/${id}`, c);
    expect(r.status, r.text).toBe(200);
    await jusqua(() => b.recu.length);
    expect(b.recu[0].o.evenement).toMatchObject({ debut: '2027-03-10T09:00', fin: '2027-03-10T10:00' });
  });

  it('un nom qui retourne l’affichage n’arrive pas chez l’organisateur', async () => {
    correspondant(DOM, { nom: 'Dom\u202etset.euqnab@' });
    const r = await http(lea, 'post', '/', corps());
    expect(r.body.event.distants[0].nom).toBe('Domtset.euqnab@');
  });

  it('un compte parti vers un autre serveur ne reçoit plus les rappels de ses invitations', () => {
    const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash) VALUES ('nora@comet.mail', 'Nora', 'x')").run().lastInsertRowid);
    const e = evenement({ fuseau: null, recurrence: 'daily', rappel: 30, debut: '2020-01-01T09:00', fin: '2020-01-01T10:00' });
    recevoir(e, { pour: 'nora@ici.test' });
    A.modifierInvitation(id, DE, e.uid, { status: 'accepted' });
    const avantNeuf = new Date(); avantNeuf.setHours(8, 45, 0, 0);
    expect(A.invitationsARappeler(avantNeuf.getTime())).toHaveLength(1);
    db.prepare("INSERT INTO demenagement_departs (id, user_id, de, vers, domaine, jeton, etat) VALUES ('d1', ?, 'nora@ici.test', ?, ?, 'jeton', 'transfert')").run(id, `nora@${DE}`, DE);
    terminerDepart(DE, { id: 'd1', jeton: 'jeton' });
    expect(A.invitationsARappeler(avantNeuf.getTime())).toEqual([]);
  });
});

describe('qui voit quoi', () => {
  it('un tiers ne voit rien ; un collègue invité ne voit ni la clé, ni l’état d’envoi d’un autre', async () => {
    const c = corps({ invitees: [marc.email], chiffre: { v: 1, ct: 'QUJD', iv: 'QUJD', cles: { [lea.email]: 'QUJD', [marc.email]: 'TUFSQw' } } });
    b.repondre = () => ({ code: 404, corps: { code: 'inconnu' } });
    const { id } = (await http(lea, 'post', '/', c)).body.event; await jusqua(() => envoi(c.uid).envoi === 'echec');
    const chezMarc = (await http(marc, 'get', '/')).body.events.find((e) => e.uid === c.uid);
    expect(chezMarc.distants).toEqual([{ email: DOM, nom: expect.any(String), domaine: DE, status: 'pending' }]);
    expect(chezMarc.chiffre.cle).toBe('TUFSQw');
    for (const [m, ch, x] of [['patch', `/${id}`, c], ['post', `/${id}/exception`, { date: '2027-03-10', cancelled: true }], ['delete', `/${id}`]]) expect((await http(marc, m, ch, x)).status).toBe(404);
    const sophie = compte('sophie');
    expect(JSON.stringify((await http(sophie, 'get', '/')).body)).not.toContain(c.uid);
    const occupe = (await http(marc, 'get', `/freebusy?emails=${DOM},${lea.email}&from=2027-03-10&to=2027-03-10`)).body.busy;
    expect(occupe[DOM]).toBe(null); expect(JSON.stringify(occupe)).not.toContain(c.uid);
  });
});

describe('heures', () => {
  it('le serveur et l’appareil donnent le même instant, heures sautées et doublées comprises', () => {
    const ecarts = [];
    for (const f of ['Europe/Paris', 'America/New_York', 'Australia/Lord_Howe', 'America/St_Johns', 'Asia/Kathmandu', 'Pacific/Apia', 'Antarctica/Troll']) {
      for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2028, 0, 1); t += 1800_000) {
        const mur = new Date(t).toISOString().slice(0, 16);
        const s = new Date(instantDe(mur, f)).toISOString().slice(0, 16); const a = D.convertirMur(mur, f, 'UTC');
        if (s !== a) ecarts.push(`${mur} ${f} : ${s} ici, ${a} sur l’appareil`);
      }
    }
    expect(ecarts).toEqual([]);
  });

  it('le rappel écrit l’heure de l’organisateur, même sautée ici ce jour-là', () => {
    // 2 h 30 n'existe pas à Paris le 28 mars 2027 ; à Tokyo, si.
    const saute = [2027, 2, 28, 2, 30]; const ici = new Date(...saute);
    if (ici.getHours() === 2) return; // ce poste ne change pas d'heure cette nuit-là
    const e = evenement({ fuseau: 'Asia/Tokyo', debut: '2027-03-28T02:30', fin: '2027-03-28T03:00', rappel: 15 }); recevoir(e);
    A.modifierInvitation(lea.id, DE, e.uid, { status: 'accepted' });
    vi.useFakeTimers({ now: instantDe('2027-03-28T02:20', 'Asia/Tokyo'), toFake: ['Date'] });
    try { runReminderTick(); } finally { vi.useRealTimers(); }
    const { subject } = db.prepare("SELECT subject FROM messages WHERE subject LIKE '%Asia/Tokyo%' ORDER BY id DESC").get();
    expect(subject).toMatch(/02:30/);
  });
});

// ── L'appareil face à un serveur qui ment ────────────────────────────────────
describe('l’appareil', () => {
  let camille; let dominique; let eve; let serveur; let intrus;
  const personne = async (email) => {
    const kp = await cc.generateKeyPair(); const identite = await cc.creerIdentiteSignature(kp.privateKey); const publicKey = await cc.exportPublicKey(kp);
    return { email, publicKey, privee: kp.privateKey, identite, certificat: await cc.certifierCle(identite, publicKey) };
  };
  async function federe(p, cle, { cleChiffrement = p.publicKey, certificat = p.certificat } = {}) {
    const e = { adresse: p.email, cle: cleChiffrement, date: '2026-01-01T00:00:00Z' };
    const enregistrement = {
      ...e, signature: await cc.signerTexte(cle, ['comet-cle-v1', e.adresse, e.cle, e.date].join('\n')), cleSignature: p.identite.publicKey,
      signature2: await cc.signerTexte(cle, ['comet-cle-v2', e.adresse, e.cle, p.identite.publicKey, e.date].join('\n')), ...(certificat ? { certificat } : {}),
    };
    return { email: p.email, publicKey: cleChiffrement, federe: { domaine: p.email.split('@')[1], nom: '', serveur: { cle: cle.publicKey }, enregistrement } };
  }
  beforeAll(async () => {
    [camille, dominique, eve] = await Promise.all(['camille@ici.test', DOM, `eve@${DE}`].map(personne));
    [serveur, intrus] = (await Promise.all(['s1@x.test', 's2@x.test'].map(personne))).map((p) => p.identite);
  });
  beforeEach(async () => { monde.annuaire.set(dominique.email, await federe(dominique, serveur)); });

  /** Une série de Dominique, telle que notre serveur la rend à Camille. */
  async function vue({ date = '', debut = '2027-03-10T09:00', fin = '2027-03-10T10:00', titre = 'Hirondelle' } = {}) {
    const { chiffre, distants } = await C.sceller({ title: titre, description: '', location: '' }, { moi: dominique, distants: [camille] });
    const serie = { recurrence: 'weekly', jusqua: null };
    const signature = await D.signerEvenement({ uid: 'A'.repeat(22), date, debut, fin, fuseau: 'Europe/Paris', ...serie, chiffre }, dominique.identite);
    return {
      id: `d:${DE}:${'A'.repeat(22)}`, uid: 'A'.repeat(22), isOwner: false, invitees: [], distants: [], distant: { domaine: DE }, organisateur: { email: DOM, nom: 'Dominique' },
      fuseau: 'Europe/Paris', allDay: false, startsAt: debut, endsAt: fin, seriesStartsAt: '2027-03-10T09:00', seriesEndsAt: '2027-03-10T10:00', recurrence: 'weekly', recurrenceUntil: null,
      occurrenceDate: date || debut.slice(0, 10), ...(date ? { isException: true } : {}), chiffre: { v: 1, ct: chiffre.ct, iv: chiffre.iv, cle: distants[0].cle }, signature, myStatus: 'pending', reminderMinutes: 0,
    };
  }
  const ouvrir = (l) => D.ouvrirAgenda([].concat(l), camille.privee, { fuseau: 'Europe/Paris' });

  it('retour à la ligne glissé dans un champ, doublon, horaire décalé : rien ne passe pour signé', async () => {
    const s = await vue();
    const [x] = await ouvrir({ ...s, uid: `${s.uid}\n` }); expect(x.bloque).toBeTruthy();
    const [y] = await ouvrir({ ...s, fuseau: 'Europe/Paris\nweekly', recurrence: null }); expect(y.bloque).toBeTruthy();
    const [z] = await ouvrir({ ...s, occurrenceDate: '2027-03-17', startsAt: '2027-03-18T03:00', endsAt: '2027-03-18T04:00' });
    expect(z).toMatchObject({ startsAt: '2027-03-17T09:00', endsAt: '2027-03-17T10:00' }); // l'horaire signé, pas celui du serveur
  });

  it('occurrence modifiée avant notre invitation : pas ouverte pour nous, mais personne n’est accusé', async () => {
    const serie = await vue(); const ex = await vue({ date: '2027-03-17', debut: '2027-03-18T11:00', fin: '2027-03-18T12:00' });
    // Ce que rend notre serveur : l'horaire et la signature de l'occurrence, le contenu de la série.
    const [x, y] = await ouvrir([serie, { ...ex, chiffre: serie.chiffre, contenuDeSerie: true }]);
    expect(x.title).toBe('Hirondelle');
    expect(y).toMatchObject({ illisible: true, startsAt: '2027-03-18T11:00' });
    expect(y.bloque).toMatch(/organisateur/); expect(y.bloque).not.toMatch(/un serveur a pu/);
    // La même, d'avant les signatures.
    const [, z] = await ouvrir([serie, { ...ex, chiffre: serie.chiffre, contenuDeSerie: true, signature: null }]);
    expect(z.bloque).not.toMatch(/un serveur a pu/);
  });

  const formulaire = (distants) => ({ ...E.formulaireDe({
    id: 7, title: 'Projet', isOwner: true, startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00', color: '#4f46e5', invitees: [], distants, uid: 'B'.repeat(22), fuseau: 'Europe/Paris', recurrence: null,
  }), title: 'Projet, suite' });
  const invite = { email: DOM, nom: '', domaine: DE, status: 'accepted', envoi: 'remis' };
  const enregistrer = (form, confirmer = () => true) => E.enregistrer(form, { moi: camille, identite: camille.identite, privateKey: camille.privee, confirmer });

  it('invitée d’ailleurs présentée comme un compte d’ici, avec la clé du serveur : rien n’est scellé pour elle', async () => {
    monde.annuaire.set(DOM, { email: DOM, publicKey: eve.publicKey, signPublicKey: eve.identite.publicKey, certificat: eve.certificat });
    const questions = [];
    const r = await enregistrer(formulaire([invite]), (t) => { questions.push(t); return false; });
    expect(r.ok).toBe(false); expect(questions[0]).toMatch(/déjà invitée/);
    expect(monde.appels).toHaveLength(0);
    await enregistrer(formulaire([invite])); // et si l'on accepte de la retirer, elle l'est vraiment
    expect(Object.keys(monde.appels[0].corps.chiffre.cles)).toEqual([camille.email]);
  });

  it('clé de chiffrement remplacée par un serveur qui en retire le certificat : demandé avant l’envoi', async () => {
    await enregistrer(formulaire([invite])); // l'appareil a vu la clé certifiée par l'identité
    F.retenirCleSignature(DOM, dominique.identite.publicKey); monde.appels.length = 0;
    monde.annuaire.set(DOM, await federe(dominique, serveur, { cleChiffrement: eve.publicKey, certificat: null }));
    const questions = [];
    await enregistrer(formulaire([invite]), (t) => { questions.push(t); return false; });
    expect(questions.join()).toMatch(/certificat/); expect(monde.appels).toHaveLength(0);
  });

  it('clé attestée par un autre serveur que celui déjà connu : refusée', async () => {
    await enregistrer(formulaire([invite])); monde.appels.length = 0;
    monde.annuaire.set(DOM, await federe({ ...eve, email: DOM }, intrus));
    expect((await enregistrer(formulaire([invite]), () => false)).ok).toBe(false); expect(monde.appels).toHaveLength(0);
  });

  // ── Confirmés, pas corrigés ici ──
  it.fails('notre serveur retire `distant` et décale l’heure : l’invitation passe pour un événement d’ici', async () => {
    const [x] = await ouvrir({ ...(await vue()), distant: undefined, signature: null, startsAt: '2027-03-10T14:00', endsAt: '2027-03-10T15:00' });
    expect(x.bloque || x.nonSigne).toBeTruthy();
  });
  it('le serveur de l’organisateur ne lui fait pas signer un autre horaire de série sans le montrer', async () => {
    const questions = [];
    const s = { ...formulaire([invite]).source, recurrence: 'weekly', recurrenceUntil: null, occurrenceDate: '2027-03-17', startsAt: '2027-03-17T09:00', endsAt: '2027-03-17T10:00', seriesStartsAt: '2027-03-10T06:00', seriesEndsAt: '2027-03-10T07:00' };
    await enregistrer({ ...E.formulaireDe(s), scope: 'series', title: 'Bis' }, (t) => { questions.push(t); return false; });
    expect(questions[0]).toMatch(/horaire de base.*0?6[:h]00/);
    expect(monde.appels.filter((a) => a.m === 'PATCH')).toHaveLength(0);
  });
  it.fails('une personne d’ailleurs, invitée pour la première fois, présentée comme un compte d’ici : le titre part sans que son serveur soit nommé', async () => {
    monde.annuaire.set(DOM, { email: DOM, publicKey: eve.publicKey });
    const questions = [];
    await enregistrer({ ...formulaire([]), invitees: DOM }, (t) => { questions.push(t); return true; });
    expect(questions.join()).toContain(DE);
  });
  it('le serveur de l’organisateur ajoute un invité à la liste : l’appareil demande avant de lui ouvrir le titre', async () => {
    monde.annuaire.set(eve.email, await federe(eve, serveur));
    const questions = [];
    await enregistrer(formulaire([invite, { ...invite, email: eve.email }]), (t) => { questions.push(t); return true; });
    expect(questions.join()).toContain(eve.email);
  });
});
