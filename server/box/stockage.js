/**
 * Stockage externe de la box : clé USB, disque dur, carte SD supplémentaire.
 *
 * Deux usages, au choix de l'utilisateur :
 *
 *   1. **Sauvegarde.** Une copie de la base de la box, chiffrée POUR LE PROPRIÉTAIRE (sa
 *      clé publique RSA, la même que celle qui chiffre son courrier). Ni la box ni quiconque
 *      trouve la clé USB ne peut l'ouvrir : seul un appareil du propriétaire déverrouillé le
 *      peut. Une sauvegarde automatique par jour, les 7 dernières gardées.
 *
 *   2. **Emplacement des données.** Toute la base de la box vit sur le support externe
 *      (plus de place qu'une carte SD, utile pour une entreprise). La box refuse ensuite de
 *      démarrer si le support manque, plutôt que de repartir d'une base vide en silence.
 *
 * Les clés de la box (canal chiffré, secret local) restent sur la box elle-même, jamais sur
 * le support : une clé USB perdue ne permet pas de se faire passer pour la box.
 *
 * ⚠️ Ce que la base contient, en clair : les métadonnées de la boîte (expéditeurs, dates,
 * dossiers). Le contenu des messages y est chiffré de bout en bout. Une base placée sur une
 * clé USB perdue livre donc les métadonnées ; une SAUVEGARDE perdue, elle, ne livre rien.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { platform } from 'node:os';

const subtle = globalThis.crypto.subtle;
const b64 = (u8) => Buffer.from(u8).toString('base64');

export const SAUVEGARDES_GARDEES = 7;
const DOSSIER = 'comet-box';
const EXTENSION = '.cbak';
const MAGIQUE = 'comet-box-sauvegarde/1';

function espace(chemin) {
  try {
    const s = statfsSync(chemin);
    return { libre: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch { return null; }
}

/**
 * La place du courrier sur la box : ce qu'occupe la base (et son journal), et l'espace libre
 * sur le support où elle vit (carte SD de la box, ou clé USB / disque si les données y ont été
 * déplacées). C'est ce que l'application affiche à la place du quota du serveur central.
 */
export function espaceDonnees(dossier) {
  let courrier = 0;
  for (const f of ['box.db', 'box.db-wal', 'box.db-shm']) {
    try { courrier += statSync(join(dossier, f)).size; } catch { /* absent */ }
  }
  const e = espace(dossier);
  return { courrier, libre: e ? e.libre : null, total: e ? e.total : null };
}

/**
 * Place occupée par le courrier DANS la base (pages utilisées), pas la taille du fichier :
 * SQLite ne rend pas au disque la place d'un message effacé, il la réutilise.
 */
export function occupationBase(db) {
  const pragma = (nom) => Object.values(db.prepare(`PRAGMA ${nom}`).get())[0];
  return (pragma('page_count') - pragma('freelist_count')) * pragma('page_size');
}

// Jamais effacés par la purge : archives, brouillons, envois programmés, messages suivis.
const PROTEGES = "('archive', 'drafts', 'scheduled')";

/**
 * Efface les plus vieux messages jusqu'à repasser sous 95 % de `limite` (marge, pour ne pas
 * purger à chaque relève). Seulement ceux dont la box est la SEULE détentrice (box_autorite) :
 * un message que le central garde encore n'est pas en danger, et l'effacer ici seulement ferait
 * diverger les deux. Rend le nombre de messages effacés.
 */
