// Partager un fichier avec un membre d'un AUTRE serveur (docs/stockage-et-fichiers.md, L8).
// Deux vrais serveurs jetables (deux processus, deux bases, deux dossiers de fichiers), et le
// module de l'appareil (client/src/fichiers-chiffres.js) exécuté ici en Node, tour à tour pour
// Camille (serveur A) et pour Dominique (serveur B).
//
// Ce qui compte : Dominique lit ce que Camille lui partage, en passant par son propre serveur ;
// ni A ni B ne voient les noms ni le contenu ; personne d'autre sur B n'y accède ; un partage
// retiré ne se lit plus ; un serveur d'origine éteint ne fait pas disparaître la liste.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Partage-entre-serveurs-2026!';

// L'appareil parle au serveur de la personne qui l'utilise : `cible`.
const cible = { s: null, u: null };
const fetchReel = globalThis.fetch;
vi.stubGlobal('fetch', (url, opts) => fetchReel(typeof url === 'string' && url.startsWith('/') ? `${cible.s.url}${url}` : url, opts));
const appel = (m) => async (chemin, corps) => {
  const r = await fetchReel(`${cible.s.url}/api${chemin}`, {
    method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${cible.u.jeton}` },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const json = await r.json().catch(() => null);
  if (r.status >= 400) throw Object.assign(new Error(json?.error || String(r.status)), { status: r.status });
  return json;
};
vi.mock('../../client/src/api.js', () => ({
  api: { get: appel('GET'), post: appel('POST'), patch: appel('PATCH'), put: appel('PUT'), del: appel('DELETE') },
  getToken: () => cible.u?.jeton,
}));

const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/fichiers-chiffres.js');

const portLibre = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, { delai = 15_000, pas = 150 } = {}) {
  const fin = Date.now() + delai;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fin) throw new Error('délai dépassé');
    await attendre(pas);
  }
}

const S = {
  a: { domaine: 'serveur-a.test', secret: 'secret-serveur-A-fichiers-federes-0123456789' },
  b: { domaine: 'serveur-b.test', secret: 'secret-serveur-B-fichiers-federes-9876543210' },
};
const dossier = mkdtempSync(join(tmpdir(), 'comet-fichiers-federes-'));

function lancer(s, hotes) {
  const env = { ...process.env };
  delete env.COMET_SEED_DEMO;
  delete env.COMET_VOLUMES;
  const pieces = join(dossier, `${s.domaine}-pieces`);
  mkdirSync(pieces, { recursive: true });
  s.pieces = pieces;
  Object.assign(env, {
    NODE_ENV: 'test', PORT: String(s.port), HOST: '127.0.0.1', JWT_SECRET: s.secret, COMET_DB_PATH: s.db,
    COMET_INSCRIPTION: 'ouverte', COMET_DOMAINE: s.domaine, COMET_FEDERATION: 'ouverte', COMET_FEDERATION_HOTES: hotes,
    COMET_ATTACHMENTS_DIR: pieces, COMET_VOLUMES_FILE: join(dossier, `${s.domaine}-volumes.json`), COMET_UPLOAD_MIN_FREE_BYTES: '0',
  });
  s.proc = spawn(process.execPath, [SERVEUR], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = '';
  s.proc.stdout.on('data', (d) => { s.journal += d; });
  s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => { try { return (await fetchReel(`${s.url}/api/health`)).ok; } catch { return false; } }, { delai: 30_000 });
}

async function inscrire(s, local, nom) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const encPrivateKey = await cc.wrapPrivateKey(kp, MDP);
  const r = await fetchReel(`${s.url}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${local}@comet.mail`, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey }),
  });
  const json = await r.json();
  expect(r.status, JSON.stringify(json)).toBe(201);
  return { jeton: json.token, email: `${local}@comet.mail`, adresse: `${local}@${s.domaine}`, publicKey, privee: kp.privateKey };
}

// Une requête brute, au nom de quelqu'un, sur son serveur.
async function brut(s, u, methode, chemin, entetes = {}) {
  const r = await fetchReel(`${s.url}/api${chemin}`, { method: methode, headers: { authorization: `Bearer ${u.jeton}`, ...entetes } });
  const corps = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(corps.toString('utf8')); } catch { /* */ }
  return { statut: r.status, json, corps, entetes: r.headers };
}

const en = (s, u) => { cible.s = s; cible.u = u; };
const texte = async (blob) => Buffer.from(await blob.arrayBuffer()).toString();
const fichier = (nom, contenu) => new File([contenu], nom, { type: 'text/plain' });

let camille, dominique, eve;
let projets, plan, note;
const SECRET_PLAN = 'Plan du projet Hirondelle, très confidentiel.';

beforeAll(async () => {
  [S.a.port, S.b.port] = await Promise.all([portLibre(), portLibre()]);
  S.a.db = join(dossier, 'a.db');
  S.b.db = join(dossier, 'b.db');
  await Promise.all([
    lancer(S.a, `${S.b.domaine}=http://127.0.0.1:${S.b.port}`),
    lancer(S.b, `${S.a.domaine}=http://127.0.0.1:${S.a.port}`),
  ]);
  camille = await inscrire(S.a, 'camille', 'Camille');
  dominique = await inscrire(S.b, 'dominique', 'Dominique');
  eve = await inscrire(S.b, 'eve', 'Ève');

  // Camille range un dossier « Projets » avec un plan dedans, et garde une note à part.
  en(S.a, camille);
  const moi = { email: camille.email, publicKey: camille.publicKey };
  projets = await F.creerDossier('Projets', { moi });
  plan = await F.televerser(fichier('plan.txt', SECRET_PLAN), { dossier: projets, moi, privateKey: camille.privee });
  note = await F.televerser(fichier('note.txt', 'Note privée de Camille'), { moi, privateKey: camille.privee });
}, 90_000);

