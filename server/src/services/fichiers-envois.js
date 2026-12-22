// Envois de fichiers qui se reprennent (docs/stockage-et-fichiers.md, lot 2).
//
// Un fichier chiffré part en plusieurs requêtes, à la suite, dans une SESSION D'ENVOI :
//   1. l'appareil annonce la taille exacte du contenu chiffré : la place est réservée tout de
//      suite (quota, volume), comme pour un envoi d'un seul tenant ;
//   2. il envoie des paquets (quelques tranches) ; chacun s'écrit à la position que le serveur
//      a CONFIRMÉE (`recu`), et `recu` n'avance qu'une fois le paquet entier écrit et vidé sur
//      le disque. Un paquet coupé ne compte pas : le fichier est ramené à `recu` ;
//   3. le dernier paquet publie la version, comme l'envoi d'un seul tenant.
//
// Une coupure (réseau, mise en veille, redémarrage du serveur) ne perd donc que le paquet en
// cours. Le serveur ne lit toujours rien : il range des octets opaques et une empreinte scellée
// sous la clé du fichier (nom, taille, date), qui permet à l'appareil, et à lui seul, de
// reconnaître le fichier qu'on lui redonne après un rechargement.
//
// Une session sans nouvelles depuis JOURS_ENVOI est abandonnée : place et quota rendus.
import { createWriteStream, existsSync, linkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import {
  blobPath, reserveTransfer, completeTransfer, releaseTransfer, storageError, UPLOAD_LIMITS,
} from './attachment-storage.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS fichiers_envois (
    id           TEXT PRIMARY KEY,
    noeud_id     TEXT NOT NULL,
    transfer_id  TEXT NOT NULL UNIQUE,
    taille       INTEGER NOT NULL,
    recu         INTEGER NOT NULL DEFAULT 0,
    chiffrement  TEXT NOT NULL,
    empreinte    TEXT,
    empreinte_iv TEXT,
    auteur_id    INTEGER NOT NULL,
    cree_le      TEXT NOT NULL DEFAULT (datetime('now')),
    maj_le       TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_envois_noeud ON fichiers_envois (noeud_id);
  CREATE INDEX IF NOT EXISTS idx_fichiers_envois_auteur ON fichiers_envois (auteur_id);
`);

/** Un paquet ne dépasse pas cette taille (l'appareil en envoie de bien plus petits). */
export const PAQUET_MAX = 64 * 1024 * 1024;
/** Une session sans nouvelles depuis ce délai est abandonnée. */
export const JOURS_ENVOI = 1;
/**
 * Envois inachevés gardés par compte. Ils ne comptent pas dans la limite des téléversements
 * simultanés (un envoi en attente n'occupe pas le serveur), d'où ce plafond à part.
 */
export const ENVOIS_MAX = (() => {
  const n = Number(process.env.COMET_FICHIERS_ENVOIS_MAX);
  return Number.isSafeInteger(n) && n > 0 ? n : 10;
})();

const TAG = 16;
const nouvelId = () => randomBytes(16).toString('base64url');
/**
 * La taille d'un contenu chiffré par tranches de `tranche` octets est-elle possible ? Chaque
 * tranche porte 16 octets d'étiquette ; la dernière contient de 0 à `tranche` octets de clair.
 */
export function tailleChiffreePossible(taille, tranche) {
  if (!Number.isSafeInteger(taille) || taille < TAG) return false;
  const reste = taille % (tranche + TAG);
  return reste === 0 || reste >= TAG;
}

export const lireEnvoi = (id) => db.prepare('SELECT * FROM fichiers_envois WHERE id = ?').get(String(id));

export function vueEnvoi(e) {
  return {
    // Le sel n'est pas secret (il est gardé avec chaque version) : sans lui, l'appareil ne
    // saurait pas refaire, à l'identique, le chiffré d'un envoi qu'il reprend.
    id: e.id, noeud: e.noeud_id, taille: e.taille, recu: e.recu, chiffrement: JSON.parse(e.chiffrement),
    empreinte: e.empreinte || null, empreinteIv: e.empreinte_iv || null, creeLe: e.cree_le, majLe: e.maj_le,
  };
}

/** Ouvre une session : la place est réservée tout de suite (413, 429 ou 507 sinon). */
export function ouvrirEnvoi({ noeudId, auteurId, taille, chiffrement, empreinte = null, empreinteIv = null }) {
  const enAttente = db.prepare('SELECT COUNT(*) AS n FROM fichiers_envois WHERE auteur_id = ?').get(auteurId).n;
  if (enAttente >= ENVOIS_MAX) {
    throw storageError(429, 'Trop d’envois inachevés : terminez ou abandonnez-en un avant d’en commencer un autre');
  }
  const transferId = `fic-${randomUUID()}`;
  reserveTransfer(transferId, auteurId, taille, { reprenable: true });
  let partiel;
  try {
    partiel = `${blobPath(transferId)}.part`;
    writeFileSync(partiel, '', { flag: 'wx' });
  } catch (e) {
    releaseTransfer(transferId);
    throw e;
  }
  const id = nouvelId();
  try {
    db.prepare(`INSERT INTO fichiers_envois (id, noeud_id, transfer_id, taille, chiffrement, empreinte, empreinte_iv, auteur_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, noeudId, transferId, taille, chiffrement, empreinte, empreinteIv, auteurId);
  } catch (e) {
    try { unlinkSync(partiel); } catch {}
    releaseTransfer(transferId);
    throw e;
  }
  return lireEnvoi(id);
}