export function purgerPlusVieux(db, limite) {
  let n = 0;
  while (occupationBase(db) > limite * 0.95) {
    const lot = db.prepare(`SELECT i.id, i.message_id FROM mail_items i
      JOIN box_autorite a ON a.item_id = i.id JOIN messages m ON m.id = i.message_id
      WHERE i.folder NOT IN ${PROTEGES} AND i.is_starred = 0
      ORDER BY m.sent_at ASC, i.id ASC LIMIT 100`).all();
    if (!lot.length) break;
    db.exec('BEGIN');
    try {
      for (const it of lot) {
        db.prepare('DELETE FROM mail_items WHERE id = ?').run(it.id);
        db.prepare('DELETE FROM box_autorite WHERE item_id = ?').run(it.id);
        if (!db.prepare('SELECT 1 FROM mail_items WHERE message_id = ?').get(it.message_id)) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(it.message_id);
        }
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    n += lot.length;
  }
  return n;
}

/**
 * Les supports externes montés. Sous Linux (Raspberry Pi), ce que le système monte de
 * lui-même sous /media, /run/media ou /mnt ; sous Windows, les lecteurs autres que celui
 * du système ; sous macOS, /Volumes.
 */
export function volumesExternes() {
  const vus = [];
  const os = platform();
  const imposes = String(process.env.COMET_BOX_VOLUMES || '').split(';').map((x) => x.trim()).filter(Boolean);
  if (imposes.length) {
    // Liste fixée par l'installateur (partage réseau d'entreprise, disque monté ailleurs) :
    // elle remplace la détection, pour ne proposer que ce qui a été prévu.
    vus.push(...imposes);
  } else if (os === 'linux') {
    let montages = '';
    try { montages = readFileSync('/proc/mounts', 'utf8'); } catch { /* */ }
    for (const ligne of montages.split('\n')) {
      const point = (ligne.split(' ')[1] || '').replace(/\\040/g, ' ');
      if (/^\/(media|run\/media|mnt)\//.test(point)) vus.push(point);
    }
  } else if (os === 'win32') {
    const systeme = (process.env.SystemDrive || 'C:').toUpperCase();
    for (let c = 68; c <= 90; c++) { // D: à Z:
      const lettre = `${String.fromCharCode(c)}:`;
      if (lettre !== systeme && existsSync(`${lettre}\\`)) vus.push(`${lettre}\\`);
    }
  } else if (os === 'darwin') {
    try { for (const n of readdirSync('/Volumes')) if (n !== 'Macintosh HD') vus.push(join('/Volumes', n)); } catch { /* */ }
  }
  return vus.map((chemin) => ({ chemin, ...(espace(chemin) || {}) })).filter((v) => v.total);
}

/** Un chemin choisi par l'appareil n'est accepté que s'il désigne un support détecté. */
export function volumeConnu(chemin) {
  const voulu = resolve(String(chemin || ''));
  return volumesExternes().find((v) => resolve(v.chemin) === voulu) || null;
}

// ── Emplacement des données ────────────────────────────────────────────────

/**
 * Où vit la base. `base` est le dossier de la box (secrets, réglages) ; un fichier
 * `emplacement.json` peut y désigner un support externe.
 */
export function emplacementDonnees(base) {
  const f = join(base, 'emplacement.json');
  if (!existsSync(f)) return { dossier: base, externe: false };
  const { dossier } = JSON.parse(readFileSync(f, 'utf8'));
  return { dossier, externe: true };
}

/**
 * Copie la base sur le support (copie cohérente : VACUUM INTO, base ouverte), puis désigne
 * ce support pour les prochains démarrages. La base d'origine est gardée, renommée, tant
 * que l'utilisateur ne l'efface pas : rien ne se perd si le support se révèle défaillant.
 */
export function deplacerDonnees({ db, base, volume }) {
  const v = volumeConnu(volume);
  if (!v) throw new Error('Support introuvable : branchez-le puis réessayez.');
  const cible = join(v.chemin, DOSSIER, 'donnees');
  mkdirSync(cible, { recursive: true });
  const fichier = join(cible, 'box.db');
  if (existsSync(fichier)) throw new Error('Ce support contient déjà une base de box : retirez-la ou choisissez un autre support.');
  db.exec(`VACUUM INTO '${fichier.replace(/'/g, "''")}'`);
  writeFileSync(join(base, 'emplacement.json'), JSON.stringify({ dossier: cible, depuis: new Date().toISOString() }));
  return { dossier: cible };
}

/** Revenir à la base interne : on recopie depuis le support pour ne rien perdre. */
export function rapatrierDonnees({ db, base }) {
  const f = join(base, 'emplacement.json');
  if (!existsSync(f)) throw new Error('Les données sont déjà sur la box.');
  const interne = join(base, 'box.db');
  // L'ancienne base interne part avec son journal (-wal, -shm) : sinon SQLite le rejouerait
  // sur la copie rapatriée.
  const suffixe = `.avant-rapatriement-${Date.now()}`;
  for (const ext of ['', '-wal', '-shm']) if (existsSync(interne + ext)) renameSync(interne + ext, interne + suffixe + ext);
  db.exec(`VACUUM INTO '${interne.replace(/'/g, "''")}'`);
  rmSync(f);
  return { dossier: base };
}

// ── Sauvegardes chiffrées pour le propriétaire ─────────────────────────────

async function chiffrerPour(clePubliqueB64, octets) {
  const rsa = await subtle.importKey('spki', Buffer.from(clePubliqueB64, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const aes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const k = await subtle.importKey('raw', aes, { name: 'AES-GCM' }, false, ['encrypt']);
  const ad = new TextEncoder().encode(MAGIQUE);
  const chiffre = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ad }, k, octets));
  const cleEnveloppee = b64(new Uint8Array(await subtle.encrypt({ name: 'RSA-OAEP' }, rsa, aes)));
  aes.fill(0);
  return { iv: b64(iv), cleEnveloppee, chiffre };
}

/** Écrit une sauvegarde chiffrée sur le support ; garde les N plus récentes. */
export async function sauvegarder({ db, volume, userId, clePublique, garder = SAUVEGARDES_GARDEES }) {
  const v = volumeConnu(volume);
  if (!v) throw new Error('Support introuvable : branchez-le puis réessayez.');
  if (!clePublique) throw new Error('La clé publique du propriétaire n\'est pas encore connue de la box.');
  const dossier = join(v.chemin, DOSSIER, 'sauvegardes');
  mkdirSync(dossier, { recursive: true });
  const temp = join(dossier, `.en-cours-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    const { iv, cleEnveloppee, chiffre } = await chiffrerPour(clePublique, readFileSync(temp));
    const entete = JSON.stringify({ format: MAGIQUE, userId, creeeLe: new Date().toISOString(), iv, cleEnveloppee });
    const nom = `sauvegarde-${new Date().toISOString().replace(/[:.]/g, '-')}${EXTENSION}`;
    // Écrire à côté puis renommer : une coupure pendant l'écriture ne laisse jamais une
    // sauvegarde tronquée qui aurait l'air complète.
    writeFileSync(join(dossier, `${nom}.part`), Buffer.concat([Buffer.from(`${entete}\n`), Buffer.from(chiffre)]));
    renameSync(join(dossier, `${nom}.part`), join(dossier, nom));
    const toutes = listerSauvegardes(v.chemin);
    for (const vieille of toutes.slice(Math.max(1, garder))) rmSync(join(dossier, vieille.nom), { force: true });
    return { nom, taille: statSync(join(dossier, nom)).size };
  } finally {
    rmSync(temp, { force: true });
  }
}

export function listerSauvegardes(volume) {
  const dossier = join(volume, DOSSIER, 'sauvegardes');
  if (!existsSync(dossier)) return [];
  return readdirSync(dossier).filter((n) => n.endsWith(EXTENSION))
    .map((nom) => ({ nom, taille: statSync(join(dossier, nom)).size }))
    .sort((a, b) => (a.nom < b.nom ? 1 : -1)); // le nom porte la date : tri décroissant
}

function lireSauvegarde(volume, nom) {
  if (!/^sauvegarde-[\w-]+\.cbak$/.test(String(nom))) throw new Error('Nom de sauvegarde invalide.');
  const brut = readFileSync(join(volume, DOSSIER, 'sauvegardes', nom));
  const fin = brut.indexOf(0x0a);
  const entete = JSON.parse(brut.subarray(0, fin).toString('utf8'));
  if (entete.format !== MAGIQUE) throw new Error('Ce fichier n\'est pas une sauvegarde de box.');
  return { entete, chiffre: brut.subarray(fin + 1) };
}

/** Ce qu'il faut à l'appareil pour ouvrir une sauvegarde : la clé enveloppée pour lui. */
export function enteteSauvegarde(volume, nom) {
  const v = volumeConnu(volume);
  if (!v) throw new Error('Support introuvable.');
  return lireSauvegarde(v.chemin, nom).entete;
}

/**
 * Restaure une sauvegarde. La clé AES arrive de l'appareil du propriétaire, qui l'a
 * désenveloppée avec SA clé privée et l'a transmise par le canal chiffré : elle ne passe
 * jamais par le serveur. La base actuelle est gardée à côté, renommée.
 */
export async function restaurer({ base, dossierDonnees, volume, nom, cleB64 }) {
  const v = volumeConnu(volume);
  if (!v) throw new Error('Support introuvable.');
  const { entete, chiffre } = lireSauvegarde(v.chemin, nom);
  const k = await subtle.importKey('raw', Buffer.from(String(cleB64 || ''), 'base64'), { name: 'AES-GCM' }, false, ['decrypt']);
  let clair;
  try {
    clair = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(entete.iv, 'base64'), additionalData: new TextEncoder().encode(MAGIQUE) }, k, chiffre));
  } catch { throw new Error('Clé incorrecte ou sauvegarde abîmée : rien n\'a été modifié.'); }
  if (Buffer.from(clair.subarray(0, 15)).toString('latin1') !== 'SQLite format 3') throw new Error('Le contenu déchiffré n\'est pas une base : rien n\'a été modifié.');
  const actuelle = join(dossierDonnees, 'box.db');
  writeFileSync(`${actuelle}.restauree`, clair);
  return { aRemplacer: actuelle, base };
}
