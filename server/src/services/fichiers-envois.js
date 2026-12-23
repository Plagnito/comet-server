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
  blobPath, reserveTransfer, completeTransfer, releaseTransfer, effacerInacheve, storageError, UPLOAD_LIMITS, limiteCompte, limiteTotale,
} from './attachment-storage.js';
import { tailleClaire, acces, auMoins } from './fichiers.js'; // import croisé : seulement appelé, jamais au chargement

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

// La version que l'appareil avait sous les yeux en commençant : si une autre l'a remplacée
// entre-temps, l'envoi est refusé (« conflit ») au lieu de la recouvrir sans un mot.
// NULL : l'appareil ne l'a pas dit (ancienne application), rien n'est vérifié ; 0 : aucune.
if (!db.prepare('PRAGMA table_info(fichiers_envois)').all().some((c) => c.name === 'version_base')) {
  db.exec('ALTER TABLE fichiers_envois ADD COLUMN version_base INTEGER');
}

// ── Formes acceptées ─────────────────────────────────────────────────────────
// Des chaînes opaques : le serveur n'en vérifie que la taille et l'alphabet.
export const opaque = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9+/=:_-]+$/.test(v);
export function lireChiffrement(brut) {
  let c;
  try { c = typeof brut === 'object' ? brut : JSON.parse(String(brut || '')); } catch { return null; }
  if (!c || c.v !== 1 || !opaque(c.sel, 64) || !Number.isSafeInteger(c.tranche)
    || c.tranche < 64 * 1024 || c.tranche > 16 * 1024 * 1024) return null;
  return JSON.stringify({ v: 1, sel: c.sel, tranche: c.tranche });
}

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

const tropDEnvois = () => Object.assign(storageError(429, 'Trop d’envois inachevés : terminez ou abandonnez-en un avant d’en commencer un autre'), { code: 'envois_max' });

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

/** Refuse (409 « conflit ») si la version courante n'est plus `base` (null : ne pas vérifier). */
export function verifierBase(noeudId, base) {
  if (base === null || base === undefined) return;
  const n = db.prepare('SELECT version_id FROM fichiers_noeuds WHERE id = ?').get(noeudId);
  const actuelle = Number(n?.version_id || 0);
  if (actuelle === Number(base)) return;
  const par = db.prepare(`SELECT u.id, u.email, u.display_name, u.distant_domaine FROM fichiers_versions v
    JOIN users u ON u.id = v.auteur_id WHERE v.id = ?`).get(actuelle) || null;
  throw Object.assign(storageError(409, 'Ce fichier a été modifié entre-temps'), { code: 'conflit', versionActuelle: actuelle, parUtilisateur: par });
}
const lireBase = (v) => {
  if (v === undefined || v === null) return null;
  if (!Number.isSafeInteger(v) || v < 0) throw storageError(400, 'Version de départ invalide');
  return v;
};

/** La personne a vu le conflit et veut envoyer quand même : l'envoi part de la version qu'elle a vue. */
export function changerBase(envoi, base) {
  const v = lireBase(base);
  db.prepare('UPDATE fichiers_envois SET version_base = ? WHERE id = ?').run(v, envoi.id);
  return { ...envoi, version_base: v };
}

/** Les envois inachevés de cette personne pour ce fichier. */
export const envoisDe = (auteurId, noeudId) => db.prepare('SELECT * FROM fichiers_envois WHERE auteur_id = ? AND noeud_id = ? ORDER BY cree_le').all(auteurId, noeudId);

/** Les envois inachevés de cette personne dans un dossier (ou à la racine, sans). */
export const envoisDans = (auteurId, dossier = null) => db.prepare(`SELECT e.* FROM fichiers_envois e JOIN fichiers_noeuds n ON n.id = e.noeud_id
  WHERE e.auteur_id = ? AND n.corbeille_le IS NULL AND n.parent_id IS ? ORDER BY e.cree_le`).all(auteurId, dossier);

/**
 * Ouvre un envoi à la demande d'un appareil (`b`, non vérifié). `compteId` : le compte dont la
 * place est prise, s'il n'est pas celui de l'auteur (membre d'un autre serveur).
 */
export function demanderEnvoi(noeud, auteurId, b, { compteId = auteurId } = {}) {
  if (noeud.type !== 'fichier') throw storageError(400, 'Un dossier n’a pas de contenu');
  const chiffrement = lireChiffrement(b?.chiffrement && typeof b.chiffrement === 'object' ? b.chiffrement : null);
  const taille = b?.taille;
  if (!chiffrement || !tailleChiffreePossible(taille, JSON.parse(chiffrement).tranche)) {
    throw storageError(400, 'Taille ou paramètres de chiffrement invalides');
  }
  // L'empreinte (nom, taille, date du fichier d'origine) est scellée par l'appareil : opaque ici.
  const avecEmpreinte = b.empreinte !== undefined && b.empreinte !== null;
  if (avecEmpreinte && !(opaque(b.empreinte, 4096) && opaque(b.empreinteIv, 64))) throw storageError(400, 'Empreinte mal formée');
  const versionBase = lireBase(b.versionBase);
  verifierBase(noeud.id, versionBase);
  if (compteId !== auteurId) menagerLaPlace(auteurId, compteId, taille);
  return ouvrirEnvoi({
    noeudId: noeud.id, auteurId, compteId, taille, chiffrement, versionBase,
    empreinte: avecEmpreinte ? b.empreinte : null, empreinteIv: avecEmpreinte ? b.empreinteIv : null,
  });
}

