// =============================================================================
//  Journal de transparence des clés (chantier C2) — le serveur
// -----------------------------------------------------------------------------
//  Le principe et les algorithmes sont dans client/src/transparence.js (partagé avec les
//  appareils et les témoins). Ici : tenir le journal, signer sa tête, servir les preuves.
//
//  • Ce qui est journalisé : pour chaque compte LOCAL (ni système, ni contact d'un autre
//    serveur), les empreintes de ses clés publiques (chiffrement RSA, signature Ed25519,
//    post-quantique) chaque fois qu'elles changent. Une feuille ne contient que des
//    empreintes, l'adresse comprise : le journal entier peut être recopié par un témoin
//    sans lui livrer la liste des comptes.
//  • Comment les changements arrivent : des déclencheurs SQLite notent l'adresse dont une
//    clé vient de changer (ils ne savent pas calculer un SHA-256) ; `synchroniser()` ajoute
//    les feuilles, et TOUTE preuve servie passe d'abord par lui. Une clé ne peut donc pas
//    être servie avec une preuve sans être dans le journal.
//  • La tête (taille, racine, date) est signée par la clé d'identité du serveur (celle de
//    la fédération) : deux têtes signées incompatibles sont une preuve publique d'équivoque.
// =============================================================================

import { db } from '../db.js';
import { signerAvecIdentite, identite, chaineDeRotation } from '../federation/identite.js';
import { domaineLocal } from '../federation/config.js';
import {
  empreinteAdresse, empreinteCle, contenuFeuille, hacheFeuille, racine, preuveInclusion, preuveCoherence, texteTete,
} from '../../../client/src/transparence.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS transparence_feuilles (
    i        INTEGER PRIMARY KEY,           -- 0, 1, 2… : position dans l'arbre
    adresse  TEXT NOT NULL,                 -- empreinte de l'adresse
    rsa      TEXT NOT NULL,
    sign     TEXT,
    pq       TEXT,
    le       TEXT NOT NULL,
    contenu  TEXT NOT NULL,
    hache    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_transparence_adresse ON transparence_feuilles(adresse, i);
  CREATE TABLE IF NOT EXISTS transparence_a_noter (email TEXT PRIMARY KEY);
  CREATE TRIGGER IF NOT EXISTS transparence_insert AFTER INSERT ON users
    WHEN NEW.public_key IS NOT NULL
    BEGIN INSERT OR IGNORE INTO transparence_a_noter (email) VALUES (NEW.email); END;
  CREATE TRIGGER IF NOT EXISTS transparence_update AFTER UPDATE OF public_key, sign_public_key, pq_public_key ON users
    BEGIN INSERT OR IGNORE INTO transparence_a_noter (email) VALUES (NEW.email); END;
