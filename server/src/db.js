import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import bcrypt from 'bcryptjs';
import { creerSchema } from './db/schema.js';
import { migrer, ajouterChoixRemiseDirecte, compacterJournalMail as compacter } from './db/migrations.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Emplacement de la base configurable (isolation des tests / data dir personnalisé) :
// COMET_DB_PATH = chemin complet du fichier ; sinon COMET_DATA_DIR ; sinon ../data.
const dataDir = process.env.COMET_DATA_DIR || join(__dirname, '..', 'data');
export const dbPath = process.env.COMET_DB_PATH || join(dataDir, 'comet.db');
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

creerSchema(db);
migrer(db);

/* L6 — LE CONTENU D'UN MESSAGE ARCHIVÉ SUR UN DISQUE LENT.
 *
 * Un message déplacé garde sa ligne ici, contenu vidé et `archive_volume` renseigné. Toute
 * requête qui lit le contenu passe par `contenu('m', 'body')` plutôt que `m.body` : l'expression
 * SQL rendue va chercher le contenu dans l'archive quand il y est. Deux variantes :
 *   • affichage (défaut) : disque absent → NULL, la boîte s'affiche quand même ;
 *   • `strict` : disque absent → la requête ÉCHOUE. Obligatoire partout où l'on copie puis
 *     efface (clé USB, remise directe, déménagement, box…) : copier un contenu vide puis
 *     effacer l'original perdrait le message.
 * Sans fonctions SQL (Node < 22.13), l'expression est la colonne seule et rien n'est jamais
 * archivé (voir services/courrier-lent.js). */
let lecteurArchive = null;
export const archiveDisponible = typeof db.function === 'function';
export function brancherLecteurArchive(f) { lecteurArchive = f; }
if (archiveDisponible) {
  const lire = (strict) => (id, colonne, valeur, volume) => {
    if (volume == null) return valeur;
    if (!lecteurArchive) {
      if (strict) throw Object.assign(new Error('Courrier archivé illisible : archive non branchée'), { status: 503, code: 'archive_indisponible', expose: true });
      return null;
    }
    return lecteurArchive(volume, id, colonne, strict);
  };
  db.function('m_contenu', { deterministic: false }, lire(false));
  db.function('m_contenu_strict', { deterministic: false }, lire(true));
}
const COLONNES_CONTENU = new Set(['body', 'body_html', 'ciphertext']);
export function contenu(alias, colonne, { strict = false } = {}) {
  if (!COLONNES_CONTENU.has(colonne) || !/^[a-z_]+$/.test(alias)) throw new Error(`contenu(${alias}, ${colonne}) : colonne non archivable`);
  if (!archiveDisponible) return `${alias}.${colonne}`;
  return `${strict ? 'm_contenu_strict' : 'm_contenu'}(${alias}.id, '${colonne}', ${alias}.${colonne}, ${alias}.archive_volume)`;
}
/* Les trois colonnes de contenu relues, à mettre après `SELECT *` : la dernière colonne d'un
   nom l'emporte dans l'objet rendu par node:sqlite. */
export function colonnesContenu(alias, options) {
  return ['body', 'body_html', 'ciphertext'].map((c) => `${contenu(alias, c, options)} AS ${c}`).join(', ');
}
/* Poids du contenu d'un message, archivé ou non, SANS relire le disque lent. */
export function poidsContenu(alias) {
  return `CASE WHEN ${alias}.archive_volume IS NOT NULL THEN COALESCE(${alias}.archive_octets, 0)
    ELSE LENGTH(COALESCE(${alias}.body, '')) + LENGTH(COALESCE(${alias}.body_html, '')) + LENGTH(COALESCE(${alias}.ciphertext, '')) END`;
}

export { ajouterChoixRemiseDirecte };

// Ne conserver que le DERNIER changement par élément. Sûr sans seuil de
// resynchronisation : un client au curseur C veut les éléments dont le dernier
// changement est postérieur à C — les états intermédiaires ne lui apprennent rien.
export const compacterJournalMail = () => compacter(db);

// ── Seed : système + comptes de démo ────────────────────────────────────────
function ensureUser({ email, name, password, color, system = 0 }) {
  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (existing) return existing;
  const hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare('INSERT INTO users (email, display_name, password_hash, avatar_color, is_system) VALUES (?, ?, ?, ?, ?)')
    .run(email, name, hash, color, system);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
}

export const SYSTEM_EMAIL = 'equipe@comet.mail';
// Compte technique d'ancrage du courrier venu du dehors (cf. ext_from_name plus haut).
// Volontairement DISTINCT de l'équipe Comet : un e-mail externe ne doit jamais avoir
// l'air d'un message officiel de l'app. Il n'est le « De » de personne — l'affichage
// montre l'expéditeur réel (nom + adresse) porté par le message.
export const INBOUND_SENDER_EMAIL = 'facteur@comet.mail';

export function seed() {
  ensureUser({ email: SYSTEM_EMAIL, name: 'Équipe Crymios', password: Math.random().toString(36).slice(2), color: '#7c3aed', system: 1 });
  ensureUser({ email: INBOUND_SENDER_EMAIL, name: 'Courrier externe', password: Math.random().toString(36).slice(2), color: '#64748b', system: 1 });
  // Comptes de démo (« entreprise par défaut ») : DÉSACTIVÉS — chaque utilisateur
  // arrive sans org (Comet personnel), et ne voit des collègues qu'après avoir
  // rejoint une organisation. Réactivables pour une démo via COMET_SEED_DEMO=1.
  if (process.env.COMET_SEED_DEMO === '1') {
    ensureUser({ email: 'lea@comet.mail', name: 'Léa Martin', password: 'comet1234', color: '#db2777' });
    ensureUser({ email: 'marc@comet.mail', name: 'Marc Dubois', password: 'comet1234', color: '#0d9488' });
    ensureUser({ email: 'sophie@comet.mail', name: 'Sophie Bernard', password: 'comet1234', color: '#ea580c' });
  }
}

seed();

// Les inscriptions ne prouvent pas la possession d'une adresse. Ne jamais
// attribuer un rôle au redémarrage à partir du seul COMET_ADMIN_EMAIL.
// L'installation authentifiée est effectuée par routes/auth.js.

// Purge périodique : messages éphémères expirés (cascade vers mail_items/recipients/
// message_keys), codes d'appairage d'extension expirés, et jetons d'extension
// inactifs depuis > 90 jours (rotation forcée des jetons oubliés).
export function purgeExpired() {
  const changes = db.prepare("DELETE FROM messages WHERE expires_at IS NOT NULL AND expires_at <= datetime('now')").run().changes;
  db.prepare("DELETE FROM extension_pairings WHERE expires_at <= datetime('now')").run();
  db.prepare("DELETE FROM extension_tokens WHERE COALESCE(last_seen, created_at) <= datetime('now', '-90 days')").run();
  return changes;
}