// Un envoi réserve sa place dès l'ouverture. Ceux d'un autre serveur, tous ses membres ensemble, n'en
// retiennent pas plus du quart de ce qui est libre (un seul fichier peut dépasser) : dix envois
// jamais commencés prendraient sinon tout le serveur.
function menagerLaPlace(auteurId, compteId, taille) {
  const retenu = db.prepare(`SELECT COALESCE(SUM(e.taille), 0) AS n FROM fichiers_envois e JOIN users u ON u.id = e.auteur_id
    WHERE u.distant_domaine = (SELECT distant_domaine FROM users WHERE id = ?)`).get(auteurId).n;
  if (!retenu) return;
  const pris = db.prepare('SELECT COALESCE(SUM(size), 0) AS tous, COALESCE(SUM(CASE WHEN sender_id = ? THEN size END), 0) AS siens FROM attachment_storage').get(compteId);
  const libre = Math.min(limiteTotale().octets - pris.tous, limiteCompte().octets - pris.siens) + retenu;
  if (retenu + taille > libre / 4) throw tropDEnvois();
}

const perdu = () => Object.assign(storageError(404, 'Envoi introuvable ou abandonné'), { code: 'envoi_perdu' });

/** Publie la version d'un envoi complet (appelé dans une transaction, par ecrirePaquet). */
export function publierVersion(noeudId, auteurId) {
  return (envoi) => {
    const n = db.prepare('SELECT id FROM fichiers_noeuds WHERE id = ? AND corbeille_le IS NULL').get(noeudId);
    // Le droit a pu être retiré, ou le fichier sorti du partage, pendant l'écriture du paquet.
    if (!n || !auMoins(acces(auteurId, noeudId)?.droit, 'ecriture')) throw storageError(404, 'Fichier introuvable');
    verifierBase(noeudId, envoi.version_base);
    const v = db.prepare('INSERT INTO fichiers_versions (noeud_id, transfer_id, taille, chiffrement, auteur_id) VALUES (?, ?, ?, ?, ?)')
      .run(noeudId, envoi.transfer_id, envoi.taille, envoi.chiffrement, auteurId);
    db.prepare("UPDATE fichiers_noeuds SET version_id = ?, maj_le = datetime('now') WHERE id = ?").run(v.lastInsertRowid, noeudId);
    return { versionId: Number(v.lastInsertRowid), taille: tailleClaire(envoi.taille, envoi.chiffrement) };
  };
}

/** Ouvre une session : la place est réservée tout de suite (413, 429 ou 507 sinon). */
export function ouvrirEnvoi({ noeudId, auteurId, compteId = auteurId, taille, chiffrement, empreinte = null, empreinteIv = null, versionBase = null }) {
  const enAttente = db.prepare('SELECT COUNT(*) AS n FROM fichiers_envois WHERE auteur_id = ?').get(auteurId).n;
  if (enAttente >= ENVOIS_MAX) {
    throw tropDEnvois();
  }
  const transferId = `fic-${randomUUID()}`;
  reserveTransfer(transferId, compteId, taille, { reprenable: true });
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
    db.prepare(`INSERT INTO fichiers_envois (id, noeud_id, transfer_id, taille, chiffrement, empreinte, empreinte_iv, auteur_id, version_base)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, noeudId, transferId, taille, chiffrement, empreinte, empreinteIv, auteurId, versionBase);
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

/** Un droit de modification retiré : les envois en cours de cette personne ne tiennent plus de place. */
export function abandonnerSansDroit(auteurId, peutEcrire) {
  for (const e of db.prepare('SELECT * FROM fichiers_envois WHERE auteur_id = ?').all(auteurId)) if (!peutEcrire(e.noeud_id)) abandonnerEnvoi(e);
}

/** Abandonne les sessions des nœuds donnés (effacés pour de bon). */
export function abandonnerEnvoisDe(noeudIds) {
  if (!noeudIds.length) return 0;
  const envois = db.prepare(`SELECT * FROM fichiers_envois WHERE noeud_id IN (${noeudIds.map(() => '?').join(',')})`).all(...noeudIds);
  for (const e of envois) abandonnerEnvoi(e);
  return envois.length;
}

/** Ménage : les sessions sans nouvelles depuis JOURS_ENVOI, et les places réservées dont la session a disparu. */
export function balayerEnvois() {
  const vieux = db.prepare('SELECT * FROM fichiers_envois WHERE maj_le <= datetime(\'now\', ?)').all(`-${JOURS_ENVOI} days`);
  // Un envoi venu d'un autre serveur et jamais commencé ne garde pas sa place une journée.
  vieux.push(...db.prepare(`SELECT e.* FROM fichiers_envois e JOIN users u ON u.id = e.auteur_id
    WHERE u.distant_domaine IS NOT NULL AND e.recu = 0 AND e.maj_le <= datetime('now', '-1 hour') AND e.maj_le > datetime('now', ?)`).all(`-${JOURS_ENVOI} days`));
  for (const e of vieux) abandonnerEnvoi(e);
  const perdus = db.prepare(`SELECT transfer_id AS id FROM attachment_storage s
    WHERE complete = 0 AND reprenable = 1 AND created_at <= datetime('now', ?)
      AND NOT EXISTS (SELECT 1 FROM fichiers_envois e WHERE e.transfer_id = s.transfer_id)`).all(`-${JOURS_ENVOI} days`);
  for (const { id } of perdus) effacerInacheve(id);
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
    if (!lireEnvoi(envoi.id)) throw perdu(); // abandonné, ou droit retiré, pendant l'écriture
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
    if (!controleur.signal.aborted && !e.status && !lireEnvoi(envoi.id)) throw perdu();
    throw controleur.signal.aborted ? controleur.signal.reason : e;
  } finally {
    clearTimeout(delai);
    if (compteur) req.unpipe(compteur);
    req.off('aborted', couper); req.off('error', couper);
    enCours.delete(envoi.id);
  }
}
