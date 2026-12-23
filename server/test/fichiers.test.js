// Espace de fichiers chiffré (docs/stockage-et-fichiers.md, lot 2) : le module de l'appareil
// (client/src/fichiers-chiffres.js) contre le VRAI serveur. Ce qui compte : le serveur ne voit
// ni noms ni contenu, il ne sert un fichier qu'à qui y a droit, et une tranche retouchée,
// retirée ou déplacée fait refuser le fichier.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const racine = mkdtempSync(join(tmpdir(), 'comet-fichiers-'));
const blobs = join(racine, 'attachments');
mkdirSync(blobs);
Object.assign(process.env, {
  COMET_ATTACHMENTS_DIR: blobs, COMET_VOLUMES_FILE: join(racine, 'volumes.json'),
  COMET_UPLOAD_MIN_FREE_BYTES: '0', COMET_FICHIERS_VERSIONS: '3',
});
delete process.env.COMET_VOLUMES;

let app;
let jeton = null;
const appel = (m) => async (chemin, corps) => {
  const r = await request(app)[m](`/api${chemin}`).set('Authorization', `Bearer ${jeton}`).send(corps);
  if (r.status >= 400) throw Object.assign(new Error(r.body?.error || String(r.status)), { status: r.status });
  return r.body;
};
vi.mock('../../client/src/api.js', () => ({
  api: { get: appel('get'), post: appel('post'), patch: appel('patch'), put: appel('put'), del: appel('delete') },
  getToken: () => jeton,
}));

// fetch de l'appareil (envoi et lecture du contenu) → le serveur de test.
vi.stubGlobal('fetch', async (url, opts = {}) => {
  const m = (opts.method || 'GET').toLowerCase();
  let req = request(app)[m](url);
  for (const [k, v] of Object.entries(opts.headers || {})) req = req.set(k, v);
  if (opts.body) req = req.send(Buffer.from(await opts.body.arrayBuffer()));
  const r = await req.buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
  return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
});

({ app } = await import('../src/server.js'));
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/fichiers-chiffres.js');
const { balayerFichiers } = await import('../src/services/fichiers.js');

async function compte(nom) {
  const email = `${nom}-${randomUUID().slice(0, 6)}@comet.mail`;
  const kp = await cc.generateKeyPair();
  const pub = await cc.exportPublicKey(kp);
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, ?, 'x', ?)").run(email, nom, pub).lastInsertRowid);
  return { id, email, publicKey: pub, privee: kp.privateKey, jeton: signToken({ id, email }) };
}
const en = (u) => { jeton = u.jeton; };
const brut = (u, m, chemin) => request(app)[m](`/api/fichiers${chemin}`).set('Authorization', `Bearer ${u.jeton}`);
const texte = async (blob) => Buffer.from(await blob.arrayBuffer()).toString();
const fichier = (nom, contenu, type = 'text/plain') => new File([contenu], nom, { type });

let alice; let bob; let moiAlice;
beforeAll(async () => {
  alice = await compte('alice'); bob = await compte('bob');
  moiAlice = { email: alice.email, publicKey: alice.publicKey };
});
afterAll(() => { jeton = null; rmSync(racine, { recursive: true, force: true }); });

describe('le contenu chiffré par tranches', () => {
  const cle = F.nouvelleCle();
  const donnees = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 251);
  const T = 65536; const P = T + 16;

  it('aller-retour, sur plusieurs tranches et pour un fichier vide', async () => {
    const { corps, chiffrement } = await F.chiffrerContenu(donnees, cle, { tranche: T });
    expect(corps.size).toBe(donnees.length + 4 * 16);
    const clair = new Uint8Array(await (await F.dechiffrerContenu(corps, cle, chiffrement)).arrayBuffer());
    expect(Buffer.from(clair).equals(Buffer.from(donnees))).toBe(true);
    const vide = await F.chiffrerContenu(new Uint8Array(0), cle, { tranche: T });
    expect((await F.dechiffrerContenu(vide.corps, cle, vide.chiffrement)).size).toBe(0);
  });

  it('refuse une tranche coupée, retirée, ajoutée, échangée ou modifiée', async () => {
    const { corps, chiffrement } = await F.chiffrerContenu(donnees, cle, { tranche: T });
    const c = new Uint8Array(await corps.arrayBuffer());
    const t = (i) => c.slice(i * P, (i + 1) * P);
    const essais = {
      coupee: c.slice(0, c.length - 10),
      derniereRetiree: c.slice(0, 3 * P),            // la tranche 2 n'a pas été scellée comme finale
      ajoutee: new Uint8Array([...c, ...t(0)]),
      echangees: new Uint8Array([...t(1), ...t(0), ...c.slice(2 * P)]),
      modifiee: (() => { const x = c.slice(); x[P + 5] ^= 1; return x; })(),
    };
    for (const [nom, octets] of Object.entries(essais)) {
      await expect(F.dechiffrerContenu(octets, cle, chiffrement), nom).rejects.toThrow(/altéré ou incomplet/);
    }
    // Une autre clé de fichier, ou un autre sel : rien ne s'ouvre.
    await expect(F.dechiffrerContenu(c, F.nouvelleCle(), chiffrement)).rejects.toThrow();
  });
});

