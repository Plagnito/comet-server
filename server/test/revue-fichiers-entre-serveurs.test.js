// Revue de sécurité des fichiers partagés entre serveurs (docs/stockage-et-fichiers.md, L8 à L10).
//
// Deux vrais serveurs jetables (A : Camille ; B : Dominique) et un troisième, M, écrit ici : il a
// une vraie clé de fédération et signe correctement, mais répond et demande ce qu'il veut. M joue
// tour à tour le serveur d'un membre (face à A) et celui d'un propriétaire (face à B).
//
// « À CORRIGER » : le test décrit le comportement voulu ; il est rouge tant que le défaut est là.
// « TIENT » : le test montre qu'une protection résiste.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createServeurHttp, request as requeteHttp } from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chaineCanonique, digestDe, nouveauNonce, signer, texteCle } from '../src/federation/signature.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Revue-entre-serveurs-2026!';

// ── L'appareil : le vrai module du client, qui parle au serveur de `cible` ───────────────────
const cible = { s: null, u: null };
const fetchReel = globalThis.fetch;
vi.stubGlobal('fetch', (url, opts) => fetchReel(typeof url === 'string' && url.startsWith('/') ? `${cible.s.url}${url}` : url, opts));
const appel = (m) => async (chemin, corps) => {
  const r = await fetchReel(`${cible.s.url}/api${chemin}`, {
    method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${cible.u.jeton}` },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const json = await r.json().catch(() => null);
  if (r.status >= 400) throw Object.assign(new Error(json?.error || String(r.status)), { status: r.status, data: json });
  return json;
};
vi.mock('../../client/src/api.js', () => ({
  api: { get: appel('GET'), post: appel('POST'), patch: appel('PATCH'), put: appel('PUT'), del: appel('DELETE') },
  getToken: () => cible.u?.jeton,
}));
const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/fichiers-chiffres.js');
const P = await import('../../client/src/partages-signes.js');
const cases = new Map(); // ce que l'appareil retient
vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, v); }, removeItem: (k) => { cases.delete(k); } });

// ── Outils ───────────────────────────────────────────────────────────────────
const portLibre = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, { delai = 15_000, pas = 100 } = {}) {
  const fin = Date.now() + delai;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fin) throw new Error('délai dépassé');
    await attendre(pas);
  }
}
const avant = (promesse, ms) => Promise.race([promesse, attendre(ms).then(() => 'trop long')]);
const dossier = mkdtempSync(join(tmpdir(), 'comet-revue-fichiers-'));
const S = {
  a: { domaine: 'serveur-a.test', secret: 'secret-serveur-A-revue-fichiers-0123456789' },
  b: { domaine: 'serveur-b.test', secret: 'secret-serveur-B-revue-fichiers-9876543210' },
};

function lancer(s, plus = {}) {
  const env = { ...process.env };
  delete env.COMET_SEED_DEMO;
  delete env.COMET_VOLUMES;
  s.pieces = join(dossier, `${s.domaine}-pieces`);
  mkdirSync(s.pieces, { recursive: true });
  const hotes = [S.a, S.b, M].filter((x) => x !== s).map((x) => `${x.domaine}=http://127.0.0.1:${x.port}`).join(',');
  Object.assign(env, {
    NODE_ENV: 'test', PORT: String(s.port), HOST: '127.0.0.1', JWT_SECRET: s.secret, COMET_DB_PATH: s.db,
    COMET_INSCRIPTION: 'ouverte', COMET_DOMAINE: s.domaine, COMET_FEDERATION: 'ouverte', COMET_FEDERATION_HOTES: hotes,
    COMET_ATTACHMENTS_DIR: s.pieces, COMET_VOLUMES_FILE: join(dossier, `${s.domaine}-volumes.json`), COMET_UPLOAD_MIN_FREE_BYTES: '0',
    // Le débit par serveur n'est pas le sujet de la plupart des tests ; ceux dont c'est le
    // sujet relancent le serveur avec le réglage par défaut. « loopback » : M varie son adresse IP.
    COMET_FEDERATION_DEBIT: '100000', COMET_TRUST_PROXY: 'loopback',
    ...plus,
  });
  for (const k of Object.keys(env)) if (env[k] === null) delete env[k];
  s.proc = spawn(process.execPath, [SERVEUR], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = '';
  s.proc.stdout.on('data', (d) => { s.journal += d; });
  s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => { try { return (await fetchReel(`${s.url}/api/health`)).ok; } catch { return false; } }, { delai: 30_000 });
}
async function arreter(s) {
  if (!s.proc || s.proc.exitCode !== null) return;
  const fini = new Promise((r) => s.proc.once('exit', r));
  s.proc.kill();
  await Promise.race([fini, attendre(5000)]);
}
async function relancer(s, plus) { await arreter(s); await lancer(s, plus); }

async function inscrire(s, local, nom, email = `${local}@comet.mail`) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const encPrivateKey = await cc.wrapPrivateKey(kp, MDP);
  const r = await fetchReel(`${s.url}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey }),
  });
  const json = await r.json();
  expect(r.status, JSON.stringify(json)).toBe(201);
  return { jeton: json.token, email, adresse: `${local}@${s.domaine}`, publicKey, privee: kp.privateKey };
}
async function brut(s, u, methode, chemin, corps = undefined, entetes = {}) {
  const objet = corps !== undefined && !Buffer.isBuffer(corps);
  const r = await fetchReel(`${s.url}/api${chemin}`, {
    method: methode, headers: { authorization: `Bearer ${u.jeton}`, ...(objet ? { 'content-type': 'application/json' } : {}), ...entetes },
    body: objet ? JSON.stringify(corps) : corps,
  });
  const octets = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(octets.toString('utf8')); } catch { /* */ }
  return { statut: r.status, json, octets, entetes: r.headers };
}
const lireBase = (s, faire, ecriture = false) => {
  const b = new DatabaseSync(s.db, { readOnly: !ecriture });
  try { return faire(b); } finally { b.close(); }
};
const en = (s, u) => { cible.s = s; cible.u = u; };
const texte = async (blob) => Buffer.from(await blob.arrayBuffer()).toString();
const fichier = (nom, contenu) => new File([contenu], nom, { type: 'text/plain', lastModified: 1_700_000_000_000 });
const nouvelId = () => randomBytes(16).toString('base64url');
const xor = (a, b) => Buffer.from(a.subarray(0, Math.min(a.length, b.length)).map((v, i) => v ^ b[i]));

// ── M : un serveur qui signe juste et se conduit mal ─────────────────────────
const cles = generateKeyPairSync('ed25519');
const M = {
  domaine: 'serveur-m.test', privee: cles.privateKey, cle: cles.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  capacites: ['fichiers-ecriture'], gens: new Map(), gerer: {}, vus: [], tenues: new Set(), wellKnown: null,
};
const TENU = Symbol('réponse tenue ouverte');
const chemin = (c) => `/v1/fichiers/${c}`;
function reponsesDeM(o, c) {
  if (c === '/v1/cles') {
    const date = new Date().toISOString();
    return { cles: Object.fromEntries(o.adresses.map((a) => {
      const g = M.gens.get(a); if (!g) return [a, null];
      const enr = { adresse: a, cle: g.publicKey, date };
      return [a, { ...enr, nom: g.nom, signature: signer(M.privee, texteCle(enr)) }];
    })) };
  }
  if (c === chemin('partage') || c === chemin('retrait')) return { ok: true };
  return null;
}
async function demarrerM() {
  M.port = await portLibre();
  M.serveur = createServeurHttp((req, res) => {
    const morceaux = [];
    M.tenues.add(res); res.on('close', () => M.tenues.delete(res));
    req.on('data', (d) => morceaux.push(d));
    req.on('error', () => {});
    req.on('end', async () => {
      const json = (statut, o) => { res.writeHead(statut, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/.well-known/comet') {
        if (M.wellKnown) await M.wellKnown();
        return json(200, { comet: 1, domaine: M.domaine, cle: M.cle, api: `http://127.0.0.1:${M.port}/api/federation/v1`, capacites: M.capacites });
      }
      const c = req.url.replace('/api/federation', '');
      const corps = Buffer.concat(morceaux);
      let o = null; try { o = JSON.parse(corps.toString('utf8')); } catch { /* un paquet */ }
      M.vus.push({ chemin: c, objet: o, corps });
      const g = M.gerer[c];
      const r = g ? await g(o, res, corps) : reponsesDeM(o, c);
      if (r === TENU || res.writableEnded) return;
      if (r === null || r === undefined) return json(404, { error: 'Demande inconnue de ce serveur.', code: 'inconnue' });
      if (r.statut) return json(r.statut, r.json);
      json(200, r);
    });
  });
  await new Promise((ok) => M.serveur.listen(M.port, '127.0.0.1', ok));
}
const oublierM = () => { M.gerer = {}; M.vus = []; M.wellKnown = null; for (const r of M.tenues) r.destroy(); };
// Une réponse qui n'en finit pas : un espace de temps en temps, jamais de silence de 8 s.
const goutteAGoutte = (o, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write(' ');
  const t = setInterval(() => res.write(' '), 1000);
  res.on('close', () => clearInterval(t));
  return TENU;
};
const ipAuHasard = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250) + 1).join('.')}`;
function entetesSignes(s, c, corps, { emetteur = M.domaine, date = new Date().toISOString(), nonce = nouveauNonce(), hote = s.domaine, signeSur = c, digest = digestDe(corps) } = {}) {
  return {
    'content-type': 'application/octet-stream', 'comet-emetteur': emetteur, 'comet-date': date, 'comet-nonce': nonce, 'content-digest': digest,
    'comet-signature': signer(M.privee, chaineCanonique({ methode: 'POST', hote, chemin: signeSur, emetteur, date, nonce, digest })),
    'x-forwarded-for': ipAuHasard(),
  };
}
const urlFed = (s, c) => `${s.url}/api/federation${c}`;
async function demandeDeM(s, c, objet, { entetes, ...o } = {}) {
  const corps = Buffer.isBuffer(objet) ? objet : Buffer.from(typeof objet === 'string' ? objet : JSON.stringify(objet));
  const r = await fetchReel(urlFed(s, c), { method: 'POST', headers: entetes || entetesSignes(s, c, corps, o), body: corps });
  const octets = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(octets.toString('utf8')); } catch { /* */ }
  return { statut: r.status, json, octets };
}
const paquetDeM = (s, entete, octets, o) => demandeDeM(s, chemin('paquet'), Buffer.concat([Buffer.from(`${JSON.stringify(entete)}\n`), octets]), o);
const CHIFFREMENT = { v: 1, sel: 'c2VsLWRlLXRlc3Q=', tranche: 65536 };
// Un envoi complet d'octets quelconques, au nom d'`eveM`.
async function versionDeM(element, octets = randomBytes(40)) {
  const pour = eveM.adresse;
  const { json } = await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element, envoi: { taille: octets.length, chiffrement: CHIFFREMENT } });
  return paquetDeM(S.a, { pour, envoi: json.envoi.id, debut: 0 }, octets);
}

let camille, eveA, dominique, eveB, eveM, moi;
beforeAll(async () => {
  await demarrerM();
  [S.a.port, S.b.port] = await Promise.all([portLibre(), portLibre()]);
  S.a.db = join(dossier, 'a.db'); S.b.db = join(dossier, 'b.db');
  await Promise.all([lancer(S.a), lancer(S.b)]);
  camille = await inscrire(S.a, 'camille', 'Camille');
  eveA = await inscrire(S.a, 'eve', 'Ève', 'eve.perso@exemple.test'); // inscrite sous une adresse à elle
  dominique = await inscrire(S.b, 'dominique', 'Dominique');
  eveB = await inscrire(S.b, 'eve', 'Ève');
  const kp = await cc.generateKeyPair();
  eveM = { adresse: `eve@${M.domaine}`, publicKey: await cc.exportPublicKey(kp), nom: 'Ève' };
  M.gens.set(eveM.adresse, eveM);
  moi = { email: camille.email, publicKey: camille.publicKey };
}, 90_000);

afterAll(async () => {
  for (const s of [S.a, S.b]) await arreter(s);
  M.serveur.closeAllConnections(); M.serveur.close();
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* le système nettoiera */ }
}, 30_000);

// ── Raccourcis de scénario ───────────────────────────────────────────────────
const oui = { confirmer: () => true };
async function deCamille(nom, contenu, dans = null) {
  en(S.a, camille);
  return F.televerser(fichier(nom, contenu), { dossier: dans, moi, privateKey: camille.privee });
}
async function partage(noeud, u, droit) { en(S.a, camille); return F.partager(noeud, u.adresse, droit, oui); }
const retirerPartage = (noeud, u) => brut(S.a, camille, 'DELETE', `/fichiers/noeuds/${noeud.id}/partages?email=${encodeURIComponent(u.adresse)}`);
async function chezCamille(id, dossierOuvert = null) {
  en(S.a, camille);
  const r = await brut(S.a, camille, 'GET', dossierOuvert ? `/fichiers?dossier=${dossierOuvert.id}` : '/fichiers');
  return (await F.ouvrirNoeuds(r.json.noeuds, dossierOuvert ? { cleDossier: dossierOuvert.cleBrute } : { privateKey: camille.privee })).find((n) => n.id === id);
}
async function chezDominique(id) {
  en(S.b, dominique);
  const r = await brut(S.b, dominique, 'GET', '/fichiers/partages-avec-moi');
  return (await P.ouvrirPartages(r.json.noeuds, { privateKey: dominique.privee })).find((n) => n.id === id);
}
// Les envois laissés ouverts par un test compteraient dans le plafond du suivant.
async function viderEnvois() {
  for (const { id } of lireBase(S.a, (b) => b.prepare('SELECT id FROM fichiers_envois').all())) await brut(S.a, camille, 'DELETE', `/fichiers/envois/${id}`);
}
// Un élément que M sert à Dominique. `cle` : la clé du nœud (celle de sa vraie propriétaire).
async function elementDeM({ type = 'fichier', nom = 'partagé.txt', cle = F.nouvelleCle(), ...plus } = {}) {
  return {
    id: nouvelId(), type, ...(await F.scellerMeta({ nom, mime: 'text/plain' }, cle)), cle: await F.envelopperPourCompte(cle, dominique.publicKey),
    droit: 'ecriture', versionId: type === 'fichier' ? 1 : null, taille: 10, creeLe: '2026-12-01 10:00:00', majLe: '2026-12-01 10:00:00', ...plus,
  };
}
async function annonceDeM(element, de = `camille@${M.domaine}`) {
  const r = await demandeDeM(S.b, chemin('partage'), { v: 1, pour: dominique.adresse, de: { adresse: de, nom: 'Camille' }, element });
  expect(r.statut, JSON.stringify(r.json)).toBe(200);
}
const servir = (...elements) => { M.gerer[chemin('elements')] = (o) => ({ elements: Object.fromEntries(o.ids.map((id) => [id, elements.find((e) => e.id === id) || null])) }); };

describe('CORRIGÉ : ce qu’un serveur ou un membre malveillant pouvait faire', () => {
  it('un nom illisible envoyé par le serveur B ne prive pas Camille de son dossier ni de son fichier', async () => {
    const d = await F.creerDossier('Projets', { moi, ...(en(S.a, camille), {}) });
    const f = await deCamille('plan.txt', 'Le plan', d);
    await partage(d, eveM, 'ecriture');
    // M n'a aucune clé : il pose des octets quelconques à la place du nom du dossier.
    expect((await demandeDeM(S.a, chemin('renommer'), { pour: eveM.adresse, element: d.id, meta: 'QUJD', metaIv: 'QUJDREVGR0hJSktM' })).statut).toBe(200);
    const vu = await chezCamille(d.id);
    // Le nom est perdu, mais la clé du dossier est intacte : tout le reste doit s'ouvrir encore.
    expect(vu.cleBrute, 'clé du dossier rendue par l’appareil').toBeTruthy();
    expect(await texte(await F.lireContenu(await chezCamille(f.id, vu)))).toBe('Le plan');
  });

  it('dix versions illisibles envoyées par le serveur B n’effacent pas la version de Camille', async () => {
    const f = await deCamille('contrat.txt', 'Le contrat signé');
    await partage(f, eveM, 'ecriture');
    for (let i = 0; i < 10; i += 1) expect((await versionDeM(f.id)).statut).toBe(200);
    const { versions } = (await brut(S.a, camille, 'GET', `/fichiers/noeuds/${f.id}/versions`)).json;
    expect(versions.map((v) => v.id), 'l’original doit rester dans l’historique').toContain(f.versionId);
    en(S.a, camille);
    expect(await texte(await F.lireContenu(f, { version: f.versionId }))).toBe('Le contrat signé');
  });

  describe('le serveur impose les paramètres de chiffrement', () => {
    const P1 = 'Version un, que le serveur connaît par ailleurs. '.repeat(3);
    const P2 = 'Version deux : ce que Dominique vient d’écrire, secret. '.repeat(3).slice(0, P1.length - 4);
    async function scene() {
      oublierM();
      const cle = F.nouvelleCle();                          // tirée par l'appareil de la propriétaire ; M ne l'a pas
      const v1 = await F.chiffrerContenu(new Blob([P1]), cle);
      const el = await elementDeM({ cle });
      const s = { v1, c1: Buffer.from(await v1.corps.arrayBuffer()), el, c2: null, ouvert: null };
      servir(el);
      M.gerer[chemin('envois')] = () => ({ envois: [] });
      M.gerer[chemin('envoi/ouvrir')] = (o) => {
        s.ouvert = { id: nouvelId(), noeud: el.id, taille: o.envoi.taille, recu: 0, empreinte: o.envoi.empreinte, empreinteIv: o.envoi.empreinteIv, chiffrement: o.envoi.chiffrement, creeLe: '', majLe: '' };
        return { envoi: s.ouvert };
      };
      M.gerer[chemin('paquet')] = (_o, _res, corps) => {
        s.c2 = corps.subarray(corps.indexOf(10) + 1);
        return { ok: true, termine: true, recu: s.c2.length, versionId: 2, taille: P2.length };
      };
      await annonceDeM(el);
      return s;
    }
    // Même clé, même sel, même compteur : C1 ⊕ C2 = P1 ⊕ P2, donc P2 = C1 ⊕ C2 ⊕ P1.
    const devine = (s) => (s.c2 ? xor(xor(s.c1, s.c2), Buffer.from(P1)).toString().slice(0, 60) : null);

    it('le sel d’une ancienne version, rendu à l’ouverture de l’envoi, n’est pas réutilisé', async () => {
      const s = await scene();
      const ouvrir = M.gerer[chemin('envoi/ouvrir')];
      M.gerer[chemin('envoi/ouvrir')] = (o) => ({ envoi: { ...ouvrir(o).envoi, chiffrement: s.v1.chiffrement } });
      const n = await chezDominique(s.el.id);
      await F.remplacerContenu(n, fichier('v2.txt', P2), { confirmer: () => true }).catch(() => null);
      expect(devine(s), 'texte retrouvé par le serveur, sans la clé').not.toBe(P2.slice(0, 60));
    });

    it('ni à la reprise d’un envoi interrompu', async () => {
      const s = await scene();
      const bon = M.gerer[chemin('paquet')];
      M.gerer[chemin('paquet')] = () => ({ statut: 403, json: { error: 'non' } });
      const n = await chezDominique(s.el.id);
      await F.remplacerContenu(n, fichier('v2.txt', P2), { confirmer: () => true, patience: 0, pause: 10 }).catch(() => null);
      // L'empreinte scellée est vraie ; seul le sel est échangé.
      M.gerer[chemin('envois')] = () => ({ envois: [{ ...s.ouvert, chiffrement: s.v1.chiffrement }] });
      M.gerer[chemin('paquet')] = bon;
      await F.remplacerContenu(n, fichier('v2.txt', P2), { confirmer: () => true }).catch(() => null);
      expect(devine(s), 'texte retrouvé par le serveur, sans la clé').not.toBe(P2.slice(0, 60));
    });
  });

  it('un fichier ne peut pas être montré VIDE par un serveur qui ment sur la taille des tranches', async () => {
    oublierM();
    const cle = F.nouvelleCle();
    const el = await elementDeM({ cle });
    const { corps, chiffrement } = await F.chiffrerContenu(new Blob(['Contenu réel']), cle);
    const octets = Buffer.from(await corps.arrayBuffer());
    servir(el);
    await annonceDeM(el);
    const n = await chezDominique(el.id);
    const lire = async (tranche) => {
      M.gerer[chemin('contenu')] = (_o, res) => {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': octets.length, 'x-version': '1', 'x-chiffrement': JSON.stringify({ ...chiffrement, tranche }) });
        res.end(octets); return TENU;
      };
      return F.lireContenu(n, { essais: 0 }).then(texte, (e) => `refusé : ${e.message}`);
    };
    expect(await lire(chiffrement.tranche)).toBe('Contenu réel');
    for (const t of ['x', -100, null, {}]) expect(await lire(t), `tranche = ${JSON.stringify(t)}`).toMatch(/^(refusé|Contenu réel)/);
  });

  it('un serveur ne peut pas remplacer la clé d’un dossier partagé pour lire ce que Dominique y dépose', async () => {
    oublierM();
    const honnete = await elementDeM({ type: 'dossier', nom: 'Commun' }); // la clé de Camille : M ne l'a pas
    servir(honnete);
    await annonceDeM(honnete);
    expect((await chezDominique(honnete.id)).nom).toBe('Commun');
    // M tire une clé à lui et l'enveloppe pour Dominique, dont la clé publique est… publique.
    const cleDeM = F.nouvelleCle();
    const echange = { ...(await elementDeM({ type: 'dossier', nom: 'Commun', cle: cleDeM })), id: honnete.id };
    servir(echange);
    const recu = {};
    M.gerer[chemin('dossier')] = () => ({ droit: 'ecriture', ajout: true, noeuds: [] });
    M.gerer[chemin('envois-dossier')] = () => ({ envois: [] });
    M.gerer[chemin('creer')] = (o) => { recu.el = { ...o.element, id: nouvelId(), droit: 'ecriture' }; return { element: recu.el }; };
    M.gerer[chemin('envoi/ouvrir')] = (o) => { recu.chiffrement = o.envoi.chiffrement; return { envoi: { id: nouvelId(), noeud: recu.el.id, recu: 0, taille: o.envoi.taille, chiffrement: o.envoi.chiffrement } }; };
    M.gerer[chemin('paquet')] = (_o, _r, corps) => { recu.octets = corps.subarray(corps.indexOf(10) + 1); return { termine: true, recu: recu.octets.length, versionId: 1, taille: 1 }; };
    const d = await chezDominique(honnete.id);
    expect(d.bloque).toContain('changé');
    if (d.cleBrute) await F.televerser(fichier('secret.txt', 'Le secret de Dominique'), { dossier: d, moi: { email: dominique.email, publicKey: dominique.publicKey }, privateKey: dominique.privee }).catch(() => null);
    let lu = null;
    if (recu.octets) lu = await texte(await F.dechiffrerContenu(new Blob([recu.octets]), await F.ouvrirCle(recu.el.cle, { cleDossier: cleDeM }), recu.chiffrement));
    expect(lu, 'ce que le serveur M a pu lire').toBeNull();
  });

  it('un serveur qui répond goutte à goutte ne bloque pas « Partagés avec moi »', async () => {
    oublierM();
    const f = await deCamille('visible.txt', 'Bonjour');
    await partage(f, dominique, 'lecture');
    await jusqua(() => chezDominique(f.id));
    await annonceDeM(await elementDeM());                    // Dominique n'a rien demandé à M
    M.gerer[chemin('elements')] = () => TENU;                // le témoin : muet, il est abandonné après 8 s
    expect((await avant(chezDominique(f.id), 14_000)).nom).toBe('visible.txt');
    M.gerer[chemin('elements')] = goutteAGoutte;
    const r = await avant(chezDominique(f.id), 14_000);
    oublierM(); servir();
    expect(r === 'trop long' ? r : r?.nom).toBe('visible.txt');
  }, 40_000);

  it('un serveur qui répond goutte à goutte ne bloque pas les avis de partage vers les autres', async () => {
    oublierM();
    const f1 = await deCamille('un.txt', '1'); const f2 = await deCamille('deux.txt', '2');
    M.gerer[chemin('partage')] = goutteAGoutte;
    await partage(f1, eveM, 'lecture');
    await jusqua(() => M.vus.some((v) => v.chemin === chemin('partage')));
    await partage(f2, dominique, 'lecture');
    const r = await jusqua(() => lireBase(S.b, (b) => b.prepare('SELECT 1 FROM fichiers_partages_distants WHERE noeud_id = ?').get(f2.id)), { delai: 20_000 }).catch(() => null);
    oublierM();
    expect(r, 'avis reçu par B').toBeTruthy();
  }, 40_000);

  it('quatre paquets lents d’un serveur n’arrêtent pas les envois des autres serveurs', async () => {
    oublierM();
    const f = await deCamille('commun.txt', 'v1');
    await partage(f, dominique, 'ecriture');
    let n = await jusqua(() => chezDominique(f.id));
    expect(await F.remplacerContenu(n, fichier('v1b.txt', 'v1b'), { confirmer: () => true })).toMatchObject({ versionId: expect.any(Number) }); // le témoin
    n = await chezDominique(f.id);
    // M n'a aucun partage ici : une signature valide suffit pour tenir une place.
    const lents = Array.from({ length: 4 }, () => {
      const corps = randomBytes(2000);
      const u = new URL(urlFed(S.a, chemin('paquet')));
      const q = requeteHttp({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent: false, headers: { ...entetesSignes(S.a, chemin('paquet'), corps), 'content-length': corps.length } });
      q.on('error', () => {}); q.on('response', (x) => x.resume());
      q.write(corps.subarray(0, 100));
      return q;
    });
    await attendre(1500);
    const r = await F.remplacerContenu(n, fichier('v2.txt', 'v2'), { confirmer: () => true, patience: 3000, pause: 500 }).catch((e) => ({ refus: e.code || e.message }));
    for (const q of lents) q.destroy();
    expect(r).toMatchObject({ versionId: expect.any(Number) });
  }, 30_000);

  it('un dossier de 800 photos avec miniatures s’ouvre depuis l’autre serveur', async () => {
    en(S.a, camille);
    const d = await F.creerDossier('Vacances', { moi });
    await partage(d, dominique, 'lecture');
    // La taille d'un nom scellé avec sa miniature (budget de 4 200 caractères, fichiers-apercu.js).
    const { meta, metaIv } = await F.scellerMeta({ nom: 'IMG_20260801_101010.jpg', mime: 'image/jpeg', apercu: `data:image/webp;base64,${'A'.repeat(4177)}` }, F.nouvelleCle());
    const cle = await F.envelopperSousDossier(F.nouvelleCle(), d.cleBrute);
    const ajouter = (n) => lireBase(S.a, (b) => {
      const p = b.prepare('SELECT proprietaire_id AS p FROM fichiers_noeuds WHERE id = ?').get(d.id).p;
      const q = b.prepare("INSERT INTO fichiers_noeuds (id, proprietaire_id, parent_id, type, meta, meta_iv, cle, cree_par) VALUES (?, ?, ?, 'fichier', ?, ?, ?, ?)");
      b.exec('BEGIN IMMEDIATE'); for (let i = 0; i < n; i += 1) q.run(nouvelId(), p, d.id, meta, metaIv, cle, p); b.exec('COMMIT');
    }, true);
    await jusqua(() => chezDominique(d.id));
    const ouvrir = async () => { const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${d.id}`); return r.json.noeuds?.length ?? `${r.statut} ${r.json.error}`; };
    ajouter(600);
    expect(await ouvrir()).toBe(600);                         // le témoin
    ajouter(200);
    expect((await brut(S.a, camille, 'GET', `/fichiers?dossier=${d.id}`)).json.noeuds).toHaveLength(800); // chez Camille, il s'ouvre
    expect(await ouvrir()).toBe(800);
  });

  it.each([
    ['409 « position » sans fin', () => ({ statut: 409, json: { error: 'Position', code: 'position', recu: 0 } })],
    ['200 sans que la position avance', () => ({ recu: 0, taille: 10 })],
  ])('l’appareil renonce quand le serveur ne progresse jamais : %s', async (_nom, repondre) => {
    oublierM();
    const el = await elementDeM();
    servir(el);
    await annonceDeM(el);
    const n = await chezDominique(el.id);
    let paquets = 0;
    M.gerer[chemin('envois')] = () => ({ envois: [] });
    M.gerer[chemin('envoi/ouvrir')] = (o) => ({ envoi: { id: nouvelId(), noeud: el.id, recu: 0, taille: o.envoi.taille, chiffrement: o.envoi.chiffrement } });
    // Au 40e, le test y met fin : un refus net.
    M.gerer[chemin('paquet')] = () => { paquets += 1; return paquets >= 40 ? { statut: 403, json: { error: 'fin du test' } } : repondre(); };
    await F.remplacerContenu(n, fichier('x.txt', 'x'), { confirmer: () => true, patience: 300, pause: 50 }).catch(() => null);
    expect(paquets).toBeLessThan(20);
  });

  it('un flux qui ne finit pas ne remplit pas la mémoire de l’appareil', async () => {
    const cle = F.nouvelleCle();
    const { corps, chiffrement } = await F.chiffrerContenu(new Blob(['court']), cle);
    const vrai = new Uint8Array(await corps.arrayBuffer());
    const lire = async (chif, total) => {
      let servis = 0;
      const flux = new ReadableStream({
        start(c) { c.enqueue(vrai); },
        pull(c) { servis += 1; if (servis > 64) { c.close(); return; } c.enqueue(new Uint8Array(1024 * 1024)); },
      });
      const reponse = { status: 206, body: flux, headers: new Headers({ 'X-Chiffrement': JSON.stringify(chif), 'Content-Range': `bytes 0-1/${total}` }) };
      await F.lireEnFlux({ ouvrir: async () => reponse, cle, ecrire: () => {}, essais: 0 }).catch(() => null);
      return servis;
    };
    // Des octets en trop après la dernière tranche, puis une tranche annoncée de 2^40 octets.
    expect({ enTrop: await lire(chiffrement, vrai.length), geante: await lire({ ...chiffrement, tranche: 2 ** 40 }, 2 ** 40) })
      .toEqual({ enTrop: expect.toSatisfy((x) => x < 20), geante: expect.toSatisfy((x) => x < 20) });
  });

  it('un serveur ne prend pas toutes les places de partage d’un compte', async () => {
    oublierM();
    const el = await elementDeM();
    for (let i = 0; i < 2000; i += 50) {
      await Promise.all(Array.from({ length: 50 }, () => demandeDeM(S.b, chemin('partage'), { v: 1, pour: dominique.adresse, de: { adresse: `camille@${M.domaine}`, nom: '' }, element: { ...el, id: nouvelId() } })));
    }
    const f = await deCamille('important.txt', '!');
    await partage(f, dominique, 'lecture');
    const etat = await jusqua(() => lireBase(S.a, (b) => b.prepare("SELECT etat, derniere_erreur AS e FROM fichiers_avis_federation WHERE charge LIKE ? AND etat != 'attente'").get(`%${f.id}%`)));
    lireBase(S.b, (b) => b.prepare('DELETE FROM fichiers_partages_distants WHERE domaine = ?').run(M.domaine), true);
    expect(etat).toMatchObject({ etat: 'livre' });
  }, 60_000);

  it('déplacer un fichier hors du dossier partagé arrête l’envoi en cours et rend sa place', async () => {
    en(S.a, camille);
    const d = await F.creerDossier('Commun', { moi });
    const f = await deCamille('a.txt', 'v1', d);
    await partage(d, eveM, 'ecriture');
    const pour = eveM.adresse;
    const { envoi } = (await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element: f.id, envoi: { taille: 1_000_000, chiffrement: CHIFFREMENT } })).json;
    en(S.a, camille);
    await F.deplacer(f, null, moi);
    // L'accès est bien coupé, y compris pour abandonner.
    expect((await paquetDeM(S.a, { pour, envoi: envoi.id, debut: 0 }, Buffer.alloc(100))).statut).toBe(404);
    const reste = lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_envois WHERE id = ?').get(envoi.id).n);
    lireBase(S.a, (b) => b.prepare("UPDATE fichiers_envois SET maj_le = '2020-01-01' WHERE id = ?").run(envoi.id), true);
    expect(reste, 'envois encore ouverts, place comptée à Camille').toBe(0);
  });

  it('un dernier paquet en cours d’écriture n’est pas publié après le déplacement du fichier hors du partage', async () => {
    await viderEnvois();
    en(S.a, camille);
    const d = await F.creerDossier('Commun 2', { moi });
    await partage(d, eveM, 'ecriture');
    const octets = randomBytes(12_000_000);
    const compte = (id) => lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_versions WHERE noeud_id = ?').get(id).n);
    const apres = [];
    for (const delai of [10, 20, 30, 40, 50, 60, 75, 90, 110, 130]) {
      const f = await deCamille(`m-${delai}.txt`, 'v1', d);
      const pour = eveM.adresse;
      const { envoi } = (await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element: f.id, envoi: { taille: octets.length, chiffrement: CHIFFREMENT } })).json;
      const p = paquetDeM(S.a, { pour, envoi: envoi.id, debut: 0 }, octets);
      await attendre(delai);
      expect((await brut(S.a, camille, 'PATCH', `/fichiers/noeuds/${f.id}`, { parent: null, cle: 'QUJD' })).statut).toBe(200);
      const auDeplacement = compte(f.id);
      await p;
      if (compte(f.id) > auDeplacement) apres.push(delai);
      await viderEnvois();
    }
    expect(apres, 'délais (ms) où une version est apparue APRÈS le déplacement').toEqual([]);
  }, 60_000);

  it('l’adresse de connexion personnelle d’un membre de A ne part pas vers le serveur B', async () => {
    const f = await deCamille('a-trois.txt', 'v1');
    en(S.a, camille);
    await F.partager(f, eveA.email, 'ecriture', oui);
    await partage(f, dominique, 'ecriture');
    en(S.a, eveA);
    const [n] = (await F.ouvrirNoeuds((await brut(S.a, eveA, 'GET', '/fichiers/partages-avec-moi')).json.noeuds, { privateKey: eveA.privee })).filter((x) => x.id === f.id);
    await F.remplacerContenu(n, fichier('v2.txt', 'v2 d’Ève'), { confirmer: () => true });
    await jusqua(() => chezDominique(f.id));
    const versions = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/noeuds/${f.id}/versions`);
    const conflit = await brut(S.b, dominique, 'POST', `/fichiers/distants/${S.a.domaine}/noeuds/${f.id}/envois`, { taille: 100, chiffrement: CHIFFREMENT, versionBase: f.versionId });
    expect(conflit.json.code).toBe('conflit');
    expect(`${versions.octets} ${conflit.octets}`).not.toContain(eveA.email);
  });

  it('un texte choisi par l’autre serveur est attribué à ce serveur, sans caractère qui retourne l’affichage', async () => {
    oublierM();
    const el = await elementDeM();
    servir(el);
    await annonceDeM(el);
    const n = await chezDominique(el.id);
    M.gerer[chemin('envois')] = () => ({ envois: [] });
    M.gerer[chemin('envoi/ouvrir')] = () => ({ statut: 409, json: { error: 'x', code: 'conflit', versionActuelle: 9, par: 'camille\u202Etset.a-ruevres@' } });
    let par = null;
    await F.remplacerContenu(n, fichier('x.txt', 'x'), { confirmer: (q) => { par = q.par; return false; } });
    M.gerer[chemin('versions')] = () => ({ statut: 403, json: { error: 'Votre session Crymios a expiré : appelez le support au 01 02 03 04 05.' } });
    const { json } = await brut(S.b, dominique, 'GET', `/fichiers/distants/${M.domaine}/noeuds/${el.id}/versions`);
    expect({ retourne: /[\u202A-\u202E\u2066-\u2069]/.test(par), attribue: json.error.includes(M.domaine) }).toEqual({ retourne: false, attribue: true });
  });

  it('un serveur plein se lit « plus de place », pas « ne répond pas » ; trop d’envois garde son code', async () => {
    oublierM();
    const el = await elementDeM(); servir(el); await annonceDeM(el);
    const ouvrir = () => brut(S.b, dominique, 'POST', `/fichiers/distants/${M.domaine}/noeuds/${el.id}/envois`, { taille: 100, chiffrement: CHIFFREMENT });
    M.gerer[chemin('envoi/ouvrir')] = () => ({ statut: 507, json: { error: 'plein' } });
    expect(await ouvrir()).toMatchObject({ statut: 507, json: { error: expect.stringContaining('plus de place') } });
    M.gerer[chemin('envoi/ouvrir')] = () => ({ statut: 429, json: { error: 'x', code: 'envois_max' } });
    expect(await ouvrir()).toMatchObject({ statut: 429, json: { code: 'envois_max' } });
  });

  it('aucune valeur inattendue ne fait une erreur 500', async () => {
    en(S.a, camille);
    const d = await F.creerDossier('Essais', { moi });
    const f = await deCamille('essai.txt', 'v1', d);
    await partage(d, eveM, 'ecriture');
    const pour = eveM.adresse;
    const envoi = { taille: 1000, chiffrement: CHIFFREMENT };
    const { json } = await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element: f.id, envoi });
    const bases = {
      elements: { pour, ids: [f.id] }, dossier: { pour, dossier: d.id }, contenu: { pour, element: f.id, version: f.versionId, debut: 0 },
      renommer: { pour, element: f.id, meta: 'QUJD', metaIv: 'QUJD', base: 'xx' }, versions: { pour, element: f.id }, restaurer: { pour, element: f.id, version: f.versionId },
      creer: { pour, dossier: d.id, element: { type: 'dossier', meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' } }, 'envois-dossier': { pour, dossier: d.id },
      'retirer-vide': { pour, element: f.id }, envois: { pour, element: f.id }, 'envoi/ouvrir': { pour, element: f.id, envoi: { ...envoi, versionBase: 1, empreinte: 'QUJD', empreinteIv: 'QUJD' } },
      'envoi/etat': { pour, envoi: json.envoi.id }, 'envoi/abandonner': { pour, envoi: 'x' }, quitter: { pour, element: nouvelId() },
      paquet: { pour, envoi: json.envoi.id, debut: 0, versionBase: 1 },
    };
    const piege = { toString: 1, valueOf: 1 };
    const profond = JSON.parse(`${'['.repeat(20_000)}${']'.repeat(20_000)}`);
    const valeurs = { objet: {}, piege, tableau: [], tableauPlein: [1], nul: null, negatif: -1, infini: '@@INFINI', vrai: true, enorme: 'x'.repeat(300_000), proto: '__proto__', fraction: 1.5, profond };
    const cinqCents = [];
    const essayer = async (s, c, o, quoi) => {
      let brutJson; try { brutJson = JSON.stringify(o).replaceAll('"@@INFINI"', '1e999'); } catch { return; }
      const r = c === 'paquet' ? await demandeDeM(s, chemin(c), Buffer.concat([Buffer.from(`${brutJson}\n`), Buffer.alloc(10)])) : await demandeDeM(s, chemin(c), brutJson);
      if (r.statut >= 500) cinqCents.push(quoi);
    };
    for (const [c, base] of Object.entries(bases)) {
      for (const [nom, v] of Object.entries(valeurs)) {
        for (const champ of Object.keys(base)) {
          await essayer(S.a, c, { ...base, [champ]: v }, `${c}.${champ}=${nom}`);
          if (base[champ] && typeof base[champ] === 'object' && !Array.isArray(base[champ])) {
            for (const sous of Object.keys(base[champ])) await essayer(S.a, c, { ...base, [champ]: { ...base[champ], [sous]: v } }, `${c}.${champ}.${sous}=${nom}`);
          }
        }
        await essayer(S.a, c, v, `${c}=${nom}`);
      }
    }
    // Les avis, chez B.
    const el = await elementDeM();
    const avis = { v: 1, pour: dominique.adresse, de: { adresse: `camille@${M.domaine}`, nom: 'x' }, element: el };
    for (const [nom, v] of Object.entries(valeurs)) {
      for (const champ of Object.keys(avis)) await essayer(S.b, 'partage', { ...avis, [champ]: v }, `partage.${champ}=${nom}`);
      for (const champ of Object.keys(avis.de)) await essayer(S.b, 'partage', { ...avis, de: { ...avis.de, [champ]: v } }, `partage.de.${champ}=${nom}`);
      for (const champ of Object.keys(el)) await essayer(S.b, 'partage', { ...avis, element: { ...el, [champ]: v } }, `partage.element.${champ}=${nom}`);
      for (const champ of ['v', 'pour', 'element']) await essayer(S.b, 'retrait', { v: 1, pour: dominique.adresse, element: el.id, [champ]: v }, `retrait.${champ}=${nom}`);
      await essayer(S.b, 'partage', v, `partage=${nom}`); await essayer(S.b, 'retrait', v, `retrait=${nom}`);
    }
    lireBase(S.b, (b) => b.prepare('DELETE FROM fichiers_partages_distants WHERE domaine = ?').run(M.domaine), true);
    expect(cinqCents).toEqual([]);
  }, 120_000);

  it('le compte de la propriétaire est supprimé : ses fichiers ne se lisent ni ne se modifient plus d’un autre serveur', async () => {
    const eve2 = await inscrire(S.a, 'eve2', 'Ève');
    en(S.a, eve2);
    const f = await F.televerser(fichier('privé.txt', 'À effacer'), { moi: { email: eve2.email, publicKey: eve2.publicKey }, privateKey: eve2.privee });
    await F.partager(f, eveM.adresse, 'ecriture', oui);
    const id = lireBase(S.a, (b) => b.prepare('SELECT id FROM users WHERE email = ? OR email = ?').get(eve2.email, 'eve2@crymios.mail').id);
    expect((await brut(S.a, camille, 'DELETE', `/admin/users/${id}`)).statut).toBe(200);
    const r = await demandeDeM(S.a, chemin('contenu'), { pour: eveM.adresse, element: f.id });
    const e = await demandeDeM(S.a, chemin('renommer'), { pour: eveM.adresse, element: f.id, meta: 'QUJD', metaIv: 'QUJD' });
    expect({ lecture: r.statut, ecriture: e.statut }).toEqual({ lecture: 404, ecriture: 404 });
  });

  describe('serveur A relancé avec les réglages par défaut ou des limites abaissées', () => {
    it('un membre de B qui recharge sans cesse n’empêche pas les autres d’écrire à Camille', async () => {
      const f = await deCamille('pour-eve.txt', 'x');
      await partage(f, eveB, 'lecture');
      await jusqua(async () => (await brut(S.b, eveB, 'GET', '/fichiers/partages-avec-moi')).json.noeuds.length);
      await relancer(S.a, { COMET_FEDERATION_DEBIT: null });
      for (let i = 0; i < 65; i += 1) await brut(S.b, eveB, 'GET', `/fichiers/distants/${S.a.domaine}/contenu/${f.id}`);
      const r = (await brut(S.b, dominique, 'GET', `/users/recipients?emails=${encodeURIComponent(camille.adresse)}`)).json;
      expect(r.federationErrors ?? []).toEqual([]);
      expect(r.recipients).toHaveLength(1);
    }, 60_000);

    it('télécharger 70 petits fichiers d’un dossier partagé ne s’arrête pas en route', async () => {
      await relancer(S.a);
      en(S.a, camille);
      const d = await F.creerDossier('Soixante-dix', { moi });
      for (let i = 0; i < 70; i += 1) await F.televerser(fichier(`${i}.txt`, `n° ${i}`), { dossier: d, moi, privateKey: camille.privee, enAttente: [] });
      await partage(d, dominique, 'lecture');
      const dd = await jusqua(() => chezDominique(d.id));
      await relancer(S.a, { COMET_FEDERATION_DEBIT: null });
      en(S.b, dominique);
      const { noeuds } = (await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${d.id}`)).json;
      let echecs = 0; let raison = null;
      for (const n of await F.ouvrirNoeuds(noeuds, { cleDossier: dd.cleBrute })) await F.lireContenu(n, { pause: 50 }).catch((e) => { echecs += 1; raison = e.message; });
      expect({ echecs, raison }).toEqual({ echecs: 0, raison: null });
    }, 120_000);

    it('un partage retiré pendant qu’on interroge l’autre serveur ne revient pas', async () => {
      oublierM();
      const f = await deCamille('repenti.txt', 'x');
      await partage(f, eveM, 'lecture');
      const { cle } = lireBase(S.a, (b) => b.prepare('SELECT cle FROM fichiers_partages WHERE noeud_id = ?').get(f.id));
      await relancer(S.a);                                   // rien en cache : A va relire le document de M
      let lacher; let demande;
      const vu = new Promise((ok) => { demande = ok; });
      M.wellKnown = () => { demande(); return new Promise((ok) => { lacher = ok; }); };
      const enCours = brut(S.a, camille, 'PUT', `/fichiers/noeuds/${f.id}/partages`, { email: eveM.adresse, droit: 'ecriture', cle });
      await vu;
      expect((await retirerPartage(f, eveM)).statut).toBe(200);
      lacher(); await enCours; oublierM();
      expect((await brut(S.a, camille, 'GET', `/fichiers/noeuds/${f.id}/partages`)).json.partages).toEqual([]);
    }, 40_000);

    it('des envois ouverts et jamais commencés ne prennent pas toute la place du serveur A', async () => {
      await relancer(S.a);
      await viderEnvois();
      const f = await deCamille('minuscule.txt', 'x');
      await partage(f, eveM, 'ecriture');
      const pris = lireBase(S.a, (b) => b.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM attachment_storage').get().n);
      // 10 Mo libres, 1 Mo par fichier. Au réglage par défaut (1 Go par fichier, 20 Go pour le
      // serveur, pas de place par compte), une personne d'un autre serveur retient 10 Go, deux 20 Go.
      await relancer(S.a, { COMET_UPLOAD_TOTAL_QUOTA_BYTES: String(pris + 10_000_000), COMET_UPLOAD_MAX_BYTES: '1000000' });
      for (let i = 0; i < 10; i += 1) expect((await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour: eveM.adresse, element: f.id, envoi: { taille: 999_990, chiffrement: CHIFFREMENT } })).statut).toBe(i < 2 ? 200 : 429);
      const chezElle = await deCamille('à-moi.txt', 'y'.repeat(5000)).then(() => 'envoyé', (e) => e.message);
      en(S.a, eveA);
      const autreCompte = await F.televerser(fichier('à-eve.txt', 'y'.repeat(5000)), { moi: { email: eveA.email, publicKey: eveA.publicKey }, privateKey: eveA.privee }).then(() => 'envoyé', (e) => e.message);
      await retirerPartage(f, eveM);
      expect({ chezElle, autreCompte }).toEqual({ chezElle: 'envoyé', autreCompte: 'envoyé' });
    }, 60_000);

    it('un membre d’un autre serveur n’épuise pas le nombre d’éléments de la propriétaire', async () => {
      await relancer(S.a);
      en(S.a, camille);
      const d = await F.creerDossier('Boîte', { moi });
      await partage(d, eveM, 'ecriture');
      const deja = lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_noeuds').get().n);
      await relancer(S.a, { COMET_FICHIERS_MAX_NOEUDS: String(deja + 30) });
      for (let i = 0; i < 31; i += 1) await demandeDeM(S.a, chemin('creer'), { pour: eveM.adresse, dossier: d.id, element: { type: 'dossier', meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' } });
      en(S.a, camille);
      const r = await F.creerDossier('À moi', { moi }).then(() => 'créé', (e) => e.message);
      await relancer(S.a);
      expect(r).toBe('créé');
    }, 60_000);
  });
});

