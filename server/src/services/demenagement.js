// Déménagement d'un compte vers un autre serveur Crymios (docs/demenagement.md, étape C3).
//
// Ce module est le MOTEUR, indépendant du transport : emballer un compte en pages, puis
// le reconstruire sur un autre serveur. Le chiffré n'est jamais ouvert : messages, coffre-fort
// et clé privée (enveloppée par le mot de passe) partent tels quels, et le compte arrive avec
// le même mot de passe.
//
// Règles de reconstruction :
//  • numéros NEUFS partout, liens suivis (réponse → message, cat:<n> → catégorie, tâche
//    parente, exception → événement) ;
//  • seules les colonnes connues des deux côtés passent (deux versions du serveur cohabitent) ;
//  • ce qui pointe vers l'organisation ou d'autres comptes de l'ancien serveur (projet,
//    salle, assignation) est remis à vide : ces données ne partent pas ;
//  • chaque correspondant de l'ancien serveur devient un correspondant distant, avec ses clés.
import { db, colonnesContenu, poidsContenu } from '../db.js';
import { AppError } from '../util/errors.js';
import { adresseDe, correspondant } from '../federation/service.js';
import { domaineLocal, decouper } from '../federation/config.js';

export const VERSION_PAQUET = 1;
const PAGE_ELEMENTS = 200;
const PAGE_OCTETS = 4 * 1024 * 1024;

// Champs du compte qui partent. L'adresse, elle, est choisie sur le nouveau serveur.
const CHAMPS_COMPTE = [
  'display_name', 'avatar_color', 'password_hash', 'kdf', 'password_set', 'public_key', 'enc_private_key',
  'sign_public_key', 'enc_sign_key', 'cert_cle_chiffrement', 'totp_enabled', 'totp_secret', 'recovery_codes',
  'signature', 'away_enabled', 'away_message', 'away_until', 'presence', 'job_title', 'department',
  'conservation_mois', 'conservation_depuis', 'created_at',
];

// Tables personnelles : [table, colonne du propriétaire].
const PERSO = [
  ['mail_categories', 'user_id'], ['mail_rules', 'user_id'], ['contacts', 'owner_id'], ['events', 'owner_id'],
  ['tasks', 'owner_id'], ['notes', 'owner_id'], ['board_cards', 'owner_id'], ['templates', 'owner_id'],
  ['vault_entries', 'owner_id'],
];

const colonnes = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
const tailleLigne = (l) => Object.values(l).reduce((n, v) => n + (typeof v === 'string' ? v.length : 8), 0);

/** Un correspondant de l'ancien serveur, tel que le nouveau doit le connaître. */
function fiche(user) {
  const dom = domaineLocal();
  // Adresse fédérée : celle d'un compte ordinaire ; un compte système (« Équipe Crymios »)
  // reçoit une adresse au nom du serveur, pour l'affichage seulement.
  const adresse = adresseDe(user) || (dom ? `${String(user.email).split('@')[0]}@${dom}` : null);
  return {
    ref: user.id, adresse: user.distant_domaine ? user.email : adresse, nom: user.display_name,
    cle: user.public_key || null, cleSignature: user.sign_public_key || null,
  };
}

function fiches(ids, sauf) {
  const uniques = [...new Set(ids.filter((id) => id && id !== sauf))];
  if (!uniques.length) return [];
  return db.prepare(`SELECT * FROM users WHERE id IN (${uniques.map(() => '?').join(',')})`).all(...uniques).map(fiche);
}

/**
 * Une page du paquet. `curseur` null → la page d'en-tête (compte, données personnelles) ;
 * ensuite le courrier, par numéro d'élément croissant. Rend `{ page, suivant }`, `suivant`
 * null à la fin.
 */
