// Liens de partage de l'espace Fichiers (docs/stockage-et-fichiers.md, lot 3) : le module de
// l'appareil contre le VRAI serveur. Ce qui compte : qui a le lien lit l'élément partagé et ce
// qu'il contient, sans compte, et rien d'autre ; le serveur ne voit pas la clé du lien ; un
// lien retiré, expiré, ou dont l'élément est jeté cesse aussitôt de servir.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const racine = mkdtempSync(join(tmpdir(), 'comet-liens-'));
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

const anonyme = (m, chemin) => request(app)[m](`/api/fichiers${chemin}`);

describe('liens de partage', () => {
  let dossier; let sous; let doc; let profond; let voisin; let lien;

  it('crée un lien sur un dossier ; le serveur ne garde pas la clé du lien', async () => {
    en(alice);
    dossier = await F.creerDossier('Vacances', { moi: moiAlice });
    sous = await F.creerDossier('Photos', { dossier, moi: moiAlice });
    doc = await F.televerser(fichier('programme.txt', 'départ samedi 8 h'), { dossier, moi: moiAlice });
    profond = await F.televerser(fichier('plage.txt', 'coucher de soleil'), { dossier: sous, moi: moiAlice });
    voisin = await F.televerser(fichier('impots.txt', 'hors du partage'), { moi: moiAlice });
    lien = await F.creerLien(dossier, { expireJours: 7, origine: 'https://crymios.example' });
    expect(lien.adresse).toMatch(/^https:\/\/crymios\.example\/partage\/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}$/);
    const fragment = lien.adresse.split('#')[1];
    expect(JSON.stringify(db.prepare('SELECT * FROM fichiers_liens').all())).not.toContain(fragment);
    expect(lien.expireLe).toBeTruthy();
    expect((await F.listerLiens(dossier)).map((l) => l.id)).toEqual([lien.id]);
  });

  it('sans compte : on ouvre le dossier, ses sous-dossiers et on lit les fichiers', async () => {
    jeton = null;
    const l = F.lireLienFichiers(lien.adresse);
    const racine = await F.ouvrirLienFichiers(l);
    expect(racine).toMatchObject({ nom: 'Vacances', type: 'dossier', parent: null });
    const enfants = await F.listerDossierLien(l, racine);
    expect(enfants.map((n) => n.nom).sort()).toEqual(['Photos', 'programme.txt']);
    const f = enfants.find((n) => n.nom === 'programme.txt');
    expect(f.taille).toBe(Buffer.byteLength('départ samedi 8 h'));
    expect(await texte(await F.lireContenuLien(l, f))).toBe('départ samedi 8 h');
    const photos = enfants.find((n) => n.nom === 'Photos');
    const [p] = await F.listerDossierLien(l, photos);
    expect(await texte(await F.lireContenuLien(l, p))).toBe('coucher de soleil');
    // Rien qui trahisse les autres partages ni la corbeille.
    const brut0 = (await anonyme('get', `/publics/${lien.id}`).expect(200)).body.noeud;
    expect(brut0).not.toHaveProperty('corbeilleLe');
    expect(brut0.partages).toBe(0);
  });

  it("une fausse clé n'ouvre rien", async () => {
    const l = { ...F.lireLienFichiers(lien.adresse), cle: 'A'.repeat(43) };
    await expect(F.ouvrirLienFichiers(l)).rejects.toThrow(/incomplet/);
  });

  it('le lien ne sert que ce qu’il contient', async () => {
    await anonyme('get', `/publics/${lien.id}/contenu/${voisin.id}`).expect(404);
    await anonyme('get', `/publics/${lien.id}/dossier/${voisin.id}`).expect(404);
    await anonyme('get', `/publics/${lien.id}/contenu/inexistant`).expect(404);
    await anonyme('get', `/publics/${'A'.repeat(22)}`).expect(404);
    // Un lien sur un fichier ne donne pas son dossier.
    en(alice);
    const surFichier = await F.creerLien(profond, { expireJours: null });
    expect(surFichier.expireLe).toBeNull();
    await anonyme('get', `/publics/${surFichier.id}/dossier/${sous.id}`).expect(404);
    await anonyme('get', `/publics/${surFichier.id}/contenu/${doc.id}`).expect(404);
    jeton = null;
    const l = F.lireLienFichiers(surFichier.adresse);
    const f = await F.ouvrirLienFichiers(l);
    expect(await texte(await F.lireContenuLien(l, f))).toBe('coucher de soleil');
  });

  it("un fichier sorti du dossier partagé n'est plus servi", async () => {
    en(alice);
    await F.deplacer(doc, null, moiAlice);
    await anonyme('get', `/publics/${lien.id}/contenu/${doc.id}`).expect(404);
    await F.deplacer(doc, dossier, moiAlice);
    await anonyme('get', `/publics/${lien.id}/contenu/${doc.id}`).expect(200);
  });

  it('seul le propriétaire crée, liste et retire les liens', async () => {
    en(alice);
    await F.partager(dossier, bob.email, 'ecriture');
    await brut(bob, 'post', `/noeuds/${dossier.id}/liens`).send({ cle: 'AAAA', expireJours: 7 }).expect(403);
    await brut(bob, 'get', `/noeuds/${dossier.id}/liens`).expect(403);
    await brut(bob, 'delete', `/liens/${lien.id}`).expect(404);
    await brut(alice, 'post', `/noeuds/${dossier.id}/liens`).send({ cle: 'AAAA', expireJours: 0 }).expect(400);
    await brut(alice, 'post', `/noeuds/${dossier.id}/liens`).send({ cle: 'AAAA', expireJours: 400 }).expect(400);
    await brut(alice, 'post', `/noeuds/${dossier.id}/liens`).send({ expireJours: 7 }).expect(400);
  });

  it('jeter le dossier, ou un élément dedans, coupe le lien ; restaurer le rétablit', async () => {
    await brut(alice, 'post', `/noeuds/${sous.id}/corbeille`).expect(200);
    await anonyme('get', `/publics/${lien.id}/contenu/${profond.id}`).expect(404);
    await anonyme('get', `/publics/${lien.id}/contenu/${doc.id}`).expect(200);
    await brut(alice, 'post', `/noeuds/${sous.id}/restaurer`).expect(200);
    await brut(alice, 'post', `/noeuds/${dossier.id}/corbeille`).expect(200);
    expect((await anonyme('get', `/publics/${lien.id}`).expect(404)).body.code).toBe('lien_mort');
    await anonyme('get', `/publics/${lien.id}/contenu/${doc.id}`).expect(404);
    await brut(alice, 'post', `/noeuds/${dossier.id}/restaurer`).expect(200);
    await anonyme('get', `/publics/${lien.id}`).expect(200);
  });

  it('un lien expiré ne sert plus et le balayage l’efface', async () => {
    en(alice);
    const court = await F.creerLien(doc, { expireJours: 1 });
    await anonyme('get', `/publics/${court.id}`).expect(200);
    db.prepare("UPDATE fichiers_liens SET expire_le = datetime('now', '-1 minute') WHERE id = ?").run(court.id);
    await anonyme('get', `/publics/${court.id}`).expect(404);
    expect((await F.listerLiens(doc)).map((l) => l.id)).not.toContain(court.id);
    balayerFichiers();
    expect(db.prepare('SELECT 1 FROM fichiers_liens WHERE id = ?').get(court.id)).toBeUndefined();
  });

  it('retirer le lien le coupe aussitôt', async () => {
    en(alice);
    await F.retirerLien(lien.id);
    await anonyme('get', `/publics/${lien.id}`).expect(404);
    await anonyme('get', `/publics/${lien.id}/contenu/${doc.id}`).expect(404);
  });

  it("l'effacement définitif emporte les liens", async () => {
    en(alice);
    const dernier = await F.creerLien(dossier, { expireJours: 7 });
    await brut(alice, 'post', `/noeuds/${dossier.id}/corbeille`).expect(200);
    await brut(alice, 'delete', `/noeuds/${dossier.id}`).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM fichiers_liens WHERE noeud_id IN (?, ?)').get(dossier.id, profond.id).n).toBe(0);
    await anonyme('get', `/publics/${dernier.id}`).expect(404);
  });

  it('un compte effacé ne sert plus ses liens', async () => {
    const carol = await compte('carol');
    en(carol);
    const d = await F.creerDossier('À moi', { moi: { email: carol.email, publicKey: carol.publicKey } });
    const l = await F.creerLien(d, { expireJours: 7 });
    await anonyme('get', `/publics/${l.id}`).expect(200);
    db.prepare('DELETE FROM users WHERE id = ?').run(carol.id);
    await anonyme('get', `/publics/${l.id}`).expect(404);
  });
});