afterAll(async () => {
  for (const s of [S.a, S.b]) {
    if (s.proc && s.proc.exitCode === null) {
      const fini = new Promise((r) => s.proc.once('exit', r));
      s.proc.kill();
      await Promise.race([fini, attendre(5000)]);
    }
  }
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* le système nettoiera le dossier temporaire */ }
});

async function partagesDeDominique() {
  en(S.b, dominique);
  const r = await F.ouvrirNoeuds((await brut(S.b, dominique, 'GET', '/fichiers/partages-avec-moi')).json.noeuds, { privateKey: dominique.privee });
  return r;
}

describe('partager avec un membre d’un autre serveur', () => {
  it('l’appareil de Camille nomme le serveur de Dominique avant que rien ne parte, et refuse la modification', async () => {
    en(S.a, camille);
    await expect(F.partager(projets, dominique.adresse, 'ecriture', { confirmer: () => true })).rejects.toThrow(/seulement lire/);
    const textes = [];
    // Un refus à la question : rien n'est partagé.
    expect(await F.partager(projets, dominique.adresse, 'lecture', { confirmer: (t) => { textes.push(t); return false; } })).toBeNull();
    expect(textes[0]).toContain('serveur-b.test');
    expect(textes[0]).toContain(dominique.adresse);
    expect((await brut(S.a, camille, 'GET', `/fichiers/noeuds/${projets.id}/partages`)).json.partages).toEqual([]);

    const r = await F.partager(projets, dominique.adresse, 'lecture', { confirmer: () => true });
    expect(r.membre).toMatchObject({ email: dominique.adresse, distant: S.b.domaine });
    const liste = (await brut(S.a, camille, 'GET', `/fichiers/noeuds/${projets.id}/partages`)).json.partages;
    expect(liste).toEqual([expect.objectContaining({ email: dominique.adresse, droit: 'lecture', distant: S.b.domaine })]);
  });

  it('le serveur A refuse un partage en écriture vers un autre serveur, même demandé sans l’appareil', async () => {
    const r = await fetchReel(`${S.a.url}/api/fichiers/noeuds/${note.id}/partages`, {
      method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${camille.jeton}` },
      body: JSON.stringify({ email: dominique.adresse, droit: 'ecriture', cle: 'Y2xlLWZpY3RpdmU=' }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('distant_lecture');
  });

  it('Dominique voit le dossier chez elle, l’ouvre et lit le plan, par son propre serveur', async () => {
    const liste = await jusqua(async () => { const l = await partagesDeDominique(); return l.length ? l : null; });
    expect(liste).toHaveLength(1);
    const [d] = liste;
    expect(d).toMatchObject({ id: projets.id, nom: 'Projets', type: 'dossier', droit: 'lecture', distant: { domaine: S.a.domaine } });
    expect(d.proprietaire).toMatchObject({ email: camille.adresse, nom: 'Camille' });

    const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${projets.id}`);
    expect(r.statut, r.corps.toString()).toBe(200);
    const [p] = await F.ouvrirNoeuds(r.json.noeuds, { cleDossier: d.cleBrute });
    expect(p).toMatchObject({ id: plan.id, nom: 'plan.txt', type: 'fichier', distant: { domaine: S.a.domaine } });
    expect(await texte(await F.lireContenu(p))).toBe(SECRET_PLAN);
  });

  it('la lecture reprend au milieu du fichier (Range), comme pour un fichier local', async () => {
    const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/contenu/${plan.id}`, { range: 'bytes=10-' });
    expect(r.statut).toBe(206);
    expect(r.entetes.get('content-range')).toMatch(/^bytes 10-\d+\/\d+$/);
    expect(r.entetes.get('x-chiffrement')).toBeTruthy();
    expect(r.entetes.get('x-version')).toBeTruthy();
  });

  it('ni A ni B n’ont le nom ni le contenu en clair', () => {
    for (const s of [S.a, S.b]) {
      const base = new DatabaseSync(s.db, { readOnly: true });
      const tables = base.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
      for (const t of tables) {
        const lignes = base.prepare(`SELECT * FROM "${t}"`).all();
        const tout = JSON.stringify(lignes);
        expect(tout.includes('plan.txt') || tout.includes('Hirondelle') || tout.includes('Projets'), `${s.domaine}.${t}`).toBe(false);
      }
      base.close();
      // Aucun fichier en clair sur le disque non plus (B n'en a d'ailleurs aucun).
      const pile = [s.pieces];
      while (pile.length) {
        const d = pile.pop();
        for (const f of readdirSync(d)) {
          const c = join(d, f);
          if (statSync(c).isDirectory()) pile.push(c);
          else expect(readFileSync(c).includes('Hirondelle'), c).toBe(false);
        }
      }
    }
  });

  it('un autre compte de B ne peut rien lire du partage de Dominique', async () => {
    expect((await brut(S.b, eve, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${projets.id}`)).statut).toBe(404);
    expect((await brut(S.b, eve, 'GET', `/fichiers/distants/${S.a.domaine}/contenu/${plan.id}`)).statut).toBe(404);
    expect((await brut(S.b, eve, 'GET', '/fichiers/partages-avec-moi')).json.noeuds).toEqual([]);
  });

  it('Dominique ne lit que ce qui lui est partagé : la note de Camille reste fermée', async () => {
    const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/contenu/${note.id}`);
    expect(r.statut).toBe(404);
    expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${note.id}`)).statut).toBe(404);
  });

  it('une session ne fait pas parler son serveur à un domaine qui ne lui a rien partagé', async () => {
    expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/inconnu.test/dossier/${projets.id}`)).statut).toBe(404);
  });

  it('Camille retire le partage : Dominique ne le voit plus et ne peut plus lire', async () => {
    const r = await brut(S.a, camille, 'DELETE', `/fichiers/noeuds/${projets.id}/partages?email=${encodeURIComponent(dominique.adresse)}`);
    expect(r.statut).toBe(200);
    await jusqua(async () => (await partagesDeDominique()).length === 0);
    expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/contenu/${plan.id}`)).statut).toBe(404);
  });

  it('Dominique ne veut plus voir un partage : A le retire aussi', async () => {
    en(S.a, camille);
    await F.partager(note, dominique.adresse, 'lecture', { confirmer: () => true });
    const [n] = await jusqua(async () => { const l = await partagesDeDominique(); return l.length ? l : null; });
    expect(n.nom).toBe('note.txt');
    expect((await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${S.a.domaine}/${note.id}`)).statut).toBe(200);
    expect(await partagesDeDominique()).toEqual([]);
    expect((await brut(S.a, camille, 'GET', `/fichiers/noeuds/${note.id}/partages`)).json.partages).toEqual([]);
  });

  it('serveur d’origine éteint : la dernière liste reçue reste, marquée injoignable', async () => {
    en(S.a, camille);
    await F.partager(projets, dominique.adresse, 'lecture', { confirmer: () => true });
    await jusqua(async () => (await partagesDeDominique()).length === 1);
    const fini = new Promise((r) => S.a.proc.once('exit', r));
    S.a.proc.kill();
    await fini;
    const [d] = await partagesDeDominique();
    expect(d).toMatchObject({ id: projets.id, nom: 'Projets', distant: { domaine: S.a.domaine, injoignable: true } });
    const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${projets.id}`);
    expect(r.statut).toBe(502);
    expect(r.json.error).toContain(S.a.domaine);
  });
});