export function pageDuPaquet(userId, curseur = null) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!u || u.distant_domaine || u.is_system || u.is_box) throw new AppError('Compte introuvable.', { status: 404 });

  if (curseur == null) {
    const compte = Object.fromEntries(CHAMPS_COMPTE.filter((c) => c in u).map((c) => [c, u[c]]));
    const perso = {};
    for (const [table, col] of PERSO) perso[table] = db.prepare(`SELECT * FROM ${table} WHERE ${col} = ?`).all(userId);
    const evts = perso.events.map((e) => e.id);
    perso.event_exceptions = evts.length
      ? db.prepare(`SELECT * FROM event_exceptions WHERE event_id IN (${evts.map(() => '?').join(',')})`).all(...evts)
      : [];
    return {
      page: { version: VERSION_PAQUET, adresseOrigine: adresseDe(u) || u.email, compte, perso },
      suivant: 0,
    };
  }

  // Courrier : des éléments de boîte, avec leurs messages, la clé de CE compte et les
  // destinataires. Page bornée en nombre ET en taille (un message peut peser lourd).
  const items = [];
  let octets = 0;
  for (const it of db.prepare('SELECT * FROM mail_items WHERE user_id = ? AND id > ? ORDER BY id LIMIT ?').all(userId, Number(curseur) || 0, PAGE_ELEMENTS)) {
    const poids = db.prepare(`SELECT ${poidsContenu('messages')} AS n FROM messages WHERE id = ?`).get(it.message_id)?.n || 0;
    if (items.length && octets + poids > PAGE_OCTETS) break;
    items.push(it); octets += poids;
  }
  if (!items.length) return { page: { items: [] }, suivant: null };
  const mids = [...new Set(items.map((i) => i.message_id))];
  const ph = mids.map(() => '?').join(',');
  const messages = db.prepare(`SELECT *, ${colonnesContenu('messages', { strict: true })} FROM messages WHERE id IN (${ph})`).all(...mids);
  const recipients = db.prepare(`SELECT * FROM recipients WHERE message_id IN (${ph})`).all(...mids);
  const cles = db.prepare(`SELECT * FROM message_keys WHERE user_id = ? AND message_id IN (${ph})`).all(userId, ...mids);
  const pieces = db.prepare(`SELECT id, message_id, idx, filename, mimetype, size, etat FROM mail_attachments WHERE message_id IN (${ph})`).all(...mids);
  const correspondants = fiches([...messages.map((m) => m.sender_id), ...recipients.map((r) => r.user_id)], userId);
  const fin = items.length < PAGE_ELEMENTS && !db.prepare('SELECT 1 FROM mail_items WHERE user_id = ? AND id > ?').get(userId, items[items.length - 1].id);
  return {
    page: { items, messages, recipients, cles, pieces, correspondants },
    suivant: fin ? null : items[items.length - 1].id,
  };
}

/** Tout le paquet d'un coup (tests, petits comptes). */
export function paquetComplet(userId) {
  const pages = [];
  let curseur = null;
  for (let i = 0; i < 100_000; i++) {
    const { page, suivant } = pageDuPaquet(userId, curseur);
    pages.push(page);
    if (suivant == null) break;
    curseur = suivant;
  }
  return pages;
}

// ── Reconstruction sur le nouveau serveur ───────────────────────────────────

function inserer(table, ligne, remplacements = {}) {
  const dispo = colonnes(table);
  const l = { ...ligne, ...remplacements };
  delete l.id;
  const cols = Object.keys(l).filter((c) => dispo.has(c));
  return Number(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => l[c])).lastInsertRowid);
}

/**
 * Reconstruit un compte à partir de ses pages, sous `email` (l'adresse choisie ici).
 * Tout se fait dans UNE transaction : un paquet incomplet ou incohérent ne laisse rien.
 * Rend `{ userId, messages, elements }`.
 */
