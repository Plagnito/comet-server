// Espace de fichiers chiffré (docs/stockage-et-fichiers.md, lot 2).
//
// Le serveur range des nœuds (dossiers et fichiers) dont il ne lit RIEN : le nom et le type
// sont scellés par l'appareil (`meta`), le contenu aussi (blob opaque, rangé sur les volumes
// du lot 1 comme une pièce jointe). Chaque nœud a sa clé, enveloppée :
//   - pour un nœud à la racine, par la clé publique de son propriétaire ;
//   - pour un nœud dans un dossier, par la clé de ce dossier ;
//   - pour un partage, par la clé publique du membre (table fichiers_partages).
// Le serveur ne sait donc que : qui possède quoi, qui a accès à quoi, l'arborescence, les
// tailles et les dates. C'est ce qui lui permet de dire non ; il ne peut pas lire.
//
// Pas de clé étrangère SQL ici : effacer un compte ne doit jamais échouer à cause de ses
// fichiers, ni les effacer sans rendre leurs blobs. Le ménage (balayerFichiers) s'en charge.
import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { db } from '../db.js';
import { blobPath, releaseTransfer, limiteOrganisation, usageOrganisation, limiteCompte, limiteTotale } from './attachment-storage.js';
import { abandonnerEnvoisDe, balayerEnvois } from './fichiers-envois.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS fichiers_noeuds (
    id              TEXT PRIMARY KEY,
    proprietaire_id INTEGER NOT NULL,
    parent_id       TEXT,
    type            TEXT NOT NULL CHECK (type IN ('dossier', 'fichier')),
    meta            TEXT NOT NULL,
    meta_iv         TEXT NOT NULL,
    cle             TEXT NOT NULL,
    version_id      INTEGER,
    corbeille_le    TEXT,
    cree_par        INTEGER,
    cree_le         TEXT NOT NULL DEFAULT (datetime('now')),
    maj_le          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_parent ON fichiers_noeuds (parent_id);
  CREATE INDEX IF NOT EXISTS idx_fichiers_proprietaire ON fichiers_noeuds (proprietaire_id, parent_id);
  CREATE TABLE IF NOT EXISTS fichiers_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    noeud_id    TEXT NOT NULL,
    transfer_id TEXT NOT NULL UNIQUE,
    taille      INTEGER NOT NULL,
    chiffrement TEXT NOT NULL,
    auteur_id   INTEGER,
    cree_le     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_versions_noeud ON fichiers_versions (noeud_id);
  CREATE TABLE IF NOT EXISTS fichiers_partages (
    noeud_id  TEXT NOT NULL,
    membre_id INTEGER NOT NULL,
    droit     TEXT NOT NULL CHECK (droit IN ('lecture', 'ecriture')),
    cle       TEXT NOT NULL,
    par_id    INTEGER,
    cree_le   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (noeud_id, membre_id)
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_partages_membre ON fichiers_partages (membre_id);
  -- Liens de partage (docs/stockage-et-fichiers.md, L3) : qui a le lien lit l'élément et ce
  -- qu'il contient. La clé de l'élément est enveloppée sous une clé de lien que le serveur ne
  -- voit jamais : elle voyage dans le fragment de l'adresse (#…), que le navigateur n'envoie pas.
  CREATE TABLE IF NOT EXISTS fichiers_liens (
    id        TEXT PRIMARY KEY,
    noeud_id  TEXT NOT NULL,
    cle       TEXT NOT NULL,
    cree_par  INTEGER,
    expire_le TEXT,
    cree_le   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_liens_noeud ON fichiers_liens (noeud_id);
`);

// Mot de passe d'un lien et compteur de téléchargements (ajoutés après la création de la table).
//   mdp_sel, mdp_iter : de quoi refaire la dérivation PBKDF2 sur l'appareil qui ouvre le lien ;
//   mdp_preuve       : SHA-256 de la preuve que l'appareil en tire (jamais le mot de passe) ;
//   telechargements  : SANS valeur par défaut, exprès : NULL = lien créé avant le compteur
//                      (on ne sait pas), 0 posé à la création des liens suivants.
for (const [col, type] of [['mdp_sel', 'TEXT'], ['mdp_iter', 'INTEGER'], ['mdp_preuve', 'TEXT'], ['telechargements', 'INTEGER']]) {
  if (!db.prepare('PRAGMA table_info(fichiers_liens)').all().some((c) => c.name === col)) {
    db.exec(`ALTER TABLE fichiers_liens ADD COLUMN ${col} ${type}`);
  }
}

function reglage(nom, defaut, minimum) {
  const v = process.env[nom] === undefined ? defaut : Number(process.env[nom]);
  if (!Number.isSafeInteger(v) || v < minimum) throw new Error(`${nom}: entier >= ${minimum} requis`);
  return v;
}
export const LIMITES_FICHIERS = {
  versions: reglage('COMET_FICHIERS_VERSIONS', 10, 1),           // versions gardées par fichier
  corbeilleJours: reglage('COMET_FICHIERS_CORBEILLE_JOURS', 30, 1), // avant l'effacement définitif
  noeuds: reglage('COMET_FICHIERS_MAX_NOEUDS', 100000, 1),        // par propriétaire
  profondeur: 32,
};

export const nouvelId = () => randomBytes(16).toString('base64url');
export const idValide = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id);

const RANG = { lecture: 1, ecriture: 2, proprietaire: 3 };
export const auMoins = (droit, requis) => (RANG[droit] || 0) >= RANG[requis];

/** Le nœud et ses ancêtres, du nœud vers la racine. */
export function ancetres(id) {
  return db.prepare(`WITH RECURSIVE a (id, parent_id, proprietaire_id, corbeille_le, profondeur) AS (
      SELECT id, parent_id, proprietaire_id, corbeille_le, 0 FROM fichiers_noeuds WHERE id = ?
      UNION ALL
      SELECT n.id, n.parent_id, n.proprietaire_id, n.corbeille_le, a.profondeur + 1
        FROM fichiers_noeuds n JOIN a ON n.id = a.parent_id WHERE a.profondeur < 64)
    SELECT * FROM a ORDER BY profondeur`).all(id);
}

/** Les identifiants du nœud et de tout ce qu'il contient. */
export function descendants(id) {
  return db.prepare(`WITH RECURSIVE d (id, profondeur) AS (
      SELECT id, 0 FROM fichiers_noeuds WHERE id = ?
      UNION ALL
      SELECT n.id, d.profondeur + 1 FROM fichiers_noeuds n JOIN d ON n.parent_id = d.id WHERE d.profondeur < 64)
    SELECT id FROM d`).all(id).map((r) => r.id);
}

/**
 * Ce que `userId` peut faire sur le nœud : { droit, dansCorbeille, noeud } ou null.
 * Le propriétaire voit aussi ce qui est à la corbeille ; un membre, non : pour lui, un
 * fichier jeté n'existe plus.
 */
export function acces(userId, id) {
  if (!idValide(id)) return null;
  const chaine = ancetres(id);
  if (!chaine.length) return null;
  const noeud = db.prepare('SELECT * FROM fichiers_noeuds WHERE id = ?').get(id);
  const dansCorbeille = chaine.some((n) => n.corbeille_le);
  if (chaine[0].proprietaire_id === userId) return { droit: 'proprietaire', dansCorbeille, noeud };
  if (dansCorbeille) return null;
  const ids = chaine.map((n) => n.id);
  const partages = db.prepare(`SELECT droit FROM fichiers_partages WHERE membre_id = ? AND noeud_id IN (${ids.map(() => '?').join(',')})`)
    .all(userId, ...ids);
  if (!partages.length) return null;
  const droit = partages.some((p) => p.droit === 'ecriture') ? 'ecriture' : 'lecture';
  return { droit, dansCorbeille, noeud };
}

/**
 * Taille du fichier d'origine : chaque tranche chiffrée porte 16 octets d'étiquette. Le
 * serveur la connaissait déjà à 16 octets près ; la rendre exacte n'apprend rien de plus.
 */
export function tailleClaire(chiffre, chiffrement) {
  if (chiffre === null || chiffre === undefined) return null;
  let tranche;
  try { tranche = JSON.parse(chiffrement).tranche; } catch { return chiffre; }
  if (!Number.isSafeInteger(tranche) || tranche <= 0) return chiffre;
  return Math.max(0, chiffre - 16 * Math.max(1, Math.ceil(chiffre / (tranche + 16))));
}

/**
 * Le lien de partage, s'il sert encore : ni expiré, ni retiré, élément toujours là, hors de
 * la corbeille, propriétaire toujours inscrit. Rend { lien, noeud } ou null.
 */
// Un nœud tel que l'appareil le reçoit (tout est opaque pour le serveur, sauf la forme).
export const AVEC_TAILLE = `SELECT n.*, v.taille AS taille, v.chiffrement AS chiffrement,
  (SELECT COUNT(*) FROM fichiers_partages p WHERE p.noeud_id = n.id) AS nb_partages
  FROM fichiers_noeuds n LEFT JOIN fichiers_versions v ON v.id = n.version_id`;

export function vue(n, extra = {}) {
  return {
    id: n.id, parent: n.parent_id, type: n.type, meta: n.meta, metaIv: n.meta_iv, cle: n.cle,
    taille: tailleClaire(n.taille, n.chiffrement), versionId: n.version_id ?? null, partages: n.nb_partages ?? 0,
    creeLe: n.cree_le, majLe: n.maj_le, corbeilleLe: n.corbeille_le || null, ...extra,
  };
}
export function lienValide(id) {
  if (!idValide(id)) return null;
  const lien = db.prepare("SELECT * FROM fichiers_liens WHERE id = ? AND (expire_le IS NULL OR expire_le > datetime('now'))").get(id);
  if (!lien) return null;
  const chaine = ancetres(lien.noeud_id);
  if (!chaine.length || chaine.some((n) => n.corbeille_le)) return null;
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(chaine[0].proprietaire_id)) return null;
  return { lien, noeud: db.prepare('SELECT * FROM fichiers_noeuds WHERE id = ?').get(lien.noeud_id) };
}

/** `id` est-il l'élément du lien ou quelque chose qu'il contient (hors corbeille) ? */
export function sousLien(lien, id) {
  if (!idValide(id)) return false;
  const chaine = ancetres(id);
  const i = chaine.findIndex((n) => n.id === lien.noeud_id);
  return i >= 0 && !chaine.slice(0, i + 1).some((n) => n.corbeille_le);
}

/** Profondeur du nœud (0 = racine). */
export const profondeur = (id) => ancetres(id).length - 1;

/** Un blob rendu aux volumes : effacé, puis son quota rendu (ou plus tard si le disque est absent). */
function effacerBlob(transferId) {
  try {
    const chemin = blobPath(transferId);
    if (existsSync(chemin)) unlinkSync(chemin);
  } catch (e) {
    if (e.code !== 'volume_indisponible') { console.error('[fichiers] effacement', transferId, e.message); return; }
  }
  releaseTransfer(transferId); // disque absent : l'effacement attend son retour
}

/** Efface une version (jamais la version courante de son fichier : à l'appelant d'y veiller). */
export function effacerVersion(version) {
  db.prepare('DELETE FROM fichiers_versions WHERE id = ?').run(version.id);
  effacerBlob(version.transfer_id);
}

/** Efface définitivement un nœud et tout ce qu'il contient, blobs compris. Rend le nombre de nœuds. */
export function purgerArbre(id) {
  const ids = descendants(id);
  if (!ids.length) return 0;
  const marques = ids.map(() => '?').join(',');
  const versions = db.prepare(`SELECT id, transfer_id FROM fichiers_versions WHERE noeud_id IN (${marques})`).all(...ids);
  abandonnerEnvoisDe(ids); // un envoi en cours vers un fichier effacé rend sa place
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM fichiers_partages WHERE noeud_id IN (${marques})`).run(...ids);
    db.prepare(`DELETE FROM fichiers_liens WHERE noeud_id IN (${marques})`).run(...ids);
    db.prepare(`DELETE FROM fichiers_versions WHERE noeud_id IN (${marques})`).run(...ids);
    db.prepare(`DELETE FROM fichiers_noeuds WHERE id IN (${marques})`).run(...ids);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  // Les blobs après la base : un blob orphelin se rattrape (quota compté), une entrée qui
  // désigne un blob effacé, non.
  for (const v of versions) effacerBlob(v.transfer_id);
  return ids.length;
}

