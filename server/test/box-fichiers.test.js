// Fichiers partagés depuis la box maison : une VRAIE box (box/index.js, son processus) contre
// un vrai central, et le VRAI code de l'appareil (client/src/fichiers-box.js).
//
// Ce que ces tests protègent :
//   • un central qui garderait le fichier ou son nom (il ne doit voir que du chiffré) ;
//   • un lien sans la bonne clé qui ouvrirait quand même le fichier ;
//   • un morceau altéré ou interverti qui passerait inaperçu ;
//   • un inconnu qui créerait, listerait ou effacerait des fichiers sur la box d'un autre.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { attachWebSocket } from '../src/ws.js';
import { partagerParLaBox, lireLien, ouvrirLien, telechargerLien, fichiersDeMaBox, retirerFichier, MORCEAU } from '../../client/src/fichiers-box.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
let serveur, wss, base, lea, leaToken, marcToken, dossierBox, box, sortie = '';

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortie}`);
    await attendre(100);
  }
}

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  leaToken = signToken(lea);
  marcToken = signToken(db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get());
  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-boxf-'));
  const jeton = (await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234', nom: 'Box fichiers' })).body.jeton;
  expect(jeton).toBeTruthy();
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jeton, COMET_BOX_DATA: dossierBox,
      COMET_BOX_RELEVE_MS: '1000', COMET_BOX_PORT_LOCAL: 'auto', COMET_BOX_FICHIER_MAX: String(8 * MORCEAU) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
  await jusqua(async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box?.connectee);
}, 30_000);

afterAll(async () => {
  if (box && box.exitCode === null) { const fini = new Promise((r) => box.once('exit', r)); box.kill(); await fini; }
  wss?.close();
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('partager un fichier depuis sa box', () => {
  const contenu = randomBytes(2 * MORCEAU + 12345); // trois morceaux, le dernier incomplet
  let partage;

  it('le fichier part chiffré : ni le central ni la box ne voient le nom ou le contenu', async () => {
    const fichier = new File([contenu], 'Contrat-Martin-confidentiel.pdf', { type: 'application/pdf' });
    const vus = [];
    partage = await partagerParLaBox(fichier, { base, jeton: leaToken, origine: 'https://crymios.test', surProgres: (a, b) => vus.push(`${a}/${b}`) });
    expect(vus).toEqual(['1/3', '2/3', '3/3']);
    expect(partage.lien).toMatch(/^https:\/\/crymios\.test\/f\/[0-9a-f]{32}\/[0-9a-f]{32}#[A-Za-z0-9_-]{43}$/);

    // Sur la box : des morceaux chiffrés, et nulle part le nom.
    const dossier = join(dossierBox, 'fichiers', partage.id);
    const morceaux = readdirSync(dossier);
    expect(morceaux.sort()).toEqual(['0', '1', '2']);
    expect(readFileSync(join(dossier, '0')).subarray(12, 40).equals(contenu.subarray(0, 28))).toBe(false);
    for (const f of readdirSync(dossierBox)) {
      if (!f.startsWith('box.db')) continue;
      expect(readFileSync(join(dossierBox, f)).includes(Buffer.from('Contrat-Martin'))).toBe(false);
    }
    // Sur le central : rien. Les tables fichiers_* sont l'espace de fichiers du serveur
    // (docs/stockage-et-fichiers.md, lot 2) : le partage par la box n'y écrit rien.
    const espace = /^(fichiers_|idx_fichiers_|sqlite_autoindex_fichiers_)/;
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%fichier%'").all().filter((t) => !espace.test(t.name))).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM fichiers_noeuds WHERE proprietaire_id = ? OR cree_par = ?').get(lea.id, lea.id).n).toBe(0);
  });

  it('qui a le lien le télécharge et le déchiffre, sans session', async () => {
    const l = lireLien(partage.lien);
    const info = await ouvrirLien(l, { base });
    expect(info).toMatchObject({ nom: 'Contrat-Martin-confidentiel.pdf', type: 'application/pdf', taille: contenu.length, morceaux: 3 });
    const { blob, nom } = await telechargerLien(l, { base });
    expect(nom).toBe('Contrat-Martin-confidentiel.pdf');
    expect(Buffer.from(await blob.arrayBuffer()).equals(contenu)).toBe(true);
    const liste = await fichiersDeMaBox({ base, jeton: leaToken });
    expect(liste.fichiers.find((f) => f.id === partage.id).telechargements).toBe(1);
  });

  it('sans la bonne clé, le lien n’ouvre rien', async () => {
    const l = lireLien(partage.lien);
    const fausse = { ...l, cle: `${l.cle[0] === 'A' ? 'B' : 'A'}${l.cle.slice(1)}` };
    await expect(ouvrirLien(fausse, { base })).rejects.toThrow(/clé ne correspond pas/);
  });

  it('un morceau interverti ou altéré sur la box est refusé', async () => {
    const l = lireLien(partage.lien);
    const dossier = join(dossierBox, 'fichiers', partage.id);
    const zero = readFileSync(join(dossier, '0'));
    const un = readFileSync(join(dossier, '1'));
    writeFileSync(join(dossier, '0'), un);
    writeFileSync(join(dossier, '1'), zero);
    await expect(telechargerLien(l, { base })).rejects.toThrow(/altéré/);
    writeFileSync(join(dossier, '0'), zero);
    writeFileSync(join(dossier, '1'), un);
  });

  it('un autre compte ne crée, ne liste ni n’efface rien sur cette box ; le lien public ne fait que lire', async () => {
    // Marc n'a pas de box : ses opérations ne touchent pas celle de Léa.
    expect((await request(app).get('/api/box/fichiers').set(auth(marcToken))).status).toBe(503);
    expect((await request(app).delete(`/api/box/fichiers/${partage.id}`).set(auth(marcToken))).status).toBe(503);
    // Sans session : seules les lectures publiques passent.
    expect((await request(app).get('/api/box/fichiers')).status).toBe(401);
    expect((await request(app).post('/api/box/fichiers').send({ taille: 10 })).status).toBe(401);
    const l = lireLien(partage.lien);
    expect((await request(app).get(`/api/box/fichiers/publics/${l.relais}/${'0'.repeat(32)}`)).status).toBe(404);
  });

  it('un fichier trop gros est refusé ; un fichier retiré ne se télécharge plus', async () => {
    const r = await request(app).post('/api/box/fichiers').set(auth(leaToken)).send({ taille: 9 * MORCEAU, entete: { ct: 'AA==', iv: 'AA==' } });
    expect(r.status).toBe(413);
    await retirerFichier(partage.id, { base, jeton: leaToken });
    await expect(ouvrirLien(lireLien(partage.lien), { base })).rejects.toThrow(/introuvable/i);
  });
});