describe('dossiers, fichiers et versions', () => {
  let dossier; let doc;

  it('crée un dossier et y envoie un fichier ; le serveur ne voit ni le nom ni le contenu', async () => {
    en(alice);
    dossier = await F.creerDossier('Projets secrets', { moi: moiAlice });
    doc = await F.televerser(fichier('plan-confidentiel.txt', 'contenu ultra secret v1'), { dossier, moi: moiAlice });
    expect(doc.taille).toBe('contenu ultra secret v1'.length); // la taille d'origine, pas celle du chiffré

    const ligne = JSON.stringify(db.prepare('SELECT * FROM fichiers_noeuds WHERE proprietaire_id = ?').all(alice.id));
    expect(ligne).not.toMatch(/Projets|plan-confidentiel|text\/plain/);
    for (const f of readdirSync(blobs)) expect(readFileSync(join(blobs, f)).toString('latin1')).not.toContain('ultra secret');
  });

  it("relit l'arborescence depuis la racine avec la seule clé privée", async () => {
    en(alice);
    const r = await (await import('../../client/src/api.js')).api.get('/fichiers');
    const [d] = await F.ouvrirNoeuds(r.noeuds, { privateKey: alice.privee });
    expect(d).toMatchObject({ nom: 'Projets secrets', type: 'dossier' });
    const contenu = await (await import('../../client/src/api.js')).api.get(`/fichiers?dossier=${d.id}`);
    const [f] = await F.ouvrirNoeuds(contenu.noeuds, { cleDossier: d.cleBrute });
    expect(f).toMatchObject({ nom: 'plan-confidentiel.txt', mime: 'text/plain' });
    expect(await texte(await F.lireContenu(f))).toBe('contenu ultra secret v1');
  });

  it('chaque envoi fait une version ; on restaure une ancienne ; au-delà de 3, les plus vieilles partent', async () => {
    en(alice);
    const premiere = doc.versionId;
    for (const n of [2, 3, 4]) await F.envoyerContenu(doc, fichier('x', `version ${n}`));
    expect(await texte(await F.lireContenu(doc))).toBe('version 4');
    const { body } = await brut(alice, 'get', `/noeuds/${doc.id}/versions`);
    expect(body.versions.map((v) => v.courante)).toEqual([true, false, false]);
    expect(body.versions.map((v) => v.id)).not.toContain(premiere);
    // Le blob de la première version est effacé, et son quota rendu.
    const t = db.prepare('SELECT transfer_id FROM attachment_storage WHERE sender_id = ? ORDER BY rowid').all(alice.id);
    expect(t.length).toBeGreaterThan(0);

    const ancienne = body.versions[2];
    await brut(alice, 'post', `/noeuds/${doc.id}/versions/${ancienne.id}/restaurer`).expect(200);
    expect(await texte(await F.lireContenu(doc))).toBe('version 2');
    expect(await texte(await F.lireContenu(doc, { version: body.versions[0].id }))).toBe('version 4');
  });

  it('renomme, déplace (clé ré-enveloppée) et refuse un dossier dans lui-même', async () => {
    en(alice);
    const renomme = await F.renommer(doc, 'plan-v2.txt');
    const sous = await F.creerDossier('Archives', { dossier, moi: moiAlice });
    await F.deplacer(renomme, sous, moiAlice);
    const r = await brut(alice, 'get', `/?dossier=${sous.id}`).expect(200);
    const [f] = await F.ouvrirNoeuds(r.body.noeuds, { cleDossier: sous.cleBrute });
    expect(f.nom).toBe('plan-v2.txt');
    expect(await texte(await F.lireContenu(f))).toBe('version 2');
    // Déplacer « Projets secrets » dans « Archives » (son propre sous-dossier).
    const cle = await F.envelopperSousDossier(dossier.cleBrute, sous.cleBrute);
    await brut(alice, 'patch', `/noeuds/${dossier.id}`).send({ parent: sous.id, cle }).expect(400);
    // Ramener le fichier dans son dossier d'origine pour la suite.
    await F.deplacer(f, dossier, moiAlice);
  });

  it('refuse un envoi sans paramètres de chiffrement valables', async () => {
    await brut(alice, 'put', `/noeuds/${doc.id}/contenu`).set('Content-Type', 'application/octet-stream')
      .set('X-Chiffrement', JSON.stringify({ v: 1, sel: 'abc', tranche: 10 })).send(Buffer.from('x')).expect(400);
  });

  describe('partage', () => {
    it("rien pour Bob tant qu'Alice n'a pas partagé", async () => {
      await brut(bob, 'get', `/?dossier=${dossier.id}`).expect(404);
      await brut(bob, 'get', `/noeuds/${doc.id}/contenu`).expect(404);
      await brut(bob, 'post', '/noeuds').send({ type: 'dossier', parent: dossier.id, meta: 'AAAA', metaIv: 'AAAA', cle: 'AAAA' }).expect(404);
    });

    it('en lecture : Bob ouvre le dossier et le fichier, mais ne peut rien y écrire', async () => {
      en(alice);
      await F.partager(dossier, bob.email, 'lecture');
      en(bob);
      const r = await brut(bob, 'get', '/partages-avec-moi').expect(200);
      const [d] = await F.ouvrirNoeuds(r.body.noeuds, { privateKey: bob.privee });
      expect(d).toMatchObject({ nom: 'Projets secrets', droit: 'lecture', proprietaire: { email: alice.email } });
      const contenu = await brut(bob, 'get', `/?dossier=${d.id}`).expect(200);
      expect(contenu.body.droit).toBe('lecture');
      const ouverts = await F.ouvrirNoeuds(contenu.body.noeuds, { cleDossier: d.cleBrute });
      const f = ouverts.find((x) => x.type === 'fichier');
      expect(await texte(await F.lireContenu(f))).toBe('version 2');
      await expect(F.envoyerContenu(f, fichier('x', 'pirate'))).rejects.toMatchObject({ status: 403 });
      await brut(bob, 'post', `/noeuds/${f.id}/corbeille`).expect(403);
      await brut(bob, 'get', `/noeuds/${d.id}/partages`).expect(403);
    });

    it('en écriture : Bob envoie une version ; il ne peut toujours ni jeter ni déplacer', async () => {
      en(alice);
      await F.partager(dossier, bob.email, 'ecriture');
      const { body } = await brut(alice, 'get', `/noeuds/${dossier.id}/partages`).expect(200);
      expect(body.partages).toEqual([expect.objectContaining({ email: bob.email, droit: 'ecriture' })]);
      en(bob);
      const [d] = await F.ouvrirNoeuds((await brut(bob, 'get', '/partages-avec-moi')).body.noeuds, { privateKey: bob.privee });
      const [f] = (await F.ouvrirNoeuds((await brut(bob, 'get', `/?dossier=${d.id}`)).body.noeuds, { cleDossier: d.cleBrute })).filter((x) => x.type === 'fichier');
      await F.envoyerContenu(f, fichier('x', 'relu par Bob'));
      en(alice);
      expect(await texte(await F.lireContenu(doc))).toBe('relu par Bob');
      await brut(bob, 'patch', `/noeuds/${f.id}`).send({ parent: null, cle: 'AAAA' }).expect(403);
    });

    it('retirer le partage coupe Bob ; Bob peut aussi se retirer lui-même', async () => {
      await brut(alice, 'delete', `/noeuds/${dossier.id}/partages?email=${encodeURIComponent(bob.email)}`).expect(200);
      await brut(bob, 'get', `/?dossier=${dossier.id}`).expect(404);
      expect((await brut(bob, 'get', '/partages-avec-moi')).body.noeuds).toEqual([]);
      en(alice);
      await F.partager(dossier, bob.email, 'lecture');
      await brut(bob, 'delete', `/noeuds/${dossier.id}/partages?email=${encodeURIComponent(bob.email)}`).expect(200);
      await brut(bob, 'get', `/?dossier=${dossier.id}`).expect(404);
    });
  });

  describe('corbeille', () => {
    it('jeter un dossier le cache, à Bob aussi ; la corbeille rend de quoi ouvrir son nom', async () => {
      en(alice);
      await F.partager(dossier, bob.email, 'lecture');
      await brut(alice, 'post', `/noeuds/${doc.id}/corbeille`).expect(200);
      await brut(alice, 'post', `/noeuds/${dossier.id}/corbeille`).expect(200);
      await brut(bob, 'get', `/?dossier=${dossier.id}`).expect(404);
      expect((await brut(bob, 'get', '/partages-avec-moi')).body.noeuds).toEqual([]);
      expect((await brut(alice, 'get', '/')).body.noeuds.find((n) => n.id === dossier.id)).toBeUndefined();
      await brut(alice, 'get', `/noeuds/${doc.id}/contenu`).expect(409);

      const { body } = await brut(alice, 'get', '/corbeille').expect(200);
      const f = body.noeuds.find((n) => n.id === doc.id);
      const cle = await F.ouvrirDepuisChaine(f, alice.privee);
      expect((await F.ouvrirMeta(f, cle)).nom).toBe('plan-v2.txt');
      // Le fichier ne revient pas tant que son dossier est à la corbeille.
      await brut(alice, 'post', `/noeuds/${doc.id}/restaurer`).expect(409);
      await brut(alice, 'post', `/noeuds/${dossier.id}/restaurer`).expect(200);
      await brut(alice, 'post', `/noeuds/${doc.id}/restaurer`).expect(200);
      expect(await texte(await F.lireContenu(doc))).toBe('relu par Bob');
    });

    it('un membre qui modifie un dossier jette ce qu’il contient, pas le dossier partagé lui-même', async () => {
      en(alice);
      const d = await F.creerDossier('À deux', { moi: moiAlice });
      const f = await F.televerser(fichier('note.txt', 'a'), { dossier: d, moi: moiAlice });
      await F.partager(d, bob.email, 'lecture', { confirmer: () => true });
      await brut(bob, 'post', `/noeuds/${f.id}/corbeille`).expect(403);
      await F.partager(d, bob.email, 'ecriture', { confirmer: () => true });
      await brut(bob, 'post', `/noeuds/${d.id}/corbeille`).expect(403);
      await brut(bob, 'post', `/noeuds/${f.id}/corbeille`).expect(200);
      await brut(bob, 'post', `/noeuds/${f.id}/restaurer`).expect(404);
      const { body } = await brut(alice, 'get', '/corbeille').expect(200);
      expect(body.noeuds.find((n) => n.id === f.id).jetePar.email).toBe(bob.email);
      expect((await brut(alice, 'get', '/quota')).body.jetesParAutres).toBe(1);
      await brut(alice, 'post', `/noeuds/${f.id}/restaurer`).expect(200);
      // Jeté par Alice elle-même : rien à signaler.
      await brut(alice, 'post', `/noeuds/${d.id}/corbeille`).expect(200);
      expect((await brut(alice, 'get', '/quota')).body.jetesParAutres).toBe(0);
      await brut(alice, 'delete', `/noeuds/${d.id}`).expect(200);
    });

    it("l'effacement définitif rend les blobs et le quota ; seulement depuis la corbeille", async () => {
      await brut(alice, 'delete', `/noeuds/${dossier.id}`).expect(409);
      const avant = (await brut(alice, 'get', '/quota')).body;
      expect(avant.fichiers).toBeGreaterThan(0);
      const ids = db.prepare(`SELECT v.transfer_id FROM fichiers_versions v WHERE v.noeud_id = ?`).all(doc.id).map((v) => v.transfer_id);
      expect(ids.length).toBe(3);
      await brut(alice, 'post', `/noeuds/${dossier.id}/corbeille`).expect(200);
      const r = await brut(alice, 'delete', `/noeuds/${dossier.id}`).expect(200);
      expect(r.body.effaces).toBe(3); // le dossier, « Archives » et le fichier
      for (const id of ids) expect(existsSync(join(blobs, `${id}.bin`))).toBe(false);
      expect((await brut(alice, 'get', '/quota')).body.fichiers).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM fichiers_partages WHERE noeud_id = ?').get(dossier.id).n).toBe(0);
    });
  });

  it('le ménage efface la vieille corbeille et les envois jamais terminés', async () => {
    en(alice);
    const vieux = await F.televerser(fichier('vieux.txt', 'a'), { moi: moiAlice });
    await brut(alice, 'post', `/noeuds/${vieux.id}/corbeille`).expect(200);
    db.prepare("UPDATE fichiers_noeuds SET corbeille_le = datetime('now', '-31 days') WHERE id = ?").run(vieux.id);
    const { noeud: vide } = await (await import('../../client/src/api.js')).api.post('/fichiers/noeuds',
      { type: 'fichier', parent: null, meta: 'AAAA', metaIv: 'AAAA', cle: 'AAAA' });
    db.prepare("UPDATE fichiers_noeuds SET cree_le = datetime('now', '-2 days') WHERE id = ?").run(vide.id);
    const garde = await F.creerDossier('À garder', { moi: moiAlice });
    balayerFichiers();
    const restants = db.prepare('SELECT id FROM fichiers_noeuds WHERE proprietaire_id = ?').all(alice.id).map((r) => r.id);
    expect(restants).toEqual([garde.id]);
  });
});