// Mot de passe d'un lien : le lien seul ne déchiffre rien, et le serveur ne sert rien sans la
// preuve tirée du mot de passe (il compte les erreurs) — pas de devinette hors ligne.
describe('liens protégés par un mot de passe, compteur de téléchargements', () => {
  let d; let f; let lien; let l;
  const MDP = 'Sésame ouvre-toi';

  beforeAll(async () => {
    en(alice);
    d = await F.creerDossier('Contrats', { moi: moiAlice });
    f = await F.televerser(fichier('bail.txt', 'loyer 640 euros'), { dossier: d, moi: moiAlice });
    lien = await F.creerLien(d, { expireJours: 7, motDePasse: MDP });
    l = F.lireLienFichiers(lien.adresse);
    jeton = null;
  });

  it('le serveur garde sel, itérations et empreinte de la preuve, jamais le mot de passe', async () => {
    const row = db.prepare('SELECT * FROM fichiers_liens WHERE id = ?').get(lien.id);
    expect(row.mdp_sel).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(row.mdp_iter).toBe(F.ITERATIONS_MDP);
    expect(row.mdp_preuve).toMatch(/^[0-9a-f]{64}$/);
    expect(row.telechargements).toBe(0);
    expect(JSON.stringify(row)).not.toContain(MDP);
    en(alice);
    const [vu] = await F.listerLiens(d);
    expect(vu).toMatchObject({ protege: true, telechargements: 0 });
    jeton = null;
  });

  it('sans mot de passe : 401 sur les trois routes, avec de quoi le dériver', async () => {
    const r = await anonyme('get', `/publics/${lien.id}`).expect(401);
    expect(r.body).toMatchObject({ code: 'mot_de_passe', iterations: F.ITERATIONS_MDP });
    expect(r.body.sel).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(r.body).not.toHaveProperty('noeud');
    await anonyme('get', `/publics/${lien.id}/dossier/${d.id}`).expect(401);
    await anonyme('get', `/publics/${lien.id}/contenu/${f.id}`).expect(401);
    await expect(F.ouvrirLienFichiers(l)).rejects.toMatchObject({ code: 'mot_de_passe', status: 401 });
  });

  it('un mauvais mot de passe est refusé', async () => {
    await expect(F.ouvrirLienFichiers(l, { motDePasse: 'sesame' })).rejects.toMatchObject({ code: 'mot_de_passe_faux', status: 403 });
    await anonyme('get', `/publics/${lien.id}`).set('X-Lien-Preuve', 'pas une preuve').expect(403);
  });

  it('le bon mot de passe ouvre tout, et la clé du lien seule ne déchiffre rien', async () => {
    const racine = await F.ouvrirLienFichiers(l, { motDePasse: MDP.normalize('NFD') }); // même mot, autre forme Unicode
    expect(racine).toMatchObject({ nom: 'Contrats', type: 'dossier' });
    const avecPreuve = { ...l, preuve: racine.preuve };
    const [x] = await F.listerDossierLien(avecPreuve, racine);
    expect(await texte(await F.lireContenuLien(avecPreuve, x))).toBe('loyer 640 euros');
    // Avec la preuve volée au serveur mais sans le mot de passe : la clé de l'élément reste close.
    const brut0 = (await anonyme('get', `/publics/${lien.id}`).set('X-Lien-Preuve', racine.preuve).expect(200)).body.noeud;
    const [n] = await F.ouvrirNoeuds([brut0], { cleDossier: new Uint8Array(Buffer.from(l.cle, 'base64url')) });
    expect(n.illisible).toBe(true);
  });

  it('compte les téléchargements entiers, pas les reprises par plage', async () => {
    const racine = await F.ouvrirLienFichiers(l, { motDePasse: MDP });
    const p = racine.preuve;
    const avant = db.prepare('SELECT telechargements AS n FROM fichiers_liens WHERE id = ?').get(lien.id).n;
    await anonyme('get', `/publics/${lien.id}/contenu/${f.id}`).set('X-Lien-Preuve', p).expect(200);
    await anonyme('get', `/publics/${lien.id}/contenu/${f.id}`).set('X-Lien-Preuve', p).set('Range', 'bytes=4-').expect(206);
    await anonyme('get', `/publics/${lien.id}/contenu/${f.id}`).set('X-Lien-Preuve', p).set('Range', 'bytes=0-3').expect(206);
    // Ouvrir et lister ne comptent pas : seul le contenu compte.
    await anonyme('get', `/publics/${lien.id}`).set('X-Lien-Preuve', p).expect(200);
    expect(db.prepare('SELECT telechargements AS n FROM fichiers_liens WHERE id = ?').get(lien.id).n).toBe(avant + 2);
    en(alice);
    expect((await F.listerLiens(d))[0].telechargements).toBe(avant + 2);
    jeton = null;
  });

  it('après dix erreurs le lien est bloqué un quart d’heure, même pour le bon mot de passe', async () => {
    en(alice);
    const autre = await F.creerLien(f, { expireJours: 1, motDePasse: 'correct cheval' });
    jeton = null;
    const la = F.lireLienFichiers(autre.adresse);
    const bonne = (await F.ouvrirLienFichiers(la, { motDePasse: 'correct cheval' })).preuve;
    const fausse = Buffer.alloc(32, 7).toString('base64');
    for (let i = 0; i < 10; i += 1) await anonyme('get', `/publics/${autre.id}`).set('X-Lien-Preuve', fausse).expect(403);
    expect((await anonyme('get', `/publics/${autre.id}`).set('X-Lien-Preuve', bonne).expect(429)).body.code).toBe('mot_de_passe_bloque');
    await anonyme('get', `/publics/${autre.id}/contenu/${f.id}`).set('X-Lien-Preuve', bonne).expect(429);
    // Le blocage ne touche que ce lien.
    await anonyme('get', `/publics/${lien.id}`).set('X-Lien-Preuve', (await F.ouvrirLienFichiers(l, { motDePasse: MDP })).preuve).expect(200);
    const maintenant = Date.now();
    const horloge = vi.spyOn(Date, 'now').mockReturnValue(maintenant + 16 * 60 * 1000);
    try {
      await anonyme('get', `/publics/${autre.id}`).set('X-Lien-Preuve', bonne).expect(200);
    } finally { horloge.mockRestore(); }
  });

  it('un lien d’avant le compteur reste « non compté »', async () => {
    en(alice);
    const vieux = await F.creerLien(f, { expireJours: 1 });
    db.prepare('UPDATE fichiers_liens SET telechargements = NULL WHERE id = ?').run(vieux.id);
    await anonyme('get', `/publics/${vieux.id}/contenu/${f.id}`).expect(200);
    expect(db.prepare('SELECT telechargements AS n FROM fichiers_liens WHERE id = ?').get(vieux.id).n).toBeNull();
    const vu = (await F.listerLiens(f)).find((x) => x.id === vieux.id);
    expect(vu).toMatchObject({ protege: false, telechargements: null });
  });

  it('un mot de passe mal formé est refusé à la création', async () => {
    const bon = { sel: Buffer.alloc(16, 1).toString('base64'), iterations: 600000, preuve: Buffer.alloc(32, 2).toString('base64') };
    for (const mauvais of [
      { ...bon, sel: 'court' }, { ...bon, iterations: 1000 }, { ...bon, iterations: 9e6 },
      { ...bon, preuve: 'x' }, { ...bon, iterations: '600000' }, 'texte',
    ]) {
      await brut(alice, 'post', `/noeuds/${f.id}/liens`).send({ cle: 'AAAA', expireJours: 7, motDePasse: mauvais }).expect(400);
    }
  });
});

describe('repérer les liens dans un texte', () => {
  const cle = 'b'.repeat(43);
  const id = 'a'.repeat(22);
  it('trouve les liens, sans doublon, et ignore ce qui leur ressemble', () => {
    const t = `Voici : https://crymios.exemple.org/partage/${id}#${cle}\net encore https://crymios.exemple.org/partage/${id}#${cle}.
      Pas celui-ci : https://x.fr/partage/${id}#court, ni https://x.fr/f/${id}#${cle}, ni /partage/${id}#${cle}`;
    const l = F.liensDansTexte(t);
    expect(l).toEqual([{ origine: 'https://crymios.exemple.org', id, cle, adresse: `https://crymios.exemple.org/partage/${id}#${cle}` }]);
    expect(F.lireLienFichiers(`https://autre.example/partage/${id}#${cle}`).origine).toBe('https://autre.example');
    expect(F.lireLienFichiers('https://autre.example/partage/x#y')).toBeNull();
  });
});
