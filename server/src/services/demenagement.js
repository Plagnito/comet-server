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
import { randomUUID } from 'node:crypto';
import { db, colonnesContenu, poidsContenu } from '../db.js';
import { empreinteAcceptable } from '../auth.js';
import { validerKdf, verifierEnveloppe } from '../util/kdf.js';
import { adresseReservee, estMaison } from './address-reservation.js';
import { AppError } from '../util/errors.js';
import { adresseDe, compteLocal, correspondant } from '../federation/service.js';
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

// Ce qui d'un message a un sens ailleurs. Le reste (volume d'archive, envoi programmé, numéro de
// fédération) désigne quelque chose de l'ANCIEN serveur : recopié, il rendait un message archivé
// illisible, ou faisait distribuer ici un message « programmé » par un autre serveur (F-6D8DA8).
const CHAMPS_MESSAGE = [
  'subject', 'body', 'body_html', 'is_sent', 'is_encrypted', 'ciphertext', 'iv', 'expires_at', 'burn_after_read',
  'sent_at', 'ai_source', 'ai_label', 'from_email', 'ext_from_name', 'fed_entete',
];
const enteteLisible = (v) => { try { return v && JSON.parse(v) ? v : null; } catch { return null; } };
const garder = (l, champs) => Object.fromEntries(champs.filter((k) => Object.hasOwn(l, k)).map((k) => [k, l[k]]));
const CODES_SECOURS_MAX = 20;

const refus = (quoi) => new AppError(`Paquet de déménagement refusé : ${quoi}.`, { code: 'paquet_invalide' });
const LIGNES_MAX = 1_000_000; // la reconstruction occupe le serveur : elle doit finir