/** Garde au plus LIMITES_FICHIERS.versions versions, la courante toujours comprise. */
export function elaguerVersions(noeudId) {
  const n = db.prepare('SELECT version_id FROM fichiers_noeuds WHERE id = ?').get(noeudId);
  if (!n) return 0;
  const trop = db.prepare(`SELECT id, transfer_id FROM fichiers_versions WHERE noeud_id = ? AND id != ?
    ORDER BY id DESC LIMIT -1 OFFSET ?`).all(noeudId, n.version_id ?? -1, LIMITES_FICHIERS.versions - 1);
  for (const v of trop) effacerVersion(v);
  return trop.length;
}

/** Octets comptés pour ce compte (fichiers et pièces jointes : le même quota). */
export function quota(userId) {
  const total = db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM attachment_storage WHERE sender_id = ?').get(userId).s;
  const fichiers = db.prepare(`SELECT COALESCE(SUM(s.size), 0) AS s FROM fichiers_versions v
    JOIN attachment_storage s ON s.transfer_id = v.transfer_id WHERE s.sender_id = ?`).get(userId).s;
  // La place d'un compte ne dépasse jamais celle du serveur entier.
  const out = { utilise: total, fichiers, limite: Math.min(limiteCompte().octets, limiteTotale().octets) };
  // Le plafond commun de l'organisation, s'il y en a un : c'est souvent lui qui coince le
  // premier, et un refus sans l'avoir vu venir ne s'explique pas.
  const membre = db.prepare('SELECT org_id, org_name FROM users WHERE id = ?').get(userId);
  if (membre?.org_id != null) {
    const plafond = limiteOrganisation(membre.org_id).octets;
    if (plafond > 0) out.organisation = { nom: membre.org_name || null, utilise: usageOrganisation(membre.org_id), limite: plafond };
  }
  return out;
}