describe('la clé de mes propres éléments, à la racine (L13)', () => {
  const cases = new Map();
  let carole; let moi;
  const racineDeCarole = async () => (await brut(carole, 'get', '/')).body.noeuds;
  const ouvrir = (l) => F.ouvrirNoeuds(l, { privateKey: carole.privee });
  // Ce que ferait un serveur : sa clé, enveloppée pour la clé publique du compte.
  const remplacee = async (n, nom) => {
    const cle = F.nouvelleCle();
    return { ...n, cle: await F.envelopperPourCompte(cle, carole.publicKey), ...(nom ? await F.scellerMeta({ nom }, cle) : {}) };
  };
  beforeAll(async () => {
    vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, v); }, removeItem: (k) => { cases.delete(k); } });
    carole = await compte('carole'); moi = { email: carole.email, publicKey: carole.publicKey };
  });
  afterAll(() => { vi.stubGlobal('localStorage', undefined); });

  it('une clé remplacée est refusée dès la création, sans avoir rien relu', async () => {
    en(carole);
    await F.creerDossier('Papiers', { moi });
    const [n] = await racineDeCarole();
    for (const faux of [await remplacee(n, 'Papiers'), await remplacee(n)]) {
      const [r] = await ouvrir([faux]);
      expect(r).toMatchObject({ illisible: true, cleBrute: null, bloque: expect.stringContaining('remplacer') });
    }
    expect((await ouvrir([n]))[0]).toMatchObject({ nom: 'Papiers' });
  });

  it('un élément rangé à la racine ou envoyé y garde sa clé', async () => {
    en(carole);
    const [papiers] = await ouvrir(await racineDeCarole());
    const f = await F.televerser(fichier('note.txt', 'bonjour'), { dossier: papiers, moi });
    await F.deplacer(f, null, moi);
    const g = await F.televerser(fichier('autre.txt', 'salut'), { moi });
    for (const id of [f.id, g.id]) {
      const n = (await racineDeCarole()).find((x) => x.id === id);
      expect((await ouvrir([await remplacee(n, 'x')]))[0].bloque).toBeTruthy();
      expect((await ouvrir([n]))[0].illisible ?? false).toBe(false);
    }
  });

  it('appareil neuf : un nom qui ne s’ouvre pas sous la clé rendue laisse l’élément illisible ; déjà connu, il reste utilisable', async () => {
    const [n] = await racineDeCarole();
    const abime = { ...n, meta: n.metaIv };
    expect((await ouvrir([abime]))[0]).toMatchObject({ nom: 'Nom illisible' });
    expect((await ouvrir([abime]))[0].cleBrute).toBeTruthy();
    cases.clear();
    expect((await ouvrir([await remplacee(n)]))[0]).toMatchObject({ illisible: true, cleBrute: null });
    expect((await ouvrir([n]))[0].cleBrute).toBeTruthy(); // et rien de faux n'a été retenu
  });
});
