import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readdirSync, statSync, existsSync, unlinkSync } from 'node:fs';
import { db, dbPath } from '../db.js';
import { creerVolumes, volumeIndisponible } from './volumes.js';
import { creerCourrierLent } from './courrier-lent.js';

// Conserver le répertoire historique, même si la DB utilise COMET_DATA_DIR.
// Un déplacement du stockage exige un réglage explicite et une migration des fichiers.
export const BLOB_DIR = process.env.COMET_ATTACHMENTS_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'attachments');
mkdirSync(BLOB_DIR, { recursive: true });

function setting(name, fallback, minimum = 1) {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name}: entier >= ${minimum} requis`);
  return value;
}

// `user` et `total` valent null quand la variable n'est pas posée : la place vient alors des
// réglages de l'administration (disques, place par compte), voir limiteTotale/limiteCompte.
// Un défaut figé ici (5 Go par compte) affichait « 5 Go » à un propriétaire qui avait réglé
// son disque à 20 Go dans l'administration (carnet n° 64).
const settingOuNull = (name, minimum = 1) => (process.env[name] === undefined ? null : setting(name, 0, minimum));
export const TOTAL_PAR_DEFAUT = 20 * 1024 ** 3;

export const UPLOAD_LIMITS = {
  file: setting('COMET_UPLOAD_MAX_BYTES', 1024 ** 3),
  user: settingOuNull('COMET_UPLOAD_USER_QUOTA_BYTES'),
  // Plafond commun aux membres d'une organisation, quand l'administrateur n'en a pas réglé un
  // pour elle. 0 = aucun plafond commun : sans réglage, rien ne change pour un serveur existant.
  org: setting('COMET_UPLOAD_ORG_QUOTA_BYTES', 0, 0),
  total: settingOuNull('COMET_UPLOAD_TOTAL_QUOTA_BYTES'),
  timeout: setting('COMET_UPLOAD_TIMEOUT_MS', 10 * 60_000),
  activeUser: setting('COMET_UPLOAD_MAX_ACTIVE_PER_USER', 2),
  activeTotal: setting('COMET_UPLOAD_MAX_ACTIVE_TOTAL', 8),
  free: setting('COMET_UPLOAD_MIN_FREE_BYTES', 256 * 1024 ** 2, 0),
};

export const validTransferId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
export function storageError(status, message) { return Object.assign(new Error(message), { status }); }
// Les fichiers vivent sur un des volumes de stockage (services/volumes.js) ; sans
// réglage, le seul volume est BLOB_DIR. Lève 503 si le disque du fichier est absent.
export function blobPath(id) {
  if (!validTransferId(id)) throw storageError(400, 'Identifiant de transfert invalide');
  return volumes.chemin(id, '.bin');
}
export function torrentPath(id) {
  if (!validTransferId(id)) throw storageError(400, 'Identifiant de transfert invalide');
  return volumes.chemin(id, '.torrent');
}
// Une lecture compte pour le déplacement vers les disques lents.
export function touchTransfer(id) { volumes.toucher(id); }

// Réservations persistantes communes aux deux routes. BEGIN IMMEDIATE protège
// aussi les admissions concurrentes de plusieurs processus sur la même base.
db.exec(`CREATE TABLE IF NOT EXISTS attachment_storage (
  transfer_id TEXT PRIMARY KEY,
  sender_id INTEGER,
  size INTEGER NOT NULL CHECK(size >= 0),
  complete INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Une réservation « reprenable » (envoi de fichier par paquets, gardé jusqu'à un jour pour
// être repris) n'est pas un téléversement EN COURS : elle ne compte pas dans la limite des
// envois simultanés (sinon deux envois interrompus bloqueraient le compte une journée), mais
// sa place compte dans le quota comme les autres. Les lignes d'avant sont toutes à 0 : aucune
// n'était reprenable.
if (!db.prepare('PRAGMA table_info(attachment_storage)').all().some((c) => c.name === 'reprenable')) {
  db.exec('ALTER TABLE attachment_storage ADD COLUMN reprenable INTEGER NOT NULL DEFAULT 0');
}

// ── Quota par organisation ──────────────────────────────────────────────────
// Chaque compte a son quota ; une organisation peut EN PLUS avoir un plafond commun à tous ses
// membres (une entreprise qui ne doit pas occuper plus de 50 Go à elle seule, quel que soit
// son nombre de comptes). Le compte se fait sur l'appartenance ACTUELLE (users.org_id) : un
// membre qui quitte l'organisation emporte sa place avec lui, un nouveau l'apporte. Aucune
// ligne = le défaut du serveur (COMET_UPLOAD_ORG_QUOTA_BYTES) ; une ligne à 0 = pas de plafond
// pour cette organisation même si le défaut en a un.
db.exec(`CREATE TABLE IF NOT EXISTS org_quota (
  org_id INTEGER PRIMARY KEY,
  octets INTEGER NOT NULL CHECK(octets >= 0),
  regle_le TEXT NOT NULL DEFAULT (datetime('now'))
)`);

/** Le plafond commun d'une organisation, en octets (0 = aucun) et d'où il vient. */
export function limiteOrganisation(orgId) {
  const ligne = orgId == null ? null : db.prepare('SELECT octets FROM org_quota WHERE org_id = ?').get(Number(orgId));
  return ligne ? { octets: Number(ligne.octets), parDefaut: false } : { octets: UPLOAD_LIMITS.org, parDefaut: true };
}
/** Ce qu'occupent les fichiers et pièces jointes des membres actuels d'une organisation. */
export function usageOrganisation(orgId) {
  return Number(db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM attachment_storage
    WHERE sender_id IN (SELECT id FROM users WHERE org_id = ?)`).get(Number(orgId)).n);
}
/** Régler (octets >= 0) ou rendre au défaut du serveur (null) le plafond d'une organisation. */
export function reglerLimiteOrganisation(orgId, octets) {
  if (!Number.isSafeInteger(Number(orgId))) throw storageError(400, 'Organisation invalide');
  if (octets === null) { db.prepare('DELETE FROM org_quota WHERE org_id = ?').run(Number(orgId)); return limiteOrganisation(orgId); }
  if (!Number.isSafeInteger(octets) || octets < 0) throw storageError(400, 'Plafond invalide');
  db.prepare(`INSERT INTO org_quota (org_id, octets) VALUES (?, ?)
    ON CONFLICT(org_id) DO UPDATE SET octets = excluded.octets, regle_le = datetime('now')`).run(Number(orgId), octets);
  return limiteOrganisation(orgId);
}

export const volumes = creerVolumes({
  db,
  principal: BLOB_DIR,
  fichier: process.env.COMET_VOLUMES_FILE || join(dirname(dbPath), 'volumes.json'),
  environnement: process.env.COMET_VOLUMES,
  libreMin: UPLOAD_LIMITS.free,
});

// ── Place du serveur et place de chaque compte ──────────────────────────────
// Place du serveur : la variable COMET_UPLOAD_TOTAL_QUOTA_BYTES si elle est posée ; sinon la
// somme des places réglées pour les disques dans l'administration, quand chacun en a une ;
// sinon 20 Go. Place d'un compte : la variable COMET_UPLOAD_USER_QUOTA_BYTES si elle est
// posée ; sinon celle réglée dans l'administration ; sinon toute la place du serveur.
db.exec(`CREATE TABLE IF NOT EXISTS stockage_reglages (
  cle TEXT PRIMARY KEY,
  octets INTEGER NOT NULL CHECK(octets >= 0),
  regle_le TEXT NOT NULL DEFAULT (datetime('now'))
)`);

/** La place de tout le serveur pour les fichiers et pièces jointes, et d'où elle vient. */
export function limiteTotale() {
  if (UPLOAD_LIMITS.total != null) return { octets: UPLOAD_LIMITS.total, source: 'environnement' };
  const vols = volumes.etat().volumes;
  if (vols.length && vols.every((v) => v.place > 0)) return { octets: vols.reduce((n, v) => n + v.place, 0), source: 'disques' };
  return { octets: TOTAL_PAR_DEFAUT, source: 'defaut' };
}

/** La place d'un compte, et d'où elle vient (environnement, administration ou serveur). */
export function limiteCompte() {
  if (UPLOAD_LIMITS.user != null) return { octets: UPLOAD_LIMITS.user, source: 'environnement' };
  const ligne = db.prepare("SELECT octets FROM stockage_reglages WHERE cle = 'par_compte'").get();
  if (ligne && Number(ligne.octets) > 0) return { octets: Number(ligne.octets), source: 'administration' };
  return { octets: limiteTotale().octets, source: 'serveur' };
}

/** Régler (octets > 0) ou retirer (null) la place de chaque compte. */
export function reglerLimiteCompte(octets) {
  if (UPLOAD_LIMITS.user != null) throw Object.assign(storageError(409, 'La place par compte est fixée par la variable COMET_UPLOAD_USER_QUOTA_BYTES : modifiez-la sur le serveur'), { code: 'quota_environnement' });
  if (octets === null) { db.prepare("DELETE FROM stockage_reglages WHERE cle = 'par_compte'").run(); return limiteCompte(); }
  if (!Number.isSafeInteger(octets) || octets <= 0) throw storageError(400, 'Place invalide');
  db.prepare(`INSERT INTO stockage_reglages (cle, octets) VALUES ('par_compte', ?)
    ON CONFLICT(cle) DO UPDATE SET octets = excluded.octets, regle_le = datetime('now')`).run(octets);
  return limiteCompte();
}

// L6 : le contenu du vieux courrier sur les volumes lents (désactivé tant que
// `courrierApresJours` vaut 0). Créé ICI pour que la lecture de l'archive soit branchée dès
// que le serveur démarre, avant toute requête sur la boîte.
export const courrierLent = creerCourrierLent({ volumes });

// Les blobs historiques (dont le propriétaire E2EE est inconnu) et les anciens
// .part orphelins comptent dans le quota global. Ne jamais inventer un auteur.
for (const entry of readdirSync(BLOB_DIR, { withFileTypes: true })) {
  if (!entry.isFile() || !/\.(bin|part)$/.test(entry.name)) continue;
  const match = /^([A-Za-z0-9_-]{1,128})\.bin$/.exec(entry.name);
  const part = /^([A-Za-z0-9_-]{1,128})\.bin\.part$/.exec(entry.name);
  if (part && db.prepare('SELECT 1 FROM attachment_storage WHERE transfer_id = ? AND complete = 0').get(part[1])) continue;
  const id = match?.[1] || `orphan:${entry.name}`;
  const largeExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='large_transfers'").get();
  const owner = match && largeExists ? db.prepare('SELECT sender_id FROM large_transfers WHERE transfer_id = ?').get(id)?.sender_id : null;
  db.prepare('INSERT OR IGNORE INTO attachment_storage (transfer_id, sender_id, size, complete) VALUES (?, ?, ?, 1)')
    .run(id, owner ?? null, statSync(join(BLOB_DIR, entry.name)).size);
}

// Les téléversements d'un seul tenant que CE processus est en train de recevoir.
const vivants = new Set();
const MARGE_MORT = 10 * 60_000;

export function reserveTransfer(id, senderId, size, { reprenable = false } = {}) {
  if (!validTransferId(id)) throw storageError(400, 'Identifiant de transfert invalide'); // avant tout accès disque
  if (!Number.isSafeInteger(size) || size <= 0) throw storageError(400, 'Taille invalide');
  if (size > UPLOAD_LIMITS.file) throw storageError(413, 'Fichier trop volumineux');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM attachment_storage WHERE transfer_id = ?').get(id)
      || db.prepare('SELECT 1 FROM attachments WHERE transfer_id = ?').get(id)
      || db.prepare('SELECT 1 FROM large_transfers WHERE transfer_id = ?').get(id)
      || db.prepare('SELECT 1 FROM blob_volume WHERE transfer_id = ?').get(id)
      || existsSync(join(BLOB_DIR, `${id}.bin`)) || existsSync(join(BLOB_DIR, `${id}.bin.part`)) || existsSync(join(BLOB_DIR, `${id}.torrent`))) {
      throw storageError(409, 'Identifiant de transfert déjà utilisé');
    }
    const usage = db.prepare(`SELECT COALESCE(SUM(size), 0) AS total,
      COALESCE(SUM(CASE WHEN sender_id = ? THEN size ELSE 0 END), 0) AS owner,
      COALESCE(SUM(CASE WHEN complete = 0 AND reprenable = 0 THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN complete = 0 AND reprenable = 0 AND sender_id = ? THEN 1 ELSE 0 END), 0) AS owner_active,
      COALESCE(SUM(CASE WHEN complete = 0 THEN size ELSE 0 END), 0) AS reserved
      FROM attachment_storage`).get(senderId, senderId);
    // Un envoi reprenable a son propre plafond (tenu par l'appelant), pas celui-ci.
    if (!reprenable && (usage.active >= UPLOAD_LIMITS.activeTotal || usage.owner_active >= UPLOAD_LIMITS.activeUser)) {
      throw storageError(429, 'Trop de téléversements simultanés');
    }
    // Quand chaque disque a sa place réglée, c'est volumes.choisir (plus bas) qui refuse, en 507,
    // ce qui dépasserait : la place du serveur n'est alors que leur somme, la compter ici aussi
    // ferait répondre « quota » à ce qui est un disque plein.
    const total = limiteTotale(); const compte = limiteCompte();
    const parDisques = total.source === 'disques';
    if ((!(parDisques && compte.source === 'serveur') && size > compte.octets - usage.owner) || (!parDisques && size > total.octets - usage.total)) {
      throw storageError(413, 'Quota de stockage dépassé');
    }
    // Dans la même transaction que la réservation : deux membres qui envoient en même temps
    // ne peuvent pas dépasser le plafond commun à eux deux.
    const orgId = senderId == null ? null : db.prepare('SELECT org_id FROM users WHERE id = ?').get(senderId)?.org_id;
    if (orgId != null) {
      const plafond = limiteOrganisation(orgId).octets;
      if (plafond > 0 && size > plafond - usageOrganisation(orgId)) {
        throw Object.assign(storageError(413, 'Le stockage de votre organisation est plein : demandez à un administrateur d’augmenter sa place ou faites du ménage.'), { code: 'quota_organisation' });
      }
    }
    // Premier volume rapide qui a la place (puis les lents) : espace libre du disque,
    // réservations en cours et place allouée au volume.
    const cible = volumes.choisir(size);
    if (!cible) throw storageError(507, 'Espace disque disponible insuffisant');
    const surCible = (ext) => existsSync(join(cible.chemin, `${id}${ext}`));
    if (surCible('.bin') || surCible('.bin.part') || surCible('.torrent')) throw storageError(409, 'Identifiant de transfert déjà utilisé');
    db.prepare('INSERT INTO attachment_storage (transfer_id, sender_id, size, reprenable) VALUES (?, ?, ?, ?)').run(id, senderId, size, reprenable ? 1 : 0);
    if (cible.id !== 'principal') volumes.assigner(id, cible.id);
    db.exec('COMMIT');
    if (!reprenable) vivants.add(id);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function completeTransfer(id, size) {
  vivants.delete(id);
  db.prepare('UPDATE attachment_storage SET size = ?, complete = 1 WHERE transfer_id = ?').run(size, id);
}
export function releaseTransfer(id) {
  vivants.delete(id);
  let chemins;
  try { chemins = [blobPath(id), `${blobPath(id)}.part`, torrentPath(id)]; } catch (error) {
    // Disque absent : effacer quand il reviendra ; d'ici là le quota reste consommé.
    if (error.code === 'volume_indisponible') { volumes.effacerPlusTard(id); return; }
    throw error;
  }
  // Un échec d'effacement ne doit jamais rendre le quota à nouveau disponible.
  if (chemins.some((chemin) => existsSync(chemin))) return;
  // Un ID publié reste consommé, même après purge : les anciens liens de
  // capacité ne doivent pas pouvoir désigner le nouveau fichier d'un tiers.
  db.prepare('DELETE FROM attachment_storage WHERE transfer_id = ? AND complete = 0').run(id);
  db.prepare('UPDATE attachment_storage SET size = 0 WHERE transfer_id = ? AND complete = 1').run(id);
  volumes.oublier(id);
}

/** Efface les fichiers d'un transfert JAMAIS publié, puis rend sa place. */
export function effacerInacheve(id) {
  try {
    for (const chemin of [`${blobPath(id)}.part`, blobPath(id), torrentPath(id)]) {
      try { unlinkSync(chemin); } catch (e) { if (e.code !== 'ENOENT') console.error('[volumes] envoi interrompu', id, e.message); }
    }
  } catch (e) { if (e.code !== 'volume_indisponible') throw e; } // disque absent : releaseTransfer s'en souvient
  releaseTransfer(id);
}

/**
 * Un arrêt du serveur en plein téléversement laisse sa réservation : sans ce ménage, la place
 * resterait prise et l'envoi compterait à jamais parmi ceux « en cours » du compte. La publication
 * et `complete = 1` s'écrivent dans la même transaction : une ligne à 0 n'a donc jamais été
 * publiée. L'âge protège les envois d'un autre processus sur la même base, qui expirent d'eux-mêmes.
 */
export function libererTransfertsMorts() {
  const secondes = Math.ceil((UPLOAD_LIMITS.timeout + MARGE_MORT) / 1000);
  const morts = db.prepare(`SELECT transfer_id AS id FROM attachment_storage s
    WHERE complete = 0 AND reprenable = 0 AND created_at <= datetime('now', ?)
      AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.transfer_id = s.transfer_id)
      AND NOT EXISTS (SELECT 1 FROM large_transfers l WHERE l.transfer_id = s.transfer_id)`)
    .all(`-${secondes} seconds`).filter(({ id }) => !vivants.has(id));
  for (const { id } of morts) effacerInacheve(id);
  return morts.length;
}

// Tâche de fond : effacements en attente sur les volumes revenus, puis déplacement vers
// les disques lents de ce qui n'a pas été lu depuis longtemps.
export async function maintenirVolumes() {
  const liberes = volumes.effacerEnAttente((id) => releaseTransfer(id));
  const rapport = volumes.config.apresJours > 0 ? await volumes.hierarchiser() : { deplaces: 0, octets: 0, echecs: [], sansPlace: 0 };
  // Le courrier ensuite, par lots : un passage ne tient jamais la base longtemps.
  let courrier = { deplaces: 0, octets: 0, changes: 0, echecs: [] };
  if (volumes.config.courrierApresJours > 0) {
    for (let i = 0; i < 25; i++) {
      const r = courrierLent.deplacer();
      courrier = { deplaces: courrier.deplaces + r.deplaces, octets: courrier.octets + r.octets, changes: courrier.changes + r.changes,
        echecs: [...courrier.echecs, ...r.echecs], raison: r.raison };
      if (!r.deplaces || r.echecs.length) break;
      await new Promise((ok) => setImmediate(ok));
    }
  }
  const nettoyage = courrierLent.nettoyer();
  return { ...rapport, liberes, courrier, courrierNettoye: nettoyage.effaces };
}
export { volumeIndisponible };