/**
 * Ménage périodique : corbeille trop ancienne, fichiers dont l'envoi n'a jamais abouti,
 * nœuds d'un compte effacé, partages vers un compte effacé.
 */
export function balayerFichiers() {
  let n = 0;
  balayerEnvois(); // d'abord : un fichier dont l'envoi est abandonné redevient « jamais terminé »
  const vieux = db.prepare(`SELECT id FROM fichiers_noeuds WHERE corbeille_le IS NOT NULL
    AND corbeille_le <= datetime('now', ?)`).all(`-${LIMITES_FICHIERS.corbeilleJours} days`);
  const sansContenu = db.prepare(`SELECT id FROM fichiers_noeuds n WHERE type = 'fichier' AND version_id IS NULL
    AND cree_le <= datetime('now', '-1 day')
    AND NOT EXISTS (SELECT 1 FROM fichiers_versions v WHERE v.noeud_id = n.id)
    AND NOT EXISTS (SELECT 1 FROM fichiers_envois e WHERE e.noeud_id = n.id)`).all();
  const orphelins = db.prepare(`SELECT id FROM fichiers_noeuds n WHERE parent_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = n.proprietaire_id)`).all();
  for (const { id } of [...vieux, ...sansContenu, ...orphelins]) {
    try { n += purgerArbre(id); } catch (e) { console.error('[fichiers] ménage', id, e.message); }
  }
  db.prepare('DELETE FROM fichiers_partages WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = membre_id)').run();
  db.prepare("DELETE FROM fichiers_liens WHERE expire_le IS NOT NULL AND expire_le <= datetime('now')").run();
  return n;
}