`);

const COMPTES_LOCAUX = 'distant_domaine IS NULL AND is_system = 0 AND public_key IS NOT NULL';

// Le journal existant est relu en mémoire une fois, puis tenu à jour : la racine se calcule
// sur les empreintes des feuilles, pas sur la base.
let feuilles = null;
const lesFeuilles = () => {
  if (!feuilles) feuilles = db.prepare('SELECT hache FROM transparence_feuilles ORDER BY i').all().map((l) => l.hache);
  return feuilles;
};

let premierPassage = true;
let enCours = null;   // le passage qui tourne
let suivant = null;   // celui qui le suivra, pour les changements arrivés pendant

/**
 * Ajoute au journal toute clé qui a changé depuis la dernière feuille de son compte. Au
 * premier passage, tous les comptes locaux sont examinés (journal neuf, ou serveur qui
 * redémarre après des changements faits sans lui).
 */
export function synchroniser() {
  // Un passage déjà en cours a lu sa liste avant le dernier changement : on en enchaîne un
  // autre, sinon une clé tout juste changée pourrait être servie avant d'être journalisée.
  if (enCours) return suivant ||= enCours.then(() => { suivant = null; return lancer(); });
  return lancer();
}

function lancer() {
  // Le verrou se lève quand la promesse est tenue, pas dans son corps : un passage sans
  // rien à faire se termine sans jamais attendre, AVANT que l'affectation soit faite.
  const p = passer().finally(() => { if (enCours === p) enCours = null; });
  enCours = p;
  return p;
}

async function passer() {
  const emails = premierPassage
    ? db.prepare(`SELECT email FROM users WHERE ${COMPTES_LOCAUX}`).all().map((l) => l.email)
    : db.prepare('SELECT email FROM transparence_a_noter').all().map((l) => l.email);
  let ajoutees = 0;
  for (const email of emails) {
    // Effacée AVANT d'être traitée : un changement arrivé pendant le calcul la re-note.
    db.prepare('DELETE FROM transparence_a_noter WHERE email = ?').run(email);
    try { if (await noter(email)) ajoutees++; }
    catch (e) { db.prepare('INSERT OR IGNORE INTO transparence_a_noter (email) VALUES (?)').run(email); throw e; }
  }
  premierPassage = false; // seulement une fois le tour complet fait : une panne le fera refaire
  return ajoutees;
}

async function noter(email) {
  const u = db.prepare(`SELECT email, public_key, sign_public_key, pq_public_key FROM users WHERE email = ? AND ${COMPTES_LOCAUX}`).get(email);
  if (!u) return false;
  const adresse = await empreinteAdresse(u.email);
  const rsa = await empreinteCle(u.public_key);
  const sign = await empreinteCle(u.sign_public_key);
  const pq = await empreinteCle(u.pq_public_key);
  const derniere = db.prepare('SELECT rsa, sign, pq FROM transparence_feuilles WHERE adresse = ? ORDER BY i DESC LIMIT 1').get(adresse);
  if (derniere && derniere.rsa === rsa && (derniere.sign || null) === sign && (derniere.pq || null) === pq) return false;
  const le = new Date().toISOString();
  const contenu = contenuFeuille({ adresse, rsa, sign, pq, le });
  const hache = await hacheFeuille(contenu);
  const i = lesFeuilles().length;
  db.prepare('INSERT INTO transparence_feuilles (i, adresse, rsa, sign, pq, le, contenu, hache) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(i, adresse, rsa, sign, pq, le, contenu, hache);
  feuilles.push(hache);
  return true;
}

// La tête signée, recalculée seulement quand le journal a grandi.
let teteCache = null;
export async function tete() {
  await synchroniser();
  const f = lesFeuilles();
  let cle = null;
  try { cle = identite().clePublique; } catch { /* identité illisible : voir plus bas */ }
  // Une rotation de la clé du serveur change la signature : la tête en cache ne vaut que pour
  // la clé qui l'a signée, même si le journal n'a pas grandi.
  if (teteCache && teteCache.taille === f.length && teteCache.cleServeur === cle) return teteCache;
  const t = { taille: f.length, racine: await racine(f), le: new Date().toISOString() };
  let signature = null; let cleServeur = null;
  try { signature = signerAvecIdentite(texteTete(t)); cleServeur = cle; }
  catch { /* identité illisible : la tête reste servie, non signée, et le dit */ }
  // Lot 2 : de quoi suivre un changement de clé. Un appareil qui a retenu une ancienne clé
  // n'accepte la nouvelle que par une chaîne de rotations signées (federation/identite.js),
  // chacune signée par la précédente pour ce domaine.
  let domaine = null; let rotations = [];
  try { domaine = domaineLocal() || null; rotations = chaineDeRotation(); } catch { /* sans fédération : aucune rotation */ }
  teteCache = { ...t, signature, cleServeur, domaine, rotations };
  return teteCache;
}

export async function entrees(debut, fin) {
  await synchroniser();
  return db.prepare('SELECT i, contenu FROM transparence_feuilles WHERE i >= ? AND i < ? ORDER BY i').all(debut, fin);
}

export async function coherence(de, a) {
  await synchroniser();
  const f = lesFeuilles();
  if (!(de >= 0 && de <= a && a <= f.length)) return null;
  return preuveCoherence(de, f.slice(0, a));
}

async function avecPreuve(ligne, t) {
  return { index: ligne.i, contenu: ligne.contenu, chemin: await preuveInclusion(ligne.i, lesFeuilles().slice(0, t.taille)) };
}

/** La dernière feuille d'une adresse, avec sa preuve d'inclusion dans la tête actuelle. */
export async function preuvePour(email) {
  const t = await tete();
  const derniere = async (adresse) => db.prepare('SELECT i, contenu FROM transparence_feuilles WHERE adresse = ? AND i < ? ORDER BY i DESC LIMIT 1')
    .get(await empreinteAdresse(adresse), t.taille);
  let ligne = await derniere(email);
  let alias = false;
  // Un alias porte la clé de son titulaire : on prouve la feuille du titulaire, sans dire qui
  // il est (l'appareil compare alors les clés, pas l'adresse).
  if (!ligne && !db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    const a = db.prepare('SELECT u.email FROM aliases a JOIN users u ON u.id = a.owner_id WHERE a.alias_email = ? AND a.active = 1').get(email);
    if (a) { ligne = await derniere(a.email); alias = true; }
  }
  return { tete: t, entree: ligne ? await avecPreuve(ligne, t) : null, ...(alias ? { alias: true } : {}) };
}

/** Toutes les feuilles d'une adresse (pour que son titulaire surveille ses propres clés). */
export async function historiquePour(email) {
  const t = await tete();
  const lignes = db.prepare('SELECT i, contenu FROM transparence_feuilles WHERE adresse = ? AND i < ? ORDER BY i')
    .all(await empreinteAdresse(email), t.taille);
  const entrees = [];
  for (const l of lignes) entrees.push(await avecPreuve(l, t));
  return { tete: t, entrees };
}

/** Pour les tests : oublier l'état en mémoire (la base a été remise à zéro). */
export function _oublier() { feuilles = null; teteCache = null; premierPassage = true; enCours = null; suivant = null; }
