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
import { createServer as createServeurHttp, request as requeteHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Partage-entre-serveurs-2026!';

// L'appareil parle au serveur de la personne qui l'utilise : `cible`.
const cible = { s: null, u: null };
const fetchReel = globalThis.fetch;
vi.stubGlobal('fetch', (url, opts) => fetchReel(typeof url === 'string' && url.startsWith('/') ? `${cible.s.url}${url}` : url, opts));
const triche = { reponse: null }; // ce que le serveur de la personne change dans ses propres réponses
const appel = (m) => async (chemin, corps) => {
  const r = await fetchReel(`${cible.s.url}/api${chemin}`, {
    method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${cible.u.jeton}` },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const json = await r.json().catch(() => null);
  triche.reponse?.(chemin, json);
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

function lancer(s, hotes, plus = {}) {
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
    ...plus,
  });
  s.proc = spawn(process.execPath, [SERVEUR], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = '';
  s.proc.stdout.on('data', (d) => { s.journal += d; });
  s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => { try { return (await fetchReel(`${s.url}/api/health`)).ok; } catch { return false; } }, { delai: 30_000 });
}

async function arreter(s) {
  const fini = new Promise((r) => s.proc.once('exit', r));
  s.proc.kill();
  await fini;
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
async function brut(s, u, methode, chemin, entetes = {}, body = undefined) {
  const r = await fetchReel(`${s.url}/api${chemin}`, { method: methode, headers: { authorization: `Bearer ${u.jeton}`, ...entetes }, body });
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
  it('l’appareil de Camille nomme le serveur de Dominique avant que rien ne parte', async () => {
    en(S.a, camille);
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

  it('en lecture seule, rien ne se modifie, même demandé sans l’appareil', async () => {
    await jusqua(async () => (await partagesDeDominique()).length);
    const base = `/fichiers/distants/${S.a.domaine}`;
    const j = { 'content-type': 'application/json' };
    const envoi = JSON.stringify({ taille: 100, chiffrement: { v: 1, sel: 'c2Vs', tranche: 65536 } });
    for (const r of [
      await brut(S.b, dominique, 'PATCH', `${base}/noeuds/${plan.id}`, j, JSON.stringify({ meta: 'QUJD', metaIv: 'QUJD' })),
      await brut(S.b, dominique, 'POST', `${base}/noeuds/${plan.id}/envois`, j, envoi),
      await brut(S.b, dominique, 'POST', `${base}/noeuds/${plan.id}/versions/1/restaurer`, j, '{}'),
    ]) { expect(r.statut).toBe(403); expect(r.json.code).toBe('lecture_seule'); }
    expect((await brut(S.b, dominique, 'PATCH', `${base}/noeuds/${note.id}`, j, JSON.stringify({ meta: 'QUJD', metaIv: 'QUJD' }))).statut).toBe(404);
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

  // ── Modifier (L9) ──────────────────────────────────────────────────────────
  describe('avec le droit de modifier', () => {
    let commun; let moi;
    const versions = async () => (await brut(S.a, camille, 'GET', `/fichiers/noeuds/${commun.id}/versions`)).json.versions;
    const occupe = async () => (await brut(S.a, camille, 'GET', '/fichiers/quota')).json.utilise;
    const chezDominique = async () => (await partagesDeDominique()).find((n) => n.id === commun.id);
    const chezCamille = async () => {
      en(S.a, camille);
      return (await F.ouvrirNoeuds((await brut(S.a, camille, 'GET', '/fichiers')).json.noeuds, { privateKey: camille.privee })).find((n) => n.id === commun.id);
    };
    const jamais = () => { throw new Error('aucune question attendue'); };

    beforeAll(async () => {
      en(S.a, camille);
      moi = { email: camille.email, publicKey: camille.publicKey };
      commun = await F.televerser(fichier('commun.txt', 'Première version'), { moi, privateKey: camille.privee });
      const textes = [];
      const r = await F.partager(commun, dominique.adresse, 'ecriture', { confirmer: (t) => { textes.push(t); return true; } });
      expect(r.droit).toBe('ecriture');
      expect(textes[0]).toContain('en remplacer le contenu');
      await jusqua(chezDominique);
    });

    it('Dominique renomme et remplace : Camille voit le nom, le contenu, et l’adresse complète de l’auteur', async () => {
      const n = await chezDominique();
      expect(n).toMatchObject({ droit: 'ecriture', nom: 'commun.txt' });
      const renomme = await F.renommer(n, 'commun renommé.txt');
      expect(renomme).toMatchObject({ id: commun.id, nom: 'commun renommé.txt', distant: { domaine: S.a.domaine } });
      const r = await F.remplacerContenu(renomme, fichier('peu importe.txt', 'Version de Dominique'), { confirmer: jamais });
      expect(r.versionId).toBeGreaterThan(commun.versionId);

      const c = await chezCamille();
      expect(c.nom).toBe('commun renommé.txt');
      expect(await texte(await F.lireContenu(c))).toBe('Version de Dominique');
      const v = await versions();
      expect(v.map((x) => x.auteur.email)).toEqual([dominique.adresse, 'camille@crymios.mail']);
      expect(v[0]).toMatchObject({ courante: true, auteur: { nom: 'Dominique' } });
      // L'ancienne se relit toujours.
      expect(await texte(await F.lireContenu(c, { version: v[1].id }))).toBe('Première version');
    });

    it('Dominique voit l’historique, chaque auteur avec une adresse joignable, et peut y revenir', async () => {
      const n = await chezDominique();
      const base = F.cheminNoeud(n);
      const v = (await brut(S.b, dominique, 'GET', `${base}/versions`)).json.versions;
      expect(v.map((x) => x.auteur.email)).toEqual([dominique.adresse, camille.adresse]);
      expect(await texte(await F.lireContenu(n, { version: v[1].id }))).toBe('Première version');
      expect((await brut(S.b, dominique, 'POST', `${base}/versions/${v[1].id}/restaurer`)).statut).toBe(200);
      expect(await texte(await F.lireContenu(await chezDominique()))).toBe('Première version');
      expect((await brut(S.b, dominique, 'POST', `${base}/versions/${v[0].id}/restaurer`)).statut).toBe(200);
      // Une version d'un AUTRE fichier de Camille ne se remet pas ici.
      const autre = (await brut(S.a, camille, 'GET', `/fichiers/noeuds/${note.id}/versions`)).json.versions[0].id;
      expect((await brut(S.b, dominique, 'POST', `${base}/versions/${autre}/restaurer`)).statut).toBe(404);
    });

    it('la place prise est celle de Camille, et rien ne reste sur le serveur B', async () => {
      const avant = await occupe();
      const n = await chezDominique();
      await F.remplacerContenu(n, fichier('gros.txt', 'x'.repeat(200_000)), { confirmer: jamais });
      expect(await occupe() - avant).toBeGreaterThanOrEqual(200_000);
      const b = new DatabaseSync(S.b.db, { readOnly: true });
      expect(b.prepare('SELECT COUNT(*) AS n FROM attachment_storage').get().n).toBe(0);
      b.close();
    });

    it('des paquets de taille réelle (16 Mo) passent d’un serveur à l’autre', async () => {
      const octets = new Uint8Array(18 * 1024 * 1024).map((_, i) => (i * 31) & 255);
      const positions = [];
      await F.remplacerContenu(await chezDominique(), fichier('video.bin', octets), { confirmer: jamais, surProgres: (p) => positions.push(p) });
      expect(positions).toHaveLength(3); // au départ, puis deux paquets
      const lu = Buffer.from(await (await F.lireContenu(await chezCamille())).arrayBuffer());
      expect(lu.equals(Buffer.from(octets))).toBe(true);
    }, 60_000);

    it('un gros envoi coupé reprend là où il en était, après un redémarrage du serveur de Dominique', async () => {
      const n = await chezDominique();
      const contenu = 'Grand fichier. '.repeat(40_000); // 600 Ko, en paquets de 4 × 64 Kio
      const f = fichier('grand.txt', contenu);
      let positions = [];
      const vrai = globalThis.fetch;
      let paquets = 0;
      vi.stubGlobal('fetch', (url, o) => (o?.method === 'PUT' && (paquets += 1) > 1 ? Promise.reject(new TypeError('réseau coupé')) : vrai(url, o)));
      try {
        const e = await F.remplacerContenu(n, f, { confirmer: jamais, tranche: 65536, patience: 0, pause: 10 }).catch((x) => x);
        expect(e.reprenable).toBe(true);
      } finally { vi.stubGlobal('fetch', vrai); }
      await arreter(S.b);
      await lancer(S.b, `${S.a.domaine}=http://127.0.0.1:${S.a.port}`);
      const r = await F.remplacerContenu(await chezDominique(), f, { confirmer: jamais, surProgres: (p) => positions.push(p) });
      expect(r.repris).toBe(true);
      expect(positions[0]).toBe(4 * (65536 + 16));
      expect(await texte(await F.lireContenu(await chezCamille()))).toBe(contenu);
    }, 60_000);

    it('deux modifications à la fois : la seconde personne est prévenue, rien n’est perdu', async () => {
      const vue = await chezDominique();                       // ce que Dominique a sous les yeux
      const c = await chezCamille();
      await F.remplacerContenu(c, fichier('c.txt', 'Camille en premier'), { confirmer: jamais });
      const avant = (await versions()).length;

      en(S.b, dominique);
      const questions = [];
      const non = await F.remplacerContenu(vue, fichier('d.txt', 'Dominique ensuite'), { confirmer: (q) => { questions.push(q); return false; } });
      expect(non).toBeNull();
      expect(questions).toEqual([{ par: camille.adresse }]);
      expect((await versions()).length).toBe(avant);
      expect(await texte(await F.lireContenu(vue))).toBe('Camille en premier');

      const oui = await F.remplacerContenu(vue, fichier('d.txt', 'Dominique ensuite'), { confirmer: () => true });
      expect(oui.versionId).toBeGreaterThan(0);
      const v = await versions();
      expect(v.length).toBe(avant + 1);
      expect(await texte(await F.lireContenu(await chezCamille()))).toBe('Dominique ensuite');
      expect(await texte(await F.lireContenu(await chezCamille(), { version: v[1].id }))).toBe('Camille en premier');
    });

    it('le conflit apparu PENDANT l’envoi est vu aussi, et seul le dernier paquet repart', async () => {
      const vue = await chezDominique();
      const f = fichier('long.txt', 'Long. '.repeat(100_000)); // 600 Ko : trois paquets
      const c = await chezCamille();
      const vrai = globalThis.fetch;
      let paquets = 0;
      vi.stubGlobal('fetch', async (url, o) => {
        if (o?.method === 'PUT' && (paquets += 1) === 2) {
          en(S.a, camille);
          await vrai(`/api/fichiers/noeuds/${c.id}/versions/${(await versions())[1].id}/restaurer`, { method: 'POST', headers: { authorization: `Bearer ${camille.jeton}` } });
          en(S.b, dominique);
        }
        return vrai(url, o);
      });
      en(S.b, dominique);
      let demandes = 0;
      try { await F.remplacerContenu(vue, f, { tranche: 65536, confirmer: () => { demandes += 1; return true; } }); } finally { vi.stubGlobal('fetch', vrai); }
      expect(demandes).toBe(1);
      expect(paquets).toBe(4); // les trois, et le dernier une seconde fois
      expect((await texte(await F.lireContenu(await chezCamille()))).length).toBe(600_000);
    });

    it('deux renommages à la fois : le second est prévenu, le nom n’est pas recouvert', async () => {
      const vue = await chezDominique();
      await F.renommer(await chezCamille(), 'nom de Camille.txt');
      en(S.b, dominique);
      const e = await F.renommer(vue, 'nom de Dominique.txt').catch((x) => x);
      expect(e.status).toBe(409);
      expect(e.data.code).toBe('conflit_nom');
      expect((await chezCamille()).nom).toBe('nom de Camille.txt');
    });

    it('un autre compte de B ne peut ni modifier ni suivre un envoi de Dominique', async () => {
      const n = await chezDominique();
      const corps = JSON.stringify({ taille: 100, chiffrement: { v: 1, sel: 'c2Vs', tranche: 65536 } });
      const { envoi } = (await brut(S.b, dominique, 'POST', `${F.cheminNoeud(n)}/envois`, { 'content-type': 'application/json' }, corps)).json;
      const base = `/fichiers/distants/${S.a.domaine}/envois/${envoi.id}`;
      for (const m of ['GET', 'DELETE']) expect((await brut(S.b, eve, m, base)).statut).toBe(404);
      expect((await brut(S.b, eve, 'PUT', base, { 'x-debut': '0' }, Buffer.alloc(100))).statut).toBe(404);
      // Un paquet qui dépasse l'envoi, ou à la mauvaise position : refusé, la position est dite.
      expect((await brut(S.b, dominique, 'PUT', base, { 'x-debut': '0' }, Buffer.alloc(101))).statut).toBe(413);
      const p = await brut(S.b, dominique, 'PUT', base, { 'x-debut': '50' }, Buffer.alloc(50));
      expect(p.statut).toBe(409);
      expect(p.json).toMatchObject({ code: 'position', recu: 0 });
    });

    it('le quota de Camille plein : dit comme tel, sans rien garder', async () => {
      const n = await chezDominique();
      const r = await brut(S.b, dominique, 'POST', `${F.cheminNoeud(n)}/envois`, { 'content-type': 'application/json' },
        JSON.stringify({ taille: 4 * 1024 ** 3 - (4 * 1024 ** 3 % (65536 + 16)), chiffrement: { v: 1, sel: 'c2Vs', tranche: 65536 } }));
      expect(r.statut).toBe(413);
    });

    it('Camille retire la modification : l’envoi en cours s’arrête et sa place est rendue', async () => {
      const n = await chezDominique();
      const a = new DatabaseSync(S.a.db, { readOnly: true });
      const enAttente = () => a.prepare('SELECT COUNT(*) AS n FROM fichiers_envois WHERE noeud_id = ?').get(commun.id).n;
      const inacheves = () => a.prepare('SELECT COUNT(*) AS n FROM attachment_storage WHERE complete = 0').get().n;
      expect(enAttente()).toBe(1); // celui du test précédent
      en(S.a, camille);
      await F.partager(commun, dominique.adresse, 'lecture', { confirmer: () => true });
      expect(enAttente()).toBe(0);
      expect(inacheves()).toBe(0);
      a.close();
      en(S.b, dominique);
      const e = await F.remplacerContenu(n, fichier('x.txt', 'trop tard'), { confirmer: () => true }).catch((x) => x);
      expect(e).toMatchObject({ status: 403, data: { code: 'lecture_seule' } });
      await jusqua(async () => (await chezDominique()).droit === 'lecture');
    });

    // Un serveur plus ancien n'annonce pas qu'il sait relayer une modification.
    it('le serveur de Dominique n’est pas à jour : la modification est refusée avec l’explication, la lecture marche', async () => {
      const vieux = createServeurHttp((req, res) => {
        req.pipe(requeteHttp({ host: '127.0.0.1', port: S.b.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
          let corps = '';
          r.on('data', (d) => { corps += d; });
          r.on('end', () => {
            // Le document d'un vieux serveur : son adresse, et aucune capacité.
            if (req.url === '/.well-known/comet') { const d = JSON.parse(corps); delete d.capacites; corps = JSON.stringify(d); }
            res.writeHead(r.statusCode, { 'content-type': 'application/json' }).end(corps);
          });
        }));
      });
      await new Promise((ok) => vieux.listen(0, '127.0.0.1', ok));
      await arreter(S.a);
      await lancer(S.a, `${S.b.domaine}=http://127.0.0.1:${vieux.address().port}`);
      try {
        en(S.a, camille);
        await expect(F.partager(commun, dominique.adresse, 'ecriture', { confirmer: () => true })).rejects.toThrow(/serveur-b\.test n’est pas encore à jour/);
        expect((await F.partager(commun, dominique.adresse, 'lecture', { confirmer: () => true })).droit).toBe('lecture');
      } finally {
        vieux.closeAllConnections(); vieux.close();
        await arreter(S.a);
        await lancer(S.a, `${S.b.domaine}=http://127.0.0.1:${S.b.port}`);
      }
      expect((await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${S.a.domaine}/${commun.id}`)).statut).toBe(200);
    }, 60_000);
  });

  // ── Ajouter dans un dossier partagé (L10) ──────────────────────────────────
  describe('ajouter dans un dossier d’un autre serveur', () => {
    let commun; let moiD;
    const chemin = (id) => `/fichiers/distants/${S.a.domaine}/dossier/${id}`;
    const dossierDe = async () => {
      const n = (await partagesDeDominique()).find((x) => x.id === commun.id);
      return n && { ...n };
    };
    const contenuPour = async (d) => {
      const r = await brut(S.b, dominique, 'GET', chemin(d.id));
      return { ...r.json, noeuds: await F.ouvrirNoeuds(r.json.noeuds, { cleDossier: d.cleBrute }) };
    };
    const chezCamille = async (d) => {
      en(S.a, camille);
      const r = await F.ouvrirNoeuds((await brut(S.a, camille, 'GET', `/fichiers?dossier=${d.id}`)).json.noeuds, { cleDossier: d.cleBrute });
      return r;
    };

    beforeAll(async () => {
      en(S.a, camille);
      commun = await F.creerDossier('Commun', { moi: { email: camille.email, publicKey: camille.publicKey } });
      await F.partager(commun, dominique.adresse, 'ecriture', { confirmer: () => true });
      moiD = { email: dominique.email, publicKey: dominique.publicKey };
      await jusqua(dossierDe);
    });

    it('Dominique crée un sous-dossier et y dépose un fichier : Camille les ouvre, ils sont à elle', async () => {
      const d = await dossierDe();
      expect(await contenuPour(d)).toMatchObject({ droit: 'ecriture', ajout: true, noeuds: [] });
      const sous = await F.creerDossier('Photos', { dossier: d, moi: moiD });
      expect(sous).toMatchObject({ type: 'dossier', droit: 'ecriture', distant: { domaine: S.a.domaine } });
      const f = await F.televerser(fichier('plage.txt', 'Du sable'), { dossier: sous, moi: moiD, privateKey: dominique.privee });
      expect(await texte(await F.lireContenu(f))).toBe('Du sable');

      const [sc] = await chezCamille(commun);
      expect(sc).toMatchObject({ id: sous.id, nom: 'Photos', type: 'dossier' });
      const [fc] = await chezCamille(sc);
      expect(fc.nom).toBe('plage.txt');
      expect(await texte(await F.lireContenu(fc))).toBe('Du sable');
      const v = (await brut(S.a, camille, 'GET', `/fichiers/noeuds/${fc.id}/versions`)).json.versions;
      expect(v[0].auteur.email).toBe(dominique.adresse);
      const a = new DatabaseSync(S.a.db, { readOnly: true });
      const camilleId = a.prepare('SELECT proprietaire_id AS p FROM fichiers_noeuds WHERE id = ?').get(commun.id).p;
      for (const id of [sous.id, fc.id]) expect(a.prepare('SELECT proprietaire_id AS p FROM fichiers_noeuds WHERE id = ?').get(id).p).toBe(camilleId);
      expect(a.prepare('SELECT s.sender_id AS p FROM attachment_storage s JOIN fichiers_versions v ON v.transfer_id = s.transfer_id WHERE v.noeud_id = ?').get(fc.id).p).toBe(camilleId);
      a.close();
    });

    it('un dépôt coupé reprend en redéposant le fichier ; abandonné, il ne laisse rien', async () => {
      const d = await dossierDe();
      const contenu = 'Une longue histoire. '.repeat(30_000);
      const f = fichier('histoire.txt', contenu);
      const options = { dossier: d, moi: moiD, privateKey: dominique.privee, tranche: 65536, patience: 0, pause: 10 };
      const couper = async (faire) => {
        const vrai = globalThis.fetch; let paquets = 0;
        vi.stubGlobal('fetch', (url, o) => (o?.method === 'PUT' && (paquets += 1) > 1 ? Promise.reject(new TypeError('réseau coupé')) : vrai(url, o)));
        try { return await faire().catch((x) => x); } finally { vi.stubGlobal('fetch', vrai); }
      };
      expect((await couper(() => F.televerser(f, options))).reprenable).toBe(true);
      const [e] = await F.listerEnvois({ dossier: d, privateKey: dominique.privee });
      expect(e).toMatchObject({ recu: 4 * (65536 + 16), noeud: { nom: 'histoire.txt', distant: { domaine: S.a.domaine } } });
      const r = await F.televerser(f, options);
      expect(r.repris).toBe(true);
      expect(await texte(await F.lireContenu(r))).toBe(contenu);

      await couper(() => F.televerser(fichier('autre.txt', contenu), options));
      const [x] = await F.listerEnvois({ dossier: d, privateKey: dominique.privee });
      await F.abandonnerEnvoi(x);
      expect(await F.listerEnvois({ dossier: d, privateKey: dominique.privee })).toEqual([]);
      expect((await contenuPour(d)).noeuds.map((n) => n.nom).sort()).toEqual(['Photos', 'histoire.txt']);
    });

    it('quarante fichiers d’un coup passent, sans gêner le reste', async () => {
      const d = await F.creerDossier('Lot', { dossier: await dossierDe(), moi: moiD });
      const enAttente = await F.listerEnvois({ dossier: d, privateKey: dominique.privee });
      for (let i = 0; i < 40; i += 1) await F.televerser(fichier(`f${i}.txt`, `n° ${i}`), { dossier: d, moi: moiD, privateKey: dominique.privee, enAttente });
      expect((await contenuPour(d)).noeuds).toHaveLength(40);
    }, 60_000);

    it('« ralentissez » : l’appareil attend et recommence, au lieu de perdre le fichier', async () => {
      const { api } = await import('../../client/src/api.js');
      const vrai = api.post; let refus = 1;
      api.post = async (...a) => { if (refus) { refus -= 1; throw Object.assign(new Error('Trop de requêtes'), { status: 429, data: { code: 'debit' } }); } return vrai(...a); };
      try {
        expect((await F.creerDossier('Après la pause', { dossier: await dossierDe(), moi: moiD })).nom).toBe('Après la pause');
      } finally { api.post = vrai; }
    });

    it('seulement là où elle en a le droit, et rien d’autre qu’un fichier vide à elle ne se retire', async () => {
      const j = { 'content-type': 'application/json' };
      const base = `/fichiers/distants/${S.a.domaine}/noeuds`;
      const corps = (parent) => JSON.stringify({ type: 'fichier', parent, meta: 'QUJD', metaIv: 'QUJD', cle: 'QUJD' });
      expect((await brut(S.b, dominique, 'POST', base, j, corps(note.id))).statut).toBe(404);        // pas partagé avec elle
      expect((await brut(S.b, dominique, 'POST', base, j, corps(null))).statut).toBe(404);           // la racine de Camille
      expect((await brut(S.b, eve, 'POST', base, j, corps(commun.id))).statut).toBe(404);            // un autre compte de B
      const { noeuds } = await contenuPour(await dossierDe());
      const plein = noeuds.find((n) => n.nom === 'histoire.txt');
      expect((await brut(S.b, dominique, 'POST', base, j, corps(plein.id))).statut).toBe(400);       // un fichier n'est pas un dossier
      expect((await brut(S.b, dominique, 'DELETE', `${base}/${plein.id}/vide`)).statut).toBe(409);
      expect((await brut(S.b, dominique, 'DELETE', `${base}/${noeuds.find((n) => n.type === 'dossier').id}/vide`)).statut).toBe(409);
      // Un fichier vide créé par Camille n'est pas à elle de le retirer.
      const r = await fetchReel(`${S.a.url}/api/fichiers/noeuds`, { method: 'POST', headers: { ...j, authorization: `Bearer ${camille.jeton}` }, body: corps(commun.id) });
      const vide = (await r.json()).noeud;
      expect((await brut(S.b, dominique, 'DELETE', `${base}/${vide.id}/vide`)).statut).toBe(409);
      expect((await brut(S.a, camille, 'DELETE', `/fichiers/noeuds/${vide.id}/vide`)).statut).toBe(200);
    });

    it('Dominique jette ce que le dossier contient : tout va dans la corbeille de Camille, qui sait par qui', async () => {
      const d = await dossierDe();
      const { noeuds, suppression } = await contenuPour(d);
      expect(suppression).toBe(true);
      const cible = noeuds.find((n) => n.nom === 'histoire.txt'); const lot = noeuds.find((n) => n.nom === 'Lot');
      await F.jeterNoeud(cible); await F.jeterNoeud(lot);
      expect((await contenuPour(d)).noeuds.map((n) => n.nom)).not.toContain('histoire.txt');

      const { noeuds: jetes } = (await brut(S.a, camille, 'GET', '/fichiers/corbeille')).json;
      expect(jetes.filter((n) => [cible.id, lot.id].includes(n.id)).map((n) => n.jetePar)).toEqual([
        { email: dominique.adresse, nom: 'Dominique' }, { email: dominique.adresse, nom: 'Dominique' }]);
      expect((await brut(S.a, camille, 'GET', '/fichiers/quota')).json.jetesParAutres).toBe(2);
      // Dominique ne peut ni le lire, ni le restaurer, ni l'effacer.
      const base = `/fichiers/distants/${S.a.domaine}`;
      expect((await brut(S.b, dominique, 'GET', `${base}/contenu/${cible.id}`)).statut).toBe(404);
      expect((await brut(S.b, dominique, 'POST', `${base}/noeuds/${cible.id}/restaurer`)).statut).toBe(404);
      // Camille le restaure : tout revient, versions comprises, et le compteur baisse.
      expect((await brut(S.a, camille, 'POST', `/fichiers/noeuds/${cible.id}/restaurer`)).statut).toBe(200);
      expect((await contenuPour(d)).noeuds.map((n) => n.nom)).toContain('histoire.txt');
      expect((await brut(S.a, camille, 'GET', '/fichiers/quota')).json.jetesParAutres).toBe(1);
    });

    it('un fichier modifié entre-temps n’est pas jeté ; l’élément partagé lui-même non plus', async () => {
      const d = await dossierDe();
      const vu = (await contenuPour(d)).noeuds.find((n) => n.nom === 'histoire.txt');
      const c = (await chezCamille(commun)).find((n) => n.id === vu.id);
      await F.remplacerContenu(c, fichier('h.txt', 'Réécrite par Camille'), { confirmer: () => false });
      en(S.b, dominique);
      expect(await F.jeterNoeud(vu).catch((e) => e)).toMatchObject({ status: 409, data: { code: 'conflit', par: camille.adresse } });
      expect(await F.jeterNoeud(d).catch((e) => e)).toMatchObject({ status: 403 });
      expect((await contenuPour(d)).noeuds.map((n) => n.id)).toContain(vu.id);
    });

    it('droit ramené à la lecture : plus d’ajout, tout reste chez Camille', async () => {
      const d = await dossierDe();
      const avant = (await contenuPour(d)).noeuds.length;
      en(S.a, camille);
      await F.partager(commun, dominique.adresse, 'lecture', { confirmer: () => true });
      en(S.b, dominique);
      const e = await F.creerDossier('Trop tard', { dossier: d, moi: moiD }).catch((x) => x);
      expect(e).toMatchObject({ status: 403, data: { code: 'lecture_seule' } });
      const c = await contenuPour(d);
      expect(c).toMatchObject({ droit: 'lecture', ajout: false, suppression: false });
      expect(await F.jeterNoeud(c.noeuds[0]).catch((x) => x)).toMatchObject({ status: 403, data: { code: 'lecture_seule' } });
      expect(c.noeuds).toHaveLength(avant);
      expect((await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${S.a.domaine}/${commun.id}`)).statut).toBe(200);
    });
  });

  // ── Partages signés par leur propriétaire (L12) ────────────────────────────
  describe('partages signés', () => {
    const memoire = () => { let v = {}; return { lire: () => ({ ...v }), ecrire: (x) => { v = x; } }; };
    const cases = new Map();
    let idCamille; let signe; let rendu;
    const publier = async (s, u) => {
      const id = await cc.creerIdentiteSignature(u.privee);
      const r = await fetchReel(`${s.url}/api/users/cle-signature`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${u.jeton}` },
        body: JSON.stringify({ publicKey: id.publicKey, enveloppe: id.enveloppe, certificat: await cc.certifierCle(id, u.publicKey) }),
      });
      expect(r.status).toBe(201);
      return id;
    };
    const recus = async () => { en(S.b, dominique); return (await brut(S.b, dominique, 'GET', '/fichiers/partages-avec-moi')).json.noeuds; };
    const ouvrir = async (n, m = memoire()) => { en(S.b, dominique); return (await P.ouvrirPartages([n], { privateKey: dominique.privee, memoire: m }))[0]; };

    beforeAll(async () => {
      vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, v); }, removeItem: (k) => { cases.delete(k); } });
      idCamille = await publier(S.a, camille);
      en(S.a, camille);
      signe = await F.creerDossier('Signé', { moi: { email: camille.email, publicKey: camille.publicKey } });
      await F.partager(signe, dominique.adresse, 'ecriture', { confirmer: () => true, identite: idCamille });
      rendu = await jusqua(async () => (await recus()).find((n) => n.id === signe.id));
    });
    afterAll(async () => {
      vi.stubGlobal('localStorage', undefined);
      for (const n of await recus()) await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${S.a.domaine}/${n.id}`);
    });

    it('la signature traverse les deux serveurs ; l’identité de Camille est vérifiée puis retenue', async () => {
      cases.clear();
      const n = await ouvrir(rendu);
      expect(n).toMatchObject({ nom: 'Signé' });
      expect(n.nonSigne ?? false).toBe(false);
      expect(n.bloque).toBeUndefined();
      expect(cases.get('comet.signatures.retenues')).toContain(idCamille.publicKey);
    });

    it('une clé remplacée est bloquée, avec ou sans la vraie signature, ou signée par quelqu’un d’autre', async () => {
      const cle = F.nouvelleCle(); // la clé du serveur malveillant
      const faux = { ...rendu, ...(await F.scellerMeta({ nom: 'Signé' }, cle)), cle: await F.envelopperPourCompte(cle, dominique.publicKey) };
      const m = memoire();
      await ouvrir(rendu, m);
      const intrus = await cc.creerIdentiteSignature(dominique.privee);
      const signature = await P.signerPartage({ ...faux, cleBrute: cle }, intrus);
      for (const [quoi, n] of Object.entries({ avec: faux, sans: { ...faux, signature: undefined }, abimee: { ...faux, signature: { v: 0 } }, intrus: { ...faux, signature } })) {
        for (const appareil of quoi === 'sans' ? [m] : [m, memoire()]) {
          const r = await ouvrir(n, appareil);
          expect(r.bloque, quoi).toBeTruthy();
          expect(r.cleBrute, quoi).toBeNull();
        }
      }
      // Appareil neuf et identité encore inconnue : celle attestée par le serveur de Camille tranche.
      cases.clear();
      expect((await ouvrir({ ...faux, signature })).bloque).toContain(camille.adresse);
      // Appareil neuf, signature retirée : rien ne le prouve, et c'est dit.
      expect(await ouvrir({ ...faux, signature: undefined })).toMatchObject({ nonSigne: true });
      // La vraie clé revient : le partage s'ouvre.
      expect((await ouvrir(rendu, m)).nom).toBe('Signé');
    });

    it('son propre serveur ne peut pas glisser une identité que l’autre serveur n’a pas signée', async () => {
      const cle = F.nouvelleCle();
      const intrus = await cc.creerIdentiteSignature(dominique.privee);
      const faux = { ...rendu, ...(await F.scellerMeta({ nom: 'Signé' }, cle)), cle: await F.envelopperPourCompte(cle, dominique.publicKey) };
      faux.signature = await P.signerPartage({ ...faux, cleBrute: cle }, intrus);
      const certificat = await cc.certifierCle(intrus, camille.publicKey); // sur la vraie clé : n'importe qui sait le faire
      let vu = 0;
      triche.reponse = (chemin, json) => {
        for (const r of chemin.startsWith('/users/recipients') ? json.recipients : []) {
          Object.assign(r.federe.enregistrement, { cleSignature: intrus.publicKey, certificat }); delete r.federe.enregistrement.signature2; vu += 1;
        }
      };
      try {
        cases.clear();
        expect(await ouvrir(faux)).toMatchObject({ nonSigne: true }); // pas tenu pour prouvé
        expect(vu).toBe(1);
        expect(cases.get('comet.signatures.retenues') || '').not.toContain(intrus.publicKey);
        // Ou en présentant Camille comme un membre d'ici, avec une identité à lui.
        triche.reponse = (chemin, json) => {
          if (chemin.startsWith('/users/recipients')) json.recipients = json.recipients.map(({ federe, ...r }) => ({ ...r, signPublicKey: intrus.publicKey, certificat, passe: vu += 1 }));
        };
        cases.clear();
        expect(await ouvrir(faux)).toMatchObject({ nonSigne: true });
        expect(vu).toBe(2);
        // Ou en répondant par quelqu'un d'autre, bien attesté.
        triche.reponse = (chemin, json) => {
          if (chemin.startsWith('/users/recipients')) for (const r of json.recipients) { r.email = `autre@${S.a.domaine}`; vu += 1; }
        };
        cases.clear();
        expect(await ouvrir(rendu)).toMatchObject({ nonSigne: true });
        expect(vu).toBe(3);
      } finally { triche.reponse = null; cases.clear(); }
      expect((await ouvrir(rendu)).nonSigne ?? false).toBe(false);
    });

    it('la signature d’un partage ne vaut pas pour un autre élément', async () => {
      expect((await ouvrir({ ...rendu, id: 'A'.repeat(22) })).bloque).toBeTruthy();
    });

    it('un partage d’avant la signature la reçoit de Camille, sans refaire le partage', async () => {
      en(S.a, camille);
      const d = await F.creerDossier('Ancien', { moi: { email: camille.email, publicKey: camille.publicKey } });
      await F.partager(d, dominique.adresse, 'lecture', { confirmer: () => true });
      const m = memoire();
      expect(await ouvrir(await jusqua(async () => (await recus()).find((n) => n.id === d.id)), m)).toMatchObject({ nonSigne: true, nom: 'Ancien' });
      const j = { 'content-type': 'application/json' };
      const chemin = `/fichiers/noeuds/${d.id}/partages`;
      expect((await brut(S.a, camille, 'GET', chemin)).json.partages[0].signe).toBe(false);
      en(S.a, camille);
      const signature = await P.signerPartage(d, idCamille);
      const patch = (corps) => brut(S.a, camille, 'PATCH', chemin, j, JSON.stringify({ email: dominique.adresse, ...corps }));
      expect((await patch({ signature: { v: 1, cle: '<b>', sig: 'x' } })).statut).toBe(400);
      expect((await patch({ signature })).statut).toBe(200);
      expect((await brut(S.a, camille, 'GET', chemin)).json.partages[0]).toMatchObject({ signe: true, droit: 'lecture' });
      const n = await jusqua(async () => (await recus()).find((x) => x.id === d.id && x.signature));
      expect((await ouvrir(n, m)).nonSigne ?? false).toBe(false);
    });
  });

  it('échange suspendu (clé de serveur changée, blocage) : un code, pour ne pas insister dix minutes', async () => {
    en(S.a, camille);
    const d = await F.creerDossier('Suspendu', { moi: { email: camille.email, publicKey: camille.publicKey } });
    await F.partager(d, dominique.adresse, 'ecriture', { confirmer: () => true });
    await jusqua(async () => (await partagesDeDominique()).some((n) => n.id === d.id));
    const poser = (etat) => { const b = new DatabaseSync(S.b.db); try { b.prepare('UPDATE federation_pairs SET etat = ? WHERE domaine = ?').run(etat, S.a.domaine); } finally { b.close(); } };
    try {
      poser('bloque');
      const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${d.id}`);
      expect([r.statut, r.json.code]).toEqual([502, 'bloque']);
    } finally { poser('actif'); }
    expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${d.id}`)).statut).toBe(200);
    await brut(S.b, dominique, 'DELETE', `/fichiers/distants/${S.a.domaine}/${d.id}`);
  });

  // Le 401 de A vise le serveur B (signature, horloge), pas la session de Dominique : rendu tel
  // quel, son navigateur le prenait pour une session finie et la déconnectait.
  it('B a l’heure fausse : A refuse sa signature, sans déconnecter Dominique', async () => {
    en(S.a, camille);
    await F.partager(projets, dominique.adresse, 'lecture', { confirmer: () => true });
    await jusqua(async () => (await partagesDeDominique()).length === 1);
    const hotes = `${S.a.domaine}=http://127.0.0.1:${S.a.port}`;
    const avance = join(dossier, 'horloge.cjs');
    writeFileSync(avance, 'const v = Date.now; Date.now = () => v() + 3600_000;\nconst D = Date; globalThis.Date = class extends D { constructor(...a) { super(...(a.length ? a : [D.now()])); } };\n');
    await arreter(S.b);
    await lancer(S.b, hotes, { NODE_OPTIONS: `--require "${avance.replaceAll('\\', '/')}"` });
    try {
      for (const chemin of [`dossier/${projets.id}`, `contenu/${plan.id}`]) {
        const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/${chemin}`);
        expect(r.statut, r.corps.toString()).toBe(502);
        expect(r.json.error).toContain(S.a.domaine);
      }
      expect((await brut(S.b, dominique, 'GET', '/fichiers/partages-avec-moi')).statut).toBe(200);
    } finally {
      await arreter(S.b);
      await lancer(S.b, hotes);
    }
    expect((await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${projets.id}`)).statut).toBe(200);
  }, 60_000);

  it('serveur d’origine éteint : la dernière liste reçue reste, marquée injoignable', async () => {
    await arreter(S.a);
    const [d] = await partagesDeDominique();
    expect(d).toMatchObject({ id: projets.id, nom: 'Projets', distant: { domaine: S.a.domaine, injoignable: true } });
    const r = await brut(S.b, dominique, 'GET', `/fichiers/distants/${S.a.domaine}/dossier/${projets.id}`);
    expect(r.statut).toBe(502);
    expect(r.json.error).toContain(S.a.domaine);
  });
});