// Tailles admises des clés et secrets : refusés au-delà, jamais coupés.
const CLES_MAX = { public_key: 8000, enc_private_key: 64000, sign_public_key: 200, enc_sign_key: 64000, cert_cle_chiffrement: 8000, totp_secret: 200, away_until: 40, conservation_depuis: 40 };
/** Le profil, dans les bornes de PATCH /auth/profile : il s'affiche chez les autres. */
function profilBorne(c, adresse) {
  const texte = (v, max) => (v == null ? null : String(v).slice(0, max));
  return {
    display_name: String(c.display_name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) || adresse,
    avatar_color: /^#[0-9a-f]{6}$/i.test(c.avatar_color) ? c.avatar_color : '#4f46e5',
    presence: ['available', 'busy', 'away'].includes(c.presence) ? c.presence : 'available',
    signature: texte(c.signature, 2000), away_message: texte(c.away_message, 1000), job_title: texte(c.job_title, 100), department: texte(c.department, 100),
    ...(/^\d{4}-\d{2}-\d{2}[ T\d:.Z]{0,16}$/.test(c.created_at) ? {} : { created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') }),
  };
}

/** L'identité vient d'un autre serveur : mêmes exigences que pour un compte créé ici (F-DE272F). */
function verifierIdentite(c) {
  for (const [k, max] of Object.entries(CLES_MAX)) if (c[k] != null && (typeof c[k] !== 'string' || c[k].length > max)) throw refus(k);
  if (!empreinteAcceptable(c.password_hash)) throw refus('empreinte du mot de passe');
  if (c.recovery_codes != null) {
    let codes; try { codes = JSON.parse(c.recovery_codes); } catch { codes = null; }
    if (!Array.isArray(codes) || codes.length > CODES_SECOURS_MAX || !codes.every(empreinteAcceptable)) throw refus('codes de secours');
  }
  let kdf = null;
  if (c.kdf != null) { try { kdf = validerKdf(typeof c.kdf === 'string' ? JSON.parse(c.kdf) : c.kdf); } catch { throw refus('dérivation du mot de passe'); } }
  verifierEnveloppe(c.enc_private_key, kdf);
}

/** Une adresse de CE serveur, vue par l'ancien : le compte d'ici, ou une fiche que rien ne confond avec lui. */
const introuvable = (p, nom) => {
  const adresse = `${p.local}@introuvable.invalid`;
  return (db.prepare('SELECT id FROM users WHERE email = ?').get(adresse) || correspondant(adresse, { nom })).id; // jamais renommé
};
// Jamais un compte du serveur (l'équipe, le facteur) ni une boîte partagée : ils n'écrivent pas ailleurs.
const correspondantDici = (p, f) => compteLocal(p.adresse)?.id ?? introuvable(p, f.nom);
const dici = (adresse) => { const p = decouper(adresse); return !!p && (p.domaine === domaineLocal() || estMaison(p.adresse)); };

// Tables personnelles : [table, colonne du propriétaire].
const PERSO = [
  ['mail_categories', 'user_id'], ['mail_rules', 'user_id'], ['contacts', 'owner_id'], ['events', 'owner_id'],
  ['tasks', 'owner_id'], ['notes', 'owner_id'], ['board_cards', 'owner_id'], ['templates', 'owner_id'],
  ['vault_entries', 'owner_id'],
];

const connues = new Map(); const prets = new Map();
/** Les colonnes d'une table : nom → vrai si elle contient du texte. */
function colonnes(table) {
  if (!connues.has(table)) connues.set(table, new Map(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => [c.name, c.type === 'TEXT'])));
  return connues.get(table);
}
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

// Une ligne vient d'un autre serveur : chaque valeur doit avoir le type de sa colonne. Un nombre trop
// grand s'enregistre, mais ne se relit plus : une seule ligne arrêtait alors un balayage pour tous.
const relisible = (v, texte) => v === null || (texte ? typeof v === 'string' : typeof v === 'number' && Math.abs(v) <= Number.MAX_SAFE_INTEGER);
const COULEUR = /^[#\w-]{1,40}$/; // jamais « url(…) » : la couleur finit dans un style

function inserer(table, ligne, remplacements = {}) {
  const dispo = colonnes(table);
  const l = { ...ligne, ...remplacements };
  delete l.id;
  if (l.color != null && !COULEUR.test(l.color)) delete l.color;
  const cols = Object.keys(l).filter((c) => dispo.has(c));
  for (const c of cols) if (!relisible(l[c], dispo.get(c))) throw refus(`${table}.${c}`);
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  // Préparer coûte plus cher qu'insérer : une grosse boîte occupait le serveur bien plus longtemps.
  if (!prets.has(sql)) { if (prets.size > 100) prets.clear(); prets.set(sql, db.prepare(sql)); }
  return Number(prets.get(sql).run(...cols.map((c) => l[c])).lastInsertRowid);
}

/**
 * Reconstruit un compte à partir de ses pages (objets, ou réponses brutes `{"page":…}` pour le
 * courrier : une grosse boîte n'est jamais tenue entière en objets), sous `email` (l'adresse choisie ici).
 * Tout se fait dans UNE transaction : un paquet incomplet ou incohérent ne laisse rien.
 * Rend `{ userId, messages, elements }`.
 */
export function reconstruire(pages, { email }) {
  const [entete, ...courrier] = Array.isArray(pages) ? pages : [];
  if (!entete || entete.version !== VERSION_PAQUET || !entete.compte) throw new AppError('Paquet de déménagement illisible.', { code: 'paquet_invalide' });
  const adresse = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(adresse)) throw new AppError('Adresse d’arrivée invalide.');
  // Alias, listes et autre domaine maison compris : l'adresse a pu être prise depuis l'annonce.
  if (adresseReservee(adresse)) throw new AppError('Cette adresse est déjà prise sur ce serveur.', { status: 409, code: 'adresse_prise' });
  const c = entete.compte;
  if (!c.password_hash || !c.public_key || !c.enc_private_key) throw new AppError('Paquet sans identité de chiffrement.', { code: 'paquet_invalide' });
  verifierIdentite(c);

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
    const userId = inserer('users', { ...champs, ...profilBorne(c, adresse), listed: 0 }, { email: adresse, is_admin: 0, is_system: 0, is_box: 0 });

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
    for (const l of p.events || []) evt.set(l.id, inserer('events', l, { owner_id: userId, room_id: null, reminder_sent: 0, reminder_fait: null, uid: null, signature: null, revision: 0, revision_horaires: 0 }));
    for (const l of p.event_exceptions || []) if (evt.has(l.event_id)) inserer('event_exceptions', l, { event_id: evt.get(l.event_id), signature: null, cles_distantes: null });
    const tache = new Map();
    for (const l of p.tasks || []) tache.set(l.id, inserer('tasks', l, { owner_id: userId, parent_id: null, project_id: null, assignee_id: null }));
    for (const l of p.tasks || []) {
      if (l.parent_id && tache.has(l.parent_id)) db.prepare('UPDATE tasks SET parent_id = ? WHERE id = ?').run(tache.get(l.parent_id), tache.get(l.id));
    }

    // Courrier.
    const gens = new Map([[null, null]]);
    const msg = new Map();
    const reponses = [];
    const fils = new Map(); // un fil d'ici ne doit pas porter le numéro d'un fil d'ailleurs
    const fil = (t) => { if (!fils.has(t)) fils.set(t, randomUUID()); return fils.get(t); };
    let elements = 0;
    let lignes = 0;
    const compter = (o) => { for (const v of Object.values(o)) if (Array.isArray(v)) lignes += v.length; if (lignes > LIGNES_MAX) throw refus('trop de lignes'); };
    compter(p);
    const locaux = new Map(); // comptes d'ici cités par l'ancien serveur → leur fiche dans le paquet
    for (const brute of courrier) {
      const page = Buffer.isBuffer(brute) ? JSON.parse(brute.toString('utf8')).page : brute;
      compter(page);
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
        if (p && dici(p.adresse)) { const id = correspondantDici(p, f); gens.set(f.ref, id); locaux.set(id, [p, f.nom]); continue; }
        const connu = p && db.prepare('SELECT id, distant_domaine FROM users WHERE email = ?').get(p.adresse);
        if (connu?.distant_domaine) { gens.set(f.ref, connu.id); continue; }
        gens.set(f.ref, correspondant(f.adresse, { nom: f.nom, cle: f.cle, cleSignature: f.cleSignature || undefined }).id);
      }
      const qui = (ref, proprietaire) => (ref === proprietaire ? userId : gens.get(ref) ?? null);
      // Le propriétaire de la boîte est celui des éléments de la page.
      const proprio = page.items?.[0]?.user_id;
      for (const m of page.messages || []) {
        if (msg.has(m.id)) continue;
        let expediteur = qui(m.sender_id, proprio);
        // Entre serveurs, tout message est chiffré et signé. En clair, rien ne prouve qu'un compte
        // d'ici l'a écrit : il arrive, mais pas sous son nom.
        if (!m.is_encrypted && locaux.has(expediteur)) expediteur = introuvable(...locaux.get(expediteur));
        if (expediteur == null) continue; // expéditeur sans adresse connue : rien à rattacher
        msg.set(m.id, inserer('messages', garder(m, CHAMPS_MESSAGE), { thread_id: fil(m.thread_id ?? `m${m.id}`), fed_entete: enteteLisible(m.fed_entete), from_email: dici(m.from_email) ? null : m.from_email ?? null, sender_id: expediteur, in_reply_to: null }));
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
        inserer('mail_items', it, { user_id: userId, message_id: msg.get(it.message_id), folder: it.folder === 'scheduled' ? 'drafts' : dossier(it.folder), assigned_to: null }); // programmé là-bas : à renvoyer d'ici
        elements++;
      }
      // Pièces jointes de courrier externe : les métadonnées ; les fichiers viendront avec le
      // transfert entre serveurs (docs/demenagement.md, « État »).
      for (const pj of page.pieces || []) {
        if (msg.has(pj.message_id)) inserer('mail_attachments', pj, { message_id: msg.get(pj.message_id), etat: 'absente', chemin: null, source_id: null, essais: 0 });
      }
    }
    const relier = db.prepare('UPDATE messages SET in_reply_to = ? WHERE id = ?');
    for (const [ancien, parent] of reponses) {
      if (msg.has(parent)) relier.run(msg.get(parent), msg.get(ancien));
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
