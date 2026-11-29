// Archivage du courrier sur clé USB (docs/archive-usb.md) — la partie « disque » de l'app de bureau.
//
// La page (client/src/archive-usb.js) chiffre, décide et parle au serveur. Ce module ne fait
// que trois choses, sur des clés que l'utilisateur a lui-même désignées :
//   - trouver les clés branchées (un dossier « Crymios-Archive » avec son marqueur) ;
//   - écrire un lot de façon sûre : fichier temporaire, vidage sur le support, renommage,
//     puis RELECTURE et comparaison de l'empreinte — c'est cette relecture qui autorise la
//     page à demander au serveur d'oublier sa copie ;
//   - relire les lots pour afficher le courrier archivé.
//
// Garde-fous : on n'écrit et ne lit QUE dans « <racine>/Crymios-Archive/<compte>/ » d'une
// racine portant le marqueur, sous un nom de fichier simple. Une racine n'est marquée qu'à
// travers la boîte de dialogue système (choix explicite de l'utilisateur).
const fsReel = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DOSSIER = 'Crymios-Archive';
const MARQUEUR = 'cle.json';
const NOM_SUR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const COMPTE_SUR = /^[a-f0-9]{16,64}$/;
const sha256 = (octets) => crypto.createHash('sha256').update(octets).digest('hex');

/** Où chercher une clé branchée, selon le système. */
function racinesCandidates(plateforme = process.platform, env = process.env, fs = fsReel) {
  if (plateforme === 'win32') return 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`);
  const dossiers = plateforme === 'darwin' ? ['/Volumes'] : [`/media/${env.USER || ''}`, `/run/media/${env.USER || ''}`, '/media', '/mnt'];
  const out = [];
  for (const d of dossiers) {
    try { for (const n of fs.readdirSync(d)) out.push(path.join(d, n)); } catch { /* absent */ }
  }
  return out;
}

function lireMarqueur(racine, fs = fsReel) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(racine, DOSSIER, MARQUEUR), 'utf8'));
    return m && typeof m.id === 'string' ? m : null;
  } catch { return null; }
}

function espaceLibre(racine, fs = fsReel) {
  try { const s = fs.statfsSync(racine); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

/** Les clés d'archive branchées : racines candidates + racines déjà désignées (dossier ordinaire). */
function trouverCles({ designees = [], plateforme, env, fs = fsReel } = {}) {
  const vues = new Set();
  const cles = [];
  for (const r of [...racinesCandidates(plateforme, env, fs), ...designees]) {
    const racine = path.resolve(r);
    if (vues.has(racine.toLowerCase())) continue;
    vues.add(racine.toLowerCase());
    const m = lireMarqueur(racine, fs);
    if (m) cles.push({ racine, id: m.id, libelle: m.libelle || '', libre: espaceLibre(racine, fs) });
  }
  return cles;
}

/** Marque une racine comme clé d'archive (après le choix de l'utilisateur dans la boîte de dialogue). */
function marquer(racine, { libelle = '', fs = fsReel } = {}) {
  const dossier = path.join(racine, DOSSIER);
  fs.mkdirSync(dossier, { recursive: true });
  const existant = lireMarqueur(racine, fs);
  if (existant) return { racine, id: existant.id, libelle: existant.libelle || '' };
  const m = { id: crypto.randomBytes(8).toString('hex'), libelle: String(libelle).slice(0, 60), creeLe: new Date().toISOString(), format: 1 };
  fs.writeFileSync(path.join(dossier, MARQUEUR), JSON.stringify(m, null, 2));
  return { racine, id: m.id, libelle: m.libelle };
}

/** Dossier du compte sur la clé, après contrôle de la racine et des noms. */
function dossierCompte(racine, compte, fs = fsReel) {
  if (!lireMarqueur(racine, fs)) throw new Error('Cette clé n’est pas une clé d’archive Crymios.');
  if (!COMPTE_SUR.test(String(compte))) throw new Error('Compte invalide.');
  return path.join(path.resolve(racine), DOSSIER, compte);
}
function cheminFichier(racine, compte, nom, fs = fsReel) {
  if (!NOM_SUR.test(String(nom)) || String(nom).includes('..')) throw new Error('Nom de fichier refusé.');
  return path.join(dossierCompte(racine, compte, fs), nom);
}

/**
 * Écrit un fichier sur la clé et le RELIT. Rend l'empreinte relue : la page ne demande
 * l'oubli au serveur que si elle est égale à celle de ce qu'elle a envoyé.
 */
function ecrireVerifie(racine, compte, nom, octets, fs = fsReel) {
  return { nom, ...ecrireFichierVerifie(cheminFichier(racine, compte, nom, fs), octets, fs) };
}

/**
 * L'écriture sûre elle-même, sur un chemin DÉJÀ contrôlé par l'appelant : fichier
 * temporaire, vidage sur le support, renommage, relecture. Partagée avec la copie locale
 * de la remise directe (desktop/courrier-local.cjs), qui a la même exigence.
 */
function ecrireFichierVerifie(cible, octets, fs = fsReel) {
  fs.mkdirSync(path.dirname(cible), { recursive: true });
  const donnees = Buffer.from(octets);
  const tmp = `${cible}.part`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, donnees, 0, donnees.length, 0);
    fs.fsyncSync(fd); // jusqu'au support : une clé arrachée ne doit pas laisser croire à une copie
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, cible);
  const relu = fs.readFileSync(cible);
  return { taille: relu.length, sha256: sha256(relu), attendu: sha256(donnees) };
}

function lister(racine, compte, fs = fsReel) {
  let noms = [];
  try { noms = fs.readdirSync(dossierCompte(racine, compte, fs)); } catch { return []; }
  return noms.filter((n) => NOM_SUR.test(n) && !n.endsWith('.part')).sort();
}

function lire(racine, compte, nom, fs = fsReel) {
  return new Uint8Array(fs.readFileSync(cheminFichier(racine, compte, nom, fs)));
}

/** Branche les canaux IPC. `racinesDesignees`/`memoriser` : préférences de l'app (dossiers ordinaires). */
function installerArchiveUsb({ gardeHandle, dialog, fenetre, racinesDesignees, memoriser }) {
  gardeHandle('archive:cles', () => trouverCles({ designees: racinesDesignees() }));
  gardeHandle('archive:designer', async (_e, libelle) => {
    const r = await dialog.showOpenDialog(fenetre(), {
      title: 'Choisir la clé USB (ou le dossier) qui recevra les archives',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths?.[0]) return null;
    const cle = marquer(r.filePaths[0], { libelle });
    memoriser(cle.racine);
    return { ...cle, libre: espaceLibre(cle.racine) };
  });
  gardeHandle('archive:ecrire', (_e, { racine, compte, nom, octets }) => ecrireVerifie(racine, compte, nom, octets));
  gardeHandle('archive:lister', (_e, { racine, compte }) => lister(racine, compte));
  gardeHandle('archive:lire', (_e, { racine, compte, nom }) => lire(racine, compte, nom));
}

module.exports = {
  DOSSIER, MARQUEUR, racinesCandidates, lireMarqueur, trouverCles, marquer,
  ecrireVerifie, ecrireFichierVerifie, lister, lire, installerArchiveUsb,
};