/** Abandonne une session : le fichier partiel est effacé, la place et le quota rendus. */
export function abandonnerEnvoi(envoi) {
  if (!envoi) return false;
  db.prepare('DELETE FROM fichiers_envois WHERE id = ?').run(envoi.id);
  try {
    const partiel = `${blobPath(envoi.transfer_id)}.part`;
    if (existsSync(partiel)) unlinkSync(partiel);
  } catch (e) {
    if (e.code !== 'volume_indisponible') console.error('[fichiers] abandon', envoi.id, e.message);
  }
  releaseTransfer(envoi.transfer_id); // disque absent : l'effacement attend son retour
  return true;
}

/** Abandonne les sessions des nœuds donnés (effacés pour de bon). */
export function abandonnerEnvoisDe(noeudIds) {
  if (!noeudIds.length) return 0;
  const envois = db.prepare(`SELECT * FROM fichiers_envois WHERE noeud_id IN (${noeudIds.map(() => '?').join(',')})`).all(...noeudIds);
  for (const e of envois) abandonnerEnvoi(e);
  return envois.length;
}

/** Ménage : les sessions sans nouvelles depuis JOURS_ENVOI. */
export function balayerEnvois() {
  const vieux = db.prepare('SELECT * FROM fichiers_envois WHERE maj_le <= datetime(\'now\', ?)').all(`-${JOURS_ENVOI} days`);
  for (const e of vieux) abandonnerEnvoi(e);
  return vieux.length;
}

// Un paquet à la fois par session : deux requêtes concurrentes écriraient au même endroit.
const enCours = new Set();

/**
 * Écrit un paquet à la position `debut`, qui doit être `recu`. Rend la session à jour.
 * `publier(envoi)` est appelé, dans une transaction, quand le contenu est complet ; il crée la
 * version. Un paquet interrompu ou refusé ramène le fichier partiel à `recu`.
 */
export async function ecrirePaquet(req, envoi, debut, publier) {
  if (enCours.has(envoi.id)) throw Object.assign(storageError(409, 'Un paquet de cet envoi est déjà en cours'), { code: 'occupe' });
  if (debut !== envoi.recu) throw Object.assign(storageError(409, 'Position d’envoi inattendue'), { code: 'position' });
  // La longueur est exigée : c'est elle qui dit qu'un paquet est arrivé entier.
  const budget = Number(req.get('Content-Length'));
  if (!Number.isSafeInteger(budget) || budget <= 0) throw storageError(411, 'Longueur du paquet requise');
  if (budget > Math.min(envoi.taille - envoi.recu, PAQUET_MAX)) throw storageError(413, 'Paquet trop grand pour cet envoi');
  enCours.add(envoi.id);
  const partiel = `${blobPath(envoi.transfer_id)}.part`;
  const controleur = new AbortController();
  const couper = () => controleur.abort(storageError(400, 'Paquet interrompu'));
  const delai = setTimeout(() => controleur.abort(storageError(408, 'Délai d’envoi dépassé')), UPLOAD_LIMITS.timeout);
  delai.unref();
  req.once('aborted', couper); req.once('error', couper);
  let ecrits = 0;
  let compteur;
  try {
    if (!existsSync(partiel)) throw storageError(410, 'Envoi perdu : recommencez-le');
    // Ce qui dépasse `recu` vient d'un paquet coupé (ou d'un arrêt brutal) : on le retire.
    truncateSync(partiel, envoi.recu);
    compteur = new Transform({
      transform(morceau, _enc, suite) {
        ecrits += morceau.length;
        suite(ecrits > budget ? storageError(413, 'Paquet trop grand pour cet envoi') : null, morceau);
      },
    });
    // `req` reste hors du pipeline, comme pour l'envoi d'un seul tenant : sur un refus, on
    // répond avant de fermer. `flush` : le paquet est sur le disque avant qu'on le dise reçu.
    req.pipe(compteur);
    await pipeline(compteur, createWriteStream(partiel, { flags: 'r+', start: envoi.recu, flush: true }), { signal: controleur.signal });
    controleur.signal.throwIfAborted();
    if (ecrits !== budget) throw storageError(400, 'Paquet incomplet');
    const recu = envoi.recu + ecrits;
    if (recu < envoi.taille) {
      db.prepare("UPDATE fichiers_envois SET recu = ?, maj_le = datetime('now') WHERE id = ?").run(recu, envoi.id);
      return { ...envoi, recu, termine: false };
    }
    // Complet : publier sans écraser, puis tout enregistrer d'un coup.
    const final = blobPath(envoi.transfer_id);
    linkSync(partiel, final);
    let resultat;
    db.exec('BEGIN IMMEDIATE');
    try {
      resultat = publier({ ...envoi, recu });
      completeTransfer(envoi.transfer_id, envoi.taille);
      db.prepare('DELETE FROM fichiers_envois WHERE id = ?').run(envoi.id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      try { unlinkSync(final); } catch {}
      throw e;
    }
    try { unlinkSync(partiel); } catch {}
    return { ...envoi, recu, termine: true, resultat };
  } catch (e) {
    try { if (existsSync(partiel)) truncateSync(partiel, envoi.recu); } catch {}
    if (compteur) req.unpipe(compteur);
    req.resume();
    throw controleur.signal.aborted ? controleur.signal.reason : e;
  } finally {
    clearTimeout(delai);
    if (compteur) req.unpipe(compteur);
    req.off('aborted', couper); req.off('error', couper);
    enCours.delete(envoi.id);
  }
}