export function reconstruire(pages, { email }) {
  const [entete, ...courrier] = Array.isArray(pages) ? pages : [];
  if (!entete || entete.version !== VERSION_PAQUET || !entete.compte) throw new AppError('Paquet de déménagement illisible.', { code: 'paquet_invalide' });
  const adresse = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(adresse)) throw new AppError('Adresse d’arrivée invalide.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(adresse)) throw new AppError('Cette adresse est déjà prise sur ce serveur.', { status: 409, code: 'adresse_prise' });
  const c = entete.compte;
  if (!c.password_hash || !c.public_key || !c.enc_private_key) throw new AppError('Paquet sans identité de chiffrement.', { code: 'paquet_invalide' });

  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    // L'identité : insérée en une fois (les déclencheurs de clés ne jouent qu'à la mise à jour).
    // Seuls les champs que le DÉPART a le droit d'envoyer (CHAMPS_COMPTE) sont repris : le
    // paquet vient d'un autre serveur, que rien n'oblige à respecter cette liste. Sans ce
    // filtre, une colonne de droits (org_id + org_role, can_pipelines, atlas_player_id…)
    // passait telle quelle — un serveur quelconque faisait arriver un responsable d'une
    // entreprise d'ici (audit du 30/11/2026, F-E30016).
    const champs = Object.fromEntries(CHAMPS_COMPTE.filter((k) => Object.hasOwn(c, k)).map((k) => [k, c[k]]));
    const userId = inserer('users', { ...champs, listed: 0 }, { email: adresse, is_admin: 0, is_system: 0, is_box: 0 });

    // Personnel. Les catégories d'abord : leurs numéros servent aux dossiers « cat:<n> ».
    const p = entete.perso || {};
    const cat = new Map();
    for (const l of p.mail_categories || []) cat.set(l.id, inserer('mail_categories', l, { user_id: userId, retention_target: null }));
    const dossier = (f) => {
      const m = /^cat:(\d+)$/.exec(String(f || ''));
      if (!m) return f;
      return cat.has(Number(m[1])) ? `cat:${cat.get(Number(m[1]))}` : 'inbox';
    };
    // Les cibles de conservation pointent elles aussi vers des catégories.
    for (const l of p.mail_categories || []) {
      if (l.retention_target) db.prepare('UPDATE mail_categories SET retention_target = ? WHERE id = ?').run(dossier(l.retention_target), cat.get(l.id));
    }
    for (const l of p.mail_rules || []) inserer('mail_rules', l, { user_id: userId, action_folder: l.action_folder ? dossier(l.action_folder) : l.action_folder });
    for (const t of ['contacts', 'notes', 'board_cards', 'templates', 'vault_entries']) {
      for (const l of p[t] || []) inserer(t, l, { owner_id: userId });
    }
    const evt = new Map();
    for (const l of p.events || []) evt.set(l.id, inserer('events', l, { owner_id: userId, room_id: null, reminder_sent: 0 }));
    for (const l of p.event_exceptions || []) if (evt.has(l.event_id)) inserer('event_exceptions', l, { event_id: evt.get(l.event_id) });
    const tache = new Map();
    for (const l of p.tasks || []) tache.set(l.id, inserer('tasks', l, { owner_id: userId, parent_id: null, project_id: null, assignee_id: null }));
    for (const l of p.tasks || []) {
      if (l.parent_id && tache.has(l.parent_id)) db.prepare('UPDATE tasks SET parent_id = ? WHERE id = ?').run(tache.get(l.parent_id), tache.get(l.id));
    }

    // Courrier.
    const gens = new Map([[null, null]]);
    const msg = new Map();
    const reponses = [];
    let elements = 0;
    for (const page of courrier) {
      for (const f of page.correspondants || []) {
        if (gens.has(f.ref)) continue;
        if (!f.adresse) { gens.set(f.ref, null); continue; }
        // Un correspondant que ce serveur connaît DÉJÀ garde sa fiche telle quelle : ses clés
        // et son nom viennent de son propre serveur (attestation Ed25519), pas de l'ancien
        // serveur de la personne qui arrive. Sinon n'importe quel serveur de départ réécrivait
        // la clé et le nom affiché de n'importe quel correspondant (F-B8BB79). Un inconnu est
        // créé avec ce que l'ancien serveur en disait — c'est sous ces clés que la personne
        // lisait déjà son courrier — et sera revérifié auprès de son serveur au premier envoi.
        const p = decouper(f.adresse);
        const connu = p && db.prepare('SELECT id, distant_domaine FROM users WHERE email = ?').get(p.adresse);
        if (connu?.distant_domaine) { gens.set(f.ref, connu.id); continue; }
        gens.set(f.ref, correspondant(f.adresse, { nom: f.nom, cle: f.cle, cleSignature: f.cleSignature || undefined }).id);
      }
      const qui = (ref, proprietaire) => (ref === proprietaire ? userId : gens.get(ref) ?? null);
      // Le propriétaire de la boîte est celui des éléments de la page.
      const proprio = page.items?.[0]?.user_id;
      for (const m of page.messages || []) {
        if (msg.has(m.id)) continue;
        const expediteur = qui(m.sender_id, proprio);
        if (expediteur == null) continue; // expéditeur sans adresse connue : rien à rattacher
        msg.set(m.id, inserer('messages', m, { sender_id: expediteur, in_reply_to: null }));
        if (m.in_reply_to) reponses.push([m.id, m.in_reply_to]);
      }
      for (const r of page.recipients || []) {
        const dest = qui(r.user_id, proprio);
        if (msg.has(r.message_id) && dest != null) inserer('recipients', r, { message_id: msg.get(r.message_id), user_id: dest });
      }
      for (const k of page.cles || []) {
        if (msg.has(k.message_id)) inserer('message_keys', k, { message_id: msg.get(k.message_id), user_id: userId });
      }
      for (const it of page.items || []) {
        if (!msg.has(it.message_id)) continue;
        inserer('mail_items', it, { user_id: userId, message_id: msg.get(it.message_id), folder: dossier(it.folder), assigned_to: null });
        elements++;
      }
      // Pièces jointes de courrier externe : les métadonnées ; les fichiers viendront avec le
      // transfert entre serveurs (docs/demenagement.md, « État »).
      for (const pj of page.pieces || []) {
        if (msg.has(pj.message_id)) inserer('mail_attachments', pj, { message_id: msg.get(pj.message_id), etat: 'absente', chemin: null, source_id: null, essais: 0 });
      }
    }
    for (const [ancien, parent] of reponses) {
      if (msg.has(parent)) db.prepare('UPDATE messages SET in_reply_to = ? WHERE id = ?').run(msg.get(parent), msg.get(ancien));
    }
    db.exec('COMMIT');
    return { userId, messages: msg.size, elements };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