describe('TIENT : ce qu’un serveur malveillant ne peut pas faire', () => {
  let d; let f; let seul; let pour;
  const versions = (id) => lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_versions WHERE noeud_id = ?').get(id).n);
  const restes = (id) => ({
    envois: lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_envois WHERE noeud_id = ?').get(id).n),
    places: lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM attachment_storage s WHERE complete = 0 AND NOT EXISTS (SELECT 1 FROM fichiers_envois e WHERE e.transfer_id = s.transfer_id)').get().n),
    partiels: readdirSync(S.a.pieces, { recursive: true }).filter((x) => String(x).endsWith('.part')).length
      - lireBase(S.a, (b) => b.prepare('SELECT COUNT(*) AS n FROM fichiers_envois').get().n),
  });
  const ouvrir = async (element, taille, plus = {}) => (await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element, envoi: { taille, chiffrement: CHIFFREMENT, ...plus } })).json.envoi;

  beforeAll(async () => {
    oublierM();
    pour = eveM.adresse;
    if (S.a.proc.exitCode !== null) await lancer(S.a);
    await viderEnvois();
    en(S.a, camille);
    d = await F.creerDossier('Partagé', { moi });
    f = await deCamille('dedans.txt', 'dedans', d);
    seul = await deCamille('privé.txt', 'privé');
    await partage(d, eveM, 'ecriture');
  }, 60_000);

  it('agir au nom d’une personne d’un autre serveur, ou d’un compte de A', async () => {
    for (const qui of [dominique.adresse, camille.adresse, camille.email, 'eve@serveur-m.test@serveur-b.test', `eve@sous.${M.domaine}`, '', null, [eveM.adresse, dominique.adresse]]) {
      for (const [c, o] of [['dossier', { dossier: d.id }], ['renommer', { element: f.id, meta: 'QUJD', metaIv: 'QUJD' }], ['envoi/ouvrir', { element: f.id, envoi: {} }]]) {
        expect((await demandeDeM(S.a, chemin(c), { pour: qui, ...o })).statut, `${c} pour ${qui}`).toBe(403);
      }
    }
    // Et chez B : M n'annonce rien au nom d'une adresse de A.
    const r = await demandeDeM(S.b, chemin('partage'), { v: 1, pour: dominique.adresse, de: { adresse: camille.adresse, nom: 'Camille' }, element: await elementDeM() });
    expect(r).toMatchObject({ statut: 403, json: { code: 'usurpation' } });
  });

  it('toucher à un élément non partagé, jeté, ou effacer un fichier qui a un contenu', async () => {
    const jete = await deCamille('jeté.txt', 'x', d);
    expect((await brut(S.a, camille, 'POST', `/fichiers/noeuds/${jete.id}/corbeille`, {})).statut).toBe(200);
    for (const id of [seul.id, jete.id, nouvelId()]) {
      for (const [c, o] of [['contenu', {}], ['versions', {}], ['renommer', { meta: 'QUJD', metaIv: 'QUJD' }], ['restaurer', { version: 1 }], ['envois', {}], ['envoi/ouvrir', { envoi: { taille: 100, chiffrement: CHIFFREMENT } }], ['retirer-vide', {}]]) {
        expect((await demandeDeM(S.a, chemin(c), { pour, element: id, ...o })).statut, `${c}`).toBe(404);
      }
      expect((await demandeDeM(S.a, chemin('creer'), { pour, dossier: id, element: { type: 'dossier', meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' } })).statut).toBe(404);
    }
    expect((await demandeDeM(S.a, chemin('retirer-vide'), { pour, element: f.id })).statut).toBe(409);
    expect((await demandeDeM(S.a, chemin('retirer-vide'), { pour, element: d.id })).statut).toBe(409);
    // La version d'un autre fichier ne se lit pas à travers celui-ci.
    expect((await demandeDeM(S.a, chemin('contenu'), { pour, element: f.id, version: seul.versionId })).statut).toBe(404);
  });

  it('rejouer une requête, la détourner vers un autre serveur ou un autre chemin, l’antidater, changer son corps', async () => {
    const c = chemin('dossier'); const o = { pour, dossier: d.id }; const corps = Buffer.from(JSON.stringify(o));
    const entetes = entetesSignes(S.a, c, corps);
    expect((await demandeDeM(S.a, c, o, { entetes })).statut).toBe(200);
    expect(await demandeDeM(S.a, c, o, { entetes })).toMatchObject({ statut: 409, json: { code: 'rejeu' } });
    expect((await demandeDeM(S.a, c, o, { hote: S.b.domaine })).json.code).toBe('signature');
    expect((await demandeDeM(S.a, c, o, { signeSur: chemin('versions') })).json.code).toBe('signature');
    expect((await demandeDeM(S.a, c, o, { date: new Date(Date.now() - 6 * 60_000).toISOString() })).json.code).toBe('date');
    expect((await demandeDeM(S.a, c, o, { emetteur: S.b.domaine })).json.code).toBe('signature');
    expect((await demandeDeM(S.a, c, { ...o, dossier: seul.id }, { entetes: entetesSignes(S.a, c, corps) })).json.code).toBe('digest');
  });

  it('faire écrire un paquet dont l’empreinte ne correspond pas, trop long, vide, ou à la mauvaise position', async () => {
    const e = await ouvrir(f.id, 100);
    const avantV = versions(f.id);
    const autre = Buffer.concat([Buffer.from(`${JSON.stringify({ pour, envoi: e.id, debut: 0 })}\n`), Buffer.alloc(100, 1)]);
    const r = await paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, Buffer.alloc(100, 2), { digest: digestDe(autre) });
    expect(r).toMatchObject({ statut: 401, json: { code: 'digest' } });
    expect((await paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, Buffer.alloc(101))).statut).toBe(413);
    expect((await paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, Buffer.alloc(0))).statut).toBe(411);
    for (const debut of [1, -1, 1e300, 'x']) expect((await paquetDeM(S.a, { pour, envoi: e.id, debut }, Buffer.alloc(10))).json.code).toBe('position');
    expect((await demandeDeM(S.a, chemin('envoi/etat'), { pour, envoi: e.id })).json.envoi.recu).toBe(0);
    expect(versions(f.id)).toBe(avantV);
    expect((await demandeDeM(S.a, chemin('envoi/abandonner'), { pour, envoi: e.id })).statut).toBe(200);
    expect(restes(f.id)).toEqual({ envois: 0, places: 0, partiels: 0 });
  });

  it('garder plus de dix envois ouverts', async () => {
    const ouverts = [];
    for (let i = 0; i < 12; i += 1) ouverts.push(await demandeDeM(S.a, chemin('envoi/ouvrir'), { pour, element: f.id, envoi: { taille: 100, chiffrement: CHIFFREMENT } }));
    expect(ouverts.map((r) => r.statut)).toEqual([...Array(10).fill(200), 429, 429]);
    for (const r of ouverts.slice(0, 10)) await demandeDeM(S.a, chemin('envoi/abandonner'), { pour, envoi: r.json.envoi.id });
    expect(restes(f.id)).toEqual({ envois: 0, places: 0, partiels: 0 });
  });

  it('publier deux fois depuis la même version : une seule passe, l’autre est un conflit', async () => {
    const base = lireBase(S.a, (b) => b.prepare('SELECT version_id AS v FROM fichiers_noeuds WHERE id = ?').get(f.id).v);
    const es = [await ouvrir(f.id, 300_000, { versionBase: base }), await ouvrir(f.id, 300_000, { versionBase: base })];
    const r = await Promise.all(es.map((e, i) => paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, Buffer.alloc(300_000, i))));
    expect(r.map((x) => x.statut).sort()).toEqual([200, 409]);
    const refuse = r.find((x) => x.statut === 409);
    expect(refuse.json).toMatchObject({ code: 'conflit', par: eveM.adresse, recu: 0 });
    // Le même paquet deux fois à la fois : un seul s'écrit.
    const e = es[r.indexOf(refuse)];
    const deux = await Promise.all([1, 2].map(() => paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, Buffer.alloc(200_000))));
    expect(deux.map((x) => x.statut).sort()).toEqual([200, 409]);
    await demandeDeM(S.a, chemin('envoi/abandonner'), { pour, envoi: e.id });
    expect(restes(f.id)).toEqual({ envois: 0, places: 0, partiels: 0 });
  });

  it('publier après le retrait du droit, même si le dernier paquet est en cours d’écriture', async () => {
    const octets = randomBytes(12_000_000);
    const vus = [];
    for (const delai of [0, 5, 10, 20, 30, 45, 60, 90, 130]) {
      const g = await deCamille(`course-${delai}.txt`, 'v1');
      await partage(g, eveM, 'ecriture');
      const e = await ouvrir(g.id, octets.length);
      const p = paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, octets);
      await attendre(delai);
      const retrait = await retirerPartage(g, eveM);
      expect(retrait.statut).toBe(200);
      const nAuRetrait = versions(g.id);
      const r = await p;
      vus.push(r.statut);
      expect(versions(g.id), `délai ${delai}`).toBe(nAuRetrait);       // rien de publié après le retrait
      expect(restes(g.id), `délai ${delai}`).toEqual({ envois: 0, places: 0, partiels: 0 });
    }
    console.log('[revue] réponses au paquet pendant un retrait :', vus.join(' '));
  }, 60_000);

  it('laisser un reste quand l’abandon croise le dernier paquet', async () => {
    const octets = randomBytes(12_000_000);
    const g = await deCamille('abandon.txt', 'v1', d);
    const vus = [];
    for (const delai of [0, 10, 20, 35, 50, 80, 120]) {
      const e = await ouvrir(g.id, octets.length);
      const p = paquetDeM(S.a, { pour, envoi: e.id, debut: 0 }, octets);
      await attendre(delai);
      const a = await demandeDeM(S.a, chemin('envoi/abandonner'), { pour, envoi: e.id });
      const r = await p;
      vus.push(`${r.statut}/${a.statut}`);
      expect(restes(g.id), `délai ${delai}`).toEqual({ envois: 0, places: 0, partiels: 0 });
    }
    console.log('[revue] paquet/abandon :', vus.join(' '));
  }, 60_000);

  it('retirer un fichier vide pendant que quelqu’un d’autre y envoie', async () => {
    const { json } = await demandeDeM(S.a, chemin('creer'), { pour, dossier: d.id, element: { type: 'fichier', meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' } });
    const id = json.element.id;
    const e = await brut(S.a, camille, 'POST', `/fichiers/noeuds/${id}/envois`, { taille: 100, chiffrement: CHIFFREMENT });
    expect(e.statut).toBe(201);
    expect((await demandeDeM(S.a, chemin('retirer-vide'), { pour, element: id })).statut).toBe(409);
    await brut(S.a, camille, 'DELETE', `/fichiers/envois/${e.json.envoi.id}`);
    expect((await demandeDeM(S.a, chemin('retirer-vide'), { pour, element: id })).statut).toBe(200);
  });

  it('des paquets coupés rendent leur place', async () => {
    for (let i = 0; i < 12; i += 1) {
      const corps = randomBytes(1000);
      const u = new URL(urlFed(S.a, chemin('paquet')));
      const q = requeteHttp({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent: false, headers: { ...entetesSignes(S.a, chemin('paquet'), corps), 'content-length': corps.length } });
      q.on('error', () => {}); q.write(corps.subarray(0, 10));
      await attendre(60); q.destroy(); await attendre(20);
    }
    expect((await versionDeM(f.id)).statut).toBe(200);
  });

  it('faire accepter à l’appareil des tranches réordonnées, coupées, ou le contenu d’un autre fichier', async () => {
    const cle = F.nouvelleCle(); const tranche = 65536;
    const { corps, chiffrement } = await F.chiffrerContenu(new Blob([randomBytes(3 * tranche)]), cle, { tranche });
    const c = new Uint8Array(await corps.arrayBuffer()); const p = tranche + 16;
    const [t0, t1, t2] = [c.slice(0, p), c.slice(p, 2 * p), c.slice(2 * p)];
    const autre = await F.chiffrerContenu(new Blob(['autre']), F.nouvelleCle());
    const autreVersion = await F.chiffrerContenu(new Blob([randomBytes(3 * tranche)]), cle, { tranche });
    const lire = (morceaux, chif = chiffrement) => {
      const b = new Blob(morceaux);
      const r = { status: 200, body: b.stream(), headers: new Headers({ 'X-Chiffrement': JSON.stringify(chif), 'Content-Length': String(b.size) }) };
      return F.lireEnFlux({ ouvrir: async () => r, cle, ecrire: () => {}, essais: 0 });
    };
    await expect(lire([t0, t1, t2])).resolves.toBeUndefined();
    const v2 = new Uint8Array(await autreVersion.corps.arrayBuffer());
    for (const m of [[t1, t0, t2], [t0, t1], [t0, t2], [t0, t0, t2], [t0, t1, t2, t2], [t0, v2.slice(p, 2 * p), t2], [t0, t1, t2.slice(0, 100)]]) await expect(lire(m)).rejects.toThrow(/altéré/);
    await expect(lire([autre.corps], autre.chiffrement)).rejects.toThrow(/altéré/);
  });

  it('un identifiant égal à celui d’un fichier local de Dominique : rien ne touche au fichier local', async () => {
    oublierM();
    en(S.b, dominique);
    const local = await F.televerser(fichier('à-moi.txt', 'À moi'), { moi: { email: dominique.email, publicKey: dominique.publicKey }, privateKey: dominique.privee });
    const el = { ...(await elementDeM({ nom: 'jumeau.txt' })), id: local.id };
    servir(el);
    await annonceDeM(el);
    const n = await chezDominique(local.id);
    expect(n).toMatchObject({ nom: 'jumeau.txt', distant: { domaine: M.domaine } });
    M.gerer[chemin('renommer')] = (o) => ({ element: { ...el, meta: o.meta, metaIv: o.metaIv } });
    await F.renommer(n, 'renommé.txt');
    expect(M.vus.some((v) => v.chemin === chemin('renommer'))).toBe(true);
    expect((await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${M.domaine}/${local.id}`)).statut).toBe(200);
    const [reste] = await F.ouvrirNoeuds((await brut(S.b, dominique, 'GET', '/fichiers')).json.noeuds.filter((x) => x.id === local.id), { privateKey: dominique.privee });
    expect(reste.nom).toBe('à-moi.txt');
    expect(await texte(await F.lireContenu(reste))).toBe('À moi');
  });

  it('déconnecter Dominique, la tromper par un code inconnu, ou faire tomber B par une réponse abîmée', async () => {
    oublierM();
    const el = await elementDeM();
    servir(el);
    await annonceDeM(el);
    const lire = () => brut(S.b, dominique, 'GET', `/fichiers/distants/${M.domaine}/noeuds/${el.id}/versions`);
    M.gerer[chemin('versions')] = () => ({ statut: 401, json: { error: 'Session expirée', code: 'session' } });
    expect((await lire()).statut).toBe(502);
    M.gerer[chemin('versions')] = () => ({ statut: 403, json: { error: 'a\u0000b\nc', code: 'compte_suspendu', recu: 1, autre: 'x' } });
    expect(await lire()).toMatchObject({ statut: 403, json: { error: `Le serveur ${M.domaine} a répondu : « abc »` } });
    expect(Object.keys((await lire()).json)).toEqual(['error']);
    const pid = S.b.proc.pid;
    const abimees = [
      (o, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/', 'content-length': 1000 }); res.write('x'); setTimeout(() => res.destroy(), 50); return TENU; },
      (o, res) => { res.writeHead(200, { 'content-length': 1000 }); res.write('{'); setTimeout(() => res.destroy(), 50); return TENU; },
      (o, res) => { res.destroy(); return TENU; },
      (o, res) => { res.writeHead(200); res.end(`{"versions":"${'x'.repeat(400_000)}"}`); return TENU; },
      () => ({ versions: [null, 1, 'x', { id: -1 }, { id: 1, auteur: { email: {}, nom: [] }, creeLe: {} }], max: {} }),
      () => ({ versions: {} }), () => ({ statut: 500, json: {} }), () => ({ statut: 499, json: { error: {} } }),
    ];
    for (const a of abimees) {
      M.gerer[chemin('versions')] = a;
      expect([200, 499, 502]).toContain((await lire()).statut);
      M.gerer[chemin('contenu')] = a;
      await brut(S.b, dominique, 'GET', `/fichiers/distants/${M.domaine}/contenu/${el.id}`).catch(() => null);
    }
    const bizarres = [null, [], 'x', { id: [nouvelId()] }, { id: { toString: 1 } }, { ...el, id: 5 }, { ...el, meta: '<b>' }, { ...el, cle: null }];
    for (const x of bizarres) {
      M.gerer[chemin('dossier')] = () => ({ noeuds: [x], droit: x, ajout: x });
      M.gerer[chemin('elements')] = () => ({ elements: { [el.id]: x } });
      M.gerer[chemin('envois')] = () => ({ envois: [x] });
      M.gerer[chemin('creer')] = () => ({ element: x });
      expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/${M.domaine}/dossier/${el.id}`)).json.noeuds ?? []).toEqual([]);
      await brut(S.b, dominique, 'GET', `/fichiers/distants/${M.domaine}/noeuds/${el.id}/envois`);
      await brut(S.b, dominique, 'POST', `/fichiers/distants/${M.domaine}/noeuds`, { type: 'dossier', parent: el.id, meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' });
      expect((await brut(S.b, dominique, 'GET', '/fichiers/partages-avec-moi')).statut).toBe(200);
      servir(el); await annonceDeM(el);
    }
    expect((await fetchReel(`${S.b.url}/api/health`)).ok).toBe(true);
    expect(S.b.proc.exitCode).toBeNull();
    expect(S.b.proc.pid).toBe(pid);
  }, 60_000);
});

// En dernier : B s'arrête.
describe('CORRIGÉ : serveur B éteint ou hostile', () => {
  it('Camille ramène le droit de Dominique à la lecture sans avoir besoin du serveur B', async () => {
    const f = await deCamille('repris.txt', 'x');
    await partage(f, dominique, 'ecriture');
    await arreter(S.b);
    en(S.a, camille);
    const r = await F.partager(f, dominique.adresse, 'lecture', oui).then((x) => x.droit, (e) => e.message);
    expect(r).toBe('lecture');
  }, 40_000);
});
