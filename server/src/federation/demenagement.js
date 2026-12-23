// Déménagement d'un compte d'un serveur à l'autre, par la fédération (docs/demenagement.md).
//
// Deux rôles, sur deux serveurs :
//   DÉPART (A, l'ancien serveur)  — la personne annonce sa nouvelle adresse, confirme avec son
//                                   mot de passe et son second facteur, son appareil SIGNE la
//                                   redirection ; A sert ensuite le paquet, page par page.
//   ARRIVÉE (B, le nouveau)       — accepte (ou non) l'arrivée, vérifie la redirection signée
//                                   par l'identité de la personne, tire le paquet, reconstruit
//                                   le compte, puis le dit à A.
// À la fin, A garde l'ancienne adresse comme ALIAS du compte devenu « correspondant distant »
// à la nouvelle adresse : le courrier que lui écrivent ses comptes part vers B par la
// fédération ; une livraison d'un autre serveur est refusée avec la nouvelle adresse, et le
// serveur expéditeur la renvoie là-bas de lui-même (même clé RSA : rien à rechiffrer).
import { randomBytes, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { AppError } from '../util/errors.js';
import { INSCRIPTION_OUVERTE } from '../config.js';
import { adresseNouvelle, adresseReservee, variantes } from '../services/address-reservation.js';
import { limiteOctets } from '../services/quota.js';
import { pageDuPaquet, reconstruire } from '../services/demenagement.js';
import { domaineLocal, decouper, DOMAINE_VALIDE } from './config.js';
import { adresseDe } from './service.js';
import { appelSigne, ErreurFederation, pair } from './pairs.js';
import { verifier, empreinte } from './signature.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS demenagement_departs (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    de         TEXT NOT NULL,                  -- adresse fédérée d'origine
    vers       TEXT NOT NULL,                  -- nouvelle adresse (autre serveur)
    domaine    TEXT NOT NULL,                  -- domaine du serveur d'arrivée
    jeton      TEXT NOT NULL,                  -- secret partagé avec l'arrivée, pour tirer le paquet
    etat       TEXT NOT NULL DEFAULT 'annonce', -- annonce | confirme | transfert | termine | annule
    signature  TEXT,
    cree_le    TEXT NOT NULL DEFAULT (datetime('now')),
    maj_le     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS demenagement_arrivees (
    id           TEXT PRIMARY KEY,
    de           TEXT NOT NULL,
    domaine      TEXT NOT NULL,                -- serveur de départ
    vers         TEXT NOT NULL,                -- adresse fédérée ici
    email        TEXT NOT NULL,                -- adresse interne du compte à créer
    nom          TEXT NOT NULL DEFAULT '',
    cle          TEXT NOT NULL,                -- clé RSA publique annoncée
    cle_signature TEXT NOT NULL,               -- identité Ed25519 annoncée
    jeton        TEXT NOT NULL,
    etat         TEXT NOT NULL DEFAULT 'annonce', -- annonce | pret | transfert | termine | echec
    erreur       TEXT,
    user_id      INTEGER,
    cree_le      TEXT NOT NULL DEFAULT (datetime('now')),
    maj_le       TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const PAGE_REPONSE_MAX = 12 * 1024 * 1024;
const PAGE_DELAI = 60_000;
// Ce que toutes les arrivées en cours tiennent en mémoire : une boîte pleine, et son emballage. Sans
// borne, un serveur hostile servait des pages jusqu'à épuiser la mémoire de celui-ci.
const arriveesMax = () => (limiteOctets() || 1024 ** 3) * 1.5;
let octetsEnCours = 0;

/** Ce que l'appareil signe avec l'identité de la personne : le départ voulu, et vers où. */
export const texteRedirection = ({ id, de, vers }) => ['comet-demenagement-v1', id, String(de).toLowerCase(), String(vers).toLowerCase()].join('\n');

const maj = (table, id, champs) => {
  const cols = Object.keys(champs);
  db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, maj_le = datetime('now') WHERE id = ?`).run(...cols.map((c) => champs[c]), id);
};

// ═══ DÉPART (serveur A) ══════════════════════════════════════════════════════

export function departEnCours(userId) {
  return db.prepare("SELECT id, de, vers, domaine, etat, cree_le AS creeLe FROM demenagement_departs WHERE user_id = ? AND etat NOT IN ('termine', 'annule') ORDER BY cree_le DESC LIMIT 1").get(userId) || null;
}

/** 1. La personne annonce sa nouvelle adresse ; A demande à B s'il l'accueille. */
export async function annoncerDepart(user, versBrut) {
  if (!domaineLocal()) throw new AppError('Ce serveur n’est pas relié aux autres serveurs Crymios (fédération éteinte).', { status: 409, code: 'federation_inactive' });
  const de = adresseDe(user);
  if (!de) throw new AppError('Votre compte n’a pas d’adresse joignable depuis les autres serveurs.', { status: 409, code: 'sans_adresse' });
  if (!user.sign_public_key || !user.public_key) throw new AppError('Votre compte n’a pas encore d’identité de signature : ouvrez votre courrier une fois, puis recommencez.', { status: 409, code: 'sans_identite' });
  const p = decouper(versBrut);
  if (!p || !DOMAINE_VALIDE.test(p.domaine) || p.domaine === domaineLocal()) throw new AppError('Donnez votre adresse sur l’autre serveur, par exemple prenom@entreprise.fr.');
  db.prepare("UPDATE demenagement_departs SET etat = 'annule', maj_le = datetime('now') WHERE user_id = ? AND etat IN ('annonce', 'confirme')").run(user.id);

  const id = randomUUID();
  const jeton = randomBytes(32).toString('hex');
  let rep;
  try {
    rep = await appelSigne(p.domaine, '/v1/arrivee/annonce', {
      id, de, vers: p.adresse, nom: user.display_name, cle: user.public_key, cleSignature: user.sign_public_key, jeton,
    });
  } catch (e) {
    throw new AppError(`Le serveur ${p.domaine} n’a pas pu être joint : ${e.message}`, { status: 502, code: 'arrivee_injoignable' });
  }
  if (rep.statut !== 200 || !rep.json?.ok) {
    throw new AppError(rep.json?.error || `Le serveur ${p.domaine} refuse cette arrivée.`, { status: 409, code: 'arrivee_refusee' });
  }
  db.prepare('INSERT INTO demenagement_departs (id, user_id, de, vers, domaine, jeton) VALUES (?, ?, ?, ?, ?, ?)').run(id, user.id, de, p.adresse, p.domaine, jeton);
  const serveur = pair(p.domaine);
  return { id, de, vers: p.adresse, domaine: p.domaine, site: siteDe(serveur), empreinte: serveur?.cle ? empreinte(serveur.cle) : null, texte: texteRedirection({ id, de, vers: p.adresse }) };
}

// L'adresse où ouvrir Crymios sur le serveur d'arrivée (l'origine de son API fédérée).
const siteDe = (serveur) => { try { return serveur?.api ? new URL(serveur.api).origin : null; } catch { return null; } };

/**
 * Où en est un départ, sans session (elles sont fermées à la confirmation) : l'identifiant,
 * aléatoire et connu du seul appareil qui a lancé le départ, sert de laissez-passer.
 */
export function etatDepart(id) {
  const d = db.prepare('SELECT id, vers, domaine, etat FROM demenagement_departs WHERE id = ?').get(String(id || ''));
  return d ? { etat: d.etat, vers: d.vers, domaine: d.domaine, site: siteDe(pair(d.domaine)) } : null;
}

/**
 * 2. Confirmation : appelée DANS securityChange (preuve faite), synchrone. Vérifie la signature
 * de l'appareil. L'appel à B (« prêt ») se fait ensuite, hors transaction.
 */
export function confirmerDepart(user, id, signature) {
  const d = db.prepare("SELECT * FROM demenagement_departs WHERE id = ? AND user_id = ? AND etat = 'annonce'").get(String(id || ''), user.id);
  if (!d) throw new AppError('Aucun départ à confirmer : recommencez.', { status: 404, code: 'depart_introuvable' });
  if (!verifier(user.sign_public_key, texteRedirection(d), signature)) throw new AppError('La signature de votre appareil ne correspond pas.', { status: 400, code: 'signature_invalide' });
  maj('demenagement_departs', d.id, { etat: 'confirme', signature });
  return d;
}

/** 2 bis. Dire à B que tout est prêt : il vient chercher le paquet. */
export async function prevenirArrivee(id) {
  const d = db.prepare('SELECT * FROM demenagement_departs WHERE id = ?').get(id);
  const rep = await appelSigne(d.domaine, '/v1/arrivee/pret', { id: d.id, jeton: d.jeton, signature: d.signature });
  if (rep.statut !== 200 || !rep.json?.ok) throw new AppError(rep.json?.error || 'Le serveur d’arrivée n’a pas accepté le transfert.', { status: 502 });
  return rep.json;
}

const departDe = (emetteur, o) => {
  const d = db.prepare("SELECT * FROM demenagement_departs WHERE id = ? AND etat IN ('confirme', 'transfert')").get(String(o?.id || ''));
  // Le jeton ET le serveur : seul le serveur que la personne a choisi lit son paquet.
  if (!d || d.domaine !== emetteur || typeof o.jeton !== 'string' || o.jeton !== d.jeton) throw new ErreurFederation('Déménagement inconnu.', 'inconnu', 404);
  return d;
};

/** 3. B tire une page du paquet (requête fédérée signée). */
export function servirPage(emetteur, o) {
  const d = departDe(emetteur, o);
  if (d.etat !== 'transfert') maj('demenagement_departs', d.id, { etat: 'transfert' });
  const curseur = o.curseur == null ? null : Number(o.curseur);
  return pageDuPaquet(d.user_id, Number.isFinite(curseur) ? curseur : null);
}

/**
 * 4. B a reconstruit le compte : A redirige l'ancienne adresse et efface les données.
 * Le compte devient le correspondant distant de la nouvelle adresse (mêmes clés : le courrier
 * que d'autres comptes d'ici lui ont envoyé se lit et se vérifie toujours) ; l'ancienne
 * adresse reste un ALIAS vers lui, donc réservée et redirigée.
 */
export function terminerDepart(emetteur, o) {
  const d = departDe(emetteur, o);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(d.user_id);
  const p = decouper(d.vers);
  db.exec('BEGIN IMMEDIATE');
  try {
    let cible = u.id;
    const existant = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(p.adresse, u.id);
    if (existant) {
      // Quelqu'un d'ici lui avait déjà écrit à sa nouvelle adresse : une seule fiche.
      cible = existant.id;
      db.prepare('UPDATE messages SET sender_id = ? WHERE sender_id = ?').run(cible, u.id);
      db.prepare('UPDATE recipients SET user_id = ? WHERE user_id = ?').run(cible, u.id);
      db.prepare('UPDATE aliases SET owner_id = ? WHERE owner_id = ?').run(cible, u.id);
    }
    // Données personnelles : parties avec le compte.
    for (const [t, c] of [['mail_items', 'user_id'], ['message_keys', 'user_id'], ['contacts', 'owner_id'], ['events', 'owner_id'],
      ['tasks', 'owner_id'], ['notes', 'owner_id'], ['board_cards', 'owner_id'], ['templates', 'owner_id'], ['vault_entries', 'owner_id'],
      ['mail_categories', 'user_id'], ['mail_rules', 'user_id'], ['sessions', 'user_id']]) {
      db.prepare(`DELETE FROM ${t} WHERE ${c} = ?`).run(u.id);
    }
    for (const t of ['passkeys', 'passkey_challenges', 'appareils', 'agenda_invitations']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) db.prepare(`DELETE FROM ${t} WHERE ${t === 'agenda_invitations' ? 'membre_id' : 'user_id'} = ?`).run(u.id);
    }
    const ancienne = u.email;
    if (cible === u.id) {
      db.prepare(`UPDATE users SET email = ?, distant_domaine = ?, password_hash = '!', password_set = 0, enc_private_key = NULL,
        enc_sign_key = NULL, kdf = NULL, totp_enabled = 0, totp_secret = NULL, recovery_codes = NULL, is_admin = 0,
        org_id = NULL, org_name = NULL, org_role = NULL, listed = 0, auth_version = auth_version + 1 WHERE id = ?`).run(p.adresse, p.domaine, u.id);
    } else {
      // Plus de fiche à garder : une ligne inerte, au nom réservé, que plus rien ne désigne.
      db.prepare(`UPDATE users SET email = ?, distant_domaine = ?, password_hash = '!', password_set = 0, enc_private_key = NULL,
        enc_sign_key = NULL, kdf = NULL, listed = 0, auth_version = auth_version + 1 WHERE id = ?`).run(`demenage-${u.id}@demenage.invalid`, p.domaine, u.id);
    }
    db.prepare("INSERT INTO aliases (owner_id, alias_email, label, active) VALUES (?, ?, 'Déménagé', 1)").run(cible, ancienne);
    maj('demenagement_departs', d.id, { etat: 'termine' });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ok: true };
}

/** L'ancienne adresse d'un compte parti : sa nouvelle adresse, ou null. */
export function nouvelleAdresse(adresseInterne) {
  for (const v of variantes(adresseInterne)) {
    const r = db.prepare(`SELECT u.email FROM aliases a JOIN users u ON u.id = a.owner_id
      WHERE a.alias_email = ? AND a.active = 1 AND a.label = 'Déménagé' AND u.distant_domaine IS NOT NULL`).get(v);
    if (r) return r.email;
  }
  return null;
}

// ═══ ARRIVÉE (serveur B) ═════════════════════════════════════════════════════

/** Ce serveur accueille-t-il des comptes venus d'ailleurs ? */
export function arriveesOuvertes() {
  const v = String(process.env.COMET_ARRIVEES || '').trim().toLowerCase();
  if (v === 'ouvertes') return true;
  if (v === 'fermees') return false;
  return INSCRIPTION_OUVERTE;
}

const chaine = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

/** 1. A annonce une arrivée (requête fédérée signée). */
export function recevoirAnnonce(emetteur, o) {
  if (!arriveesOuvertes()) throw new ErreurFederation('Ce serveur n’accueille pas de comptes venus d’un autre serveur.', 'arrivees_fermees', 403);
  const de = decouper(o?.de);
  const vers = decouper(o?.vers);
  if (!de || de.domaine !== emetteur) throw new ErreurFederation(`L'adresse de départ doit être une adresse de ${emetteur}.`, 'usurpation', 403);
  if (!vers || vers.domaine !== domaineLocal()) throw new ErreurFederation('Cette adresse n’est pas de ce serveur.', 'requete');
  if (![o.id, o.jeton].every((x) => chaine(x, 200)) || !chaine(o.cle, 2000) || !chaine(o.cleSignature, 200)) throw new ErreurFederation('Annonce incomplète.', 'requete');
  const email = adresseNouvelle(vers.local);
  if (adresseReservee(email)) throw new ErreurFederation(`Le nom « ${vers.local} » est déjà pris sur ${domaineLocal()}.`, 'adresse_prise', 409);
  db.prepare("UPDATE demenagement_arrivees SET etat = 'echec', erreur = 'remplacée', maj_le = datetime('now') WHERE email = ? AND domaine = ? AND etat IN ('annonce', 'pret')").run(email, emetteur); // jamais celle d'un autre serveur (F-C32DC0)
  if (db.prepare('SELECT 1 FROM demenagement_arrivees WHERE id = ? AND domaine <> ?').get(o.id, emetteur)) throw new ErreurFederation('Ce numéro d’arrivée est déjà utilisé.', 'requete', 409);
  db.prepare('INSERT OR REPLACE INTO demenagement_arrivees (id, de, domaine, vers, email, nom, cle, cle_signature, jeton) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(o.id, de.adresse, emetteur, vers.adresse, email, String(o.nom || '').slice(0, 80), o.cle, o.cleSignature, o.jeton);
  return { ok: true };
}

/** 2. A dit que tout est prêt : on vérifie la redirection signée, puis on va chercher. */
export function recevoirPret(emetteur, o) {
  const a = db.prepare("SELECT * FROM demenagement_arrivees WHERE id = ? AND etat = 'annonce'").get(String(o?.id || ''));
  if (!a || a.domaine !== emetteur || o.jeton !== a.jeton) throw new ErreurFederation('Arrivée inconnue.', 'inconnu', 404);
  if (!verifier(a.cle_signature, texteRedirection({ id: a.id, de: a.de, vers: a.vers }), o.signature)) {
    throw new ErreurFederation('La redirection n’est pas signée par la personne qui déménage.', 'signature', 403);
  }
  maj('demenagement_arrivees', a.id, { etat: 'pret' });
  setImmediate(() => { tirer(a.id).catch((e) => console.error('[demenagement] arrivée :', e.message)); });
  return { ok: true };
}

/** 3. Tirer le paquet, page par page, puis reconstruire et prévenir le départ. */
export async function tirer(id) {
  const a = db.prepare('SELECT * FROM demenagement_arrivees WHERE id = ?').get(id);
  if (!a || !['pret', 'transfert'].includes(a.etat)) return null;
  maj('demenagement_arrivees', a.id, { etat: 'transfert' });
  let octets = 0;
  try {
    const pages = [];
    let curseur = null;
    for (let i = 0; i < 100_000; i++) {
      const rep = await appelSigne(a.domaine, '/v1/demenagement/page', { id: a.id, jeton: a.jeton, curseur }, { reponseMax: PAGE_REPONSE_MAX, delai: PAGE_DELAI });
      if (rep.statut !== 200 || !rep.json?.page) throw new Error(rep.json?.error || `page refusée (${rep.statut})`);
      octets += rep.corps.length; octetsEnCours += rep.corps.length;
      if (octetsEnCours > arriveesMax()) throw new Error('compte trop volumineux pour ce serveur');
      pages.push(i ? rep.corps : rep.json.page); // le courrier reste en octets : il est relu page par page
      const { suivant } = rep.json;
      if (suivant == null) break;
      if (!Number.isSafeInteger(suivant) || (i && (suivant <= curseur || !rep.json.page.items?.length))) throw new Error('le paquet n’avance pas');
      curseur = suivant;
    }
    // Le paquet doit être celui de la personne annoncée : mêmes clés que celles signées.
    const c = pages[0]?.compte || {};
    if (c.public_key !== a.cle || c.sign_public_key !== a.cle_signature) throw new Error('le paquet ne correspond pas aux clés annoncées');
    const r = reconstruire(pages, { email: a.email });
    maj('demenagement_arrivees', a.id, { etat: 'termine', user_id: r.userId, erreur: null });
    for (let essai = 0; essai < 5; essai++) {
      try {
        const fin = await appelSigne(a.domaine, '/v1/demenagement/termine', { id: a.id, jeton: a.jeton });
        if (fin.statut === 200) break;
      } catch { /* on réessaie */ }
      await new Promise((ok) => setTimeout(ok, 2000 * (essai + 1)));
    }
    return r;
  } catch (e) {
    maj('demenagement_arrivees', a.id, { etat: 'echec', erreur: String(e.message || e).slice(0, 500) });
    throw e;
  } finally { octetsEnCours -= octets; }
}

export const arrivee = (id) => db.prepare('SELECT id, de, vers, email, etat, erreur, user_id AS userId FROM demenagement_arrivees WHERE id = ?').get(id) || null;
