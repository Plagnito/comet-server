import { createHash, timingSafeEqual } from 'node:crypto';
import { db } from '../db.js';

/**
 * DÉPÔT OPAQUE — box maison, étape 3, livraison 1 (docs/box-maison.md).
 *
 * Des boîtes désignées par un numéro aléatoire, pas par une adresse. Celui qui garde une
 * boîte (le central en secours, ou une box) ne sait pas à qui elle sert : il ne voit qu'un
 * numéro, des objets chiffrés, leurs tailles et leurs heures.
 *
 * Conçu d'après la recherche ECLIPSE-16 (PR de recherche #34) :
 *  - **droits séparés** : déposer, lire, supprimer, gérer. Chacun est un secret de 32 octets
 *    tiré par le PROPRIÉTAIRE ; le serveur ne reçoit et ne garde que leur empreinte SHA-256.
 *    Un droit n'en implique aucun autre (déposer ne permet pas de lire, lire ne permet pas
 *    de supprimer, gérer ne permet pas de lire).
 *  - **une boîte par correspondant** (choix du propriétaire, pas du serveur) : deux
 *    correspondants ne partagent pas de numéro, leurs dépôts ne se recoupent pas par lui.
 *  - **dépôt idempotent** : le même objet redéposé (même numéro, même empreinte) ne fait
 *    rien ; un contenu différent sous le même numéro est refusé. Après suppression, une
 *    **tombe** garde l'empreinte : un vieux dépôt rejoué ne ressuscite pas le message.
 *  - **erreurs indiscernables** : boîte inconnue et droit faux rendent la même réponse ;
 *    on ne peut pas sonder l'existence d'une boîte. Et un redépôt rend la même réponse
 *    que l'objet attende encore ou ait été relevé : le dépôt n'est pas un accusé de lecture.
 *  - **curseur propre à la boîte** : la pagination compte les objets de CETTE boîte, pas
 *    ceux de tout le serveur (relecture du 23/11, docs/box-maison.md).
 *  - **anti-abus** : un plafond de créations par jour et par créateur (un compteur, sans
 *    lien vers les boîtes créées), et un plafond de stockage pour tout le dépôt.
 *
 * ⚠️ Ce que ce n'est PAS (contre-exemples de la recherche, à dire tels quels) :
 *  - pas d'anonymat : l'hébergeur voit l'adresse IP, les heures et les tailles, et des
 *    hébergeurs complices peuvent recouper un même numéro de boîte ;
 *  - pas de garantie contre l'OMISSION : un hébergeur hostile peut ne pas rendre un objet,
 *    et le premier contact ne le détecte pas ;
 *  - la création d'une boîte au central est authentifiée (anti-abus) : le central relie
 *    donc le compte à la boîte AU MOMENT DE LA CRÉATION. Des tickets non traçables sont la
 *    piste de la recherche pour s'en défaire.
 *
 * Désactivé par défaut : les routes n'existent que si COMET_DEPOT_OPAQUE=1.
 */

export const depotActif = () => process.env.COMET_DEPOT_OPAQUE === '1';

/** Transit maximal d'un objet (décision du 22/11 : 30 jours, puis effacement). */
export const JOURS_TRANSIT = 30;
/** Une tombe survit au-delà du transit, pour qu'aucun rejeu ne tombe hors de sa fenêtre. */
export const JOURS_TOMBE = JOURS_TRANSIT + 30;
export const OBJET_MAX = 1024 * 1024; // octets, après décodage
export const QUOTA_DEFAUT = 50 * 1024 * 1024;
const entier = (v, defaut) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : defaut; };
/** Boîtes qu'un même créateur (compte ou box) peut ouvrir par jour. Une box en ouvre une par correspondant. */
export const creationsParJour = () => entier(process.env.COMET_DEPOT_CREATIONS_JOUR, 200);
/** Octets gardés par tout le dépôt, toutes boîtes confondues : 50 Mo × N boîtes ne doit pas remplir le disque. */
export const stockageTotal = () => entier(process.env.COMET_DEPOT_TOTAL_OCTETS, 5 * 1024 ** 3);

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const DROITS = ['depot', 'lecture', 'suppression', 'gestion'];

db.exec(`
  CREATE TABLE IF NOT EXISTS depot_boites (
    boite         TEXT PRIMARY KEY,           -- 32 octets aléatoires, en hex
    epoque        INTEGER NOT NULL DEFAULT 1,
    h_depot       TEXT NOT NULL,
    h_lecture     TEXT NOT NULL,
    h_suppression TEXT NOT NULL,
    h_gestion     TEXT NOT NULL,
    quota         INTEGER NOT NULL,
    utilise       INTEGER NOT NULL DEFAULT 0,
    revoquee      INTEGER NOT NULL DEFAULT 0,
    cree_a        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS depot_objets (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    boite     TEXT NOT NULL,
    objet     TEXT NOT NULL,
    empreinte TEXT NOT NULL,
    chiffre   BLOB NOT NULL,
    taille    INTEGER NOT NULL,
    depose_a  TEXT NOT NULL DEFAULT (datetime('now')),
    expire_a  TEXT NOT NULL,
    UNIQUE(boite, objet)
  );
  CREATE INDEX IF NOT EXISTS idx_depot_objets_expire ON depot_objets(expire_a);
  CREATE TABLE IF NOT EXISTS depot_tombes (
    boite      TEXT NOT NULL,
    objet      TEXT NOT NULL,
    empreinte  TEXT NOT NULL,
    oublie_a   TEXT NOT NULL,
    PRIMARY KEY (boite, objet)
  );
  -- Combien de boîtes un créateur a ouvertes CE jour-là. Un compteur, rien de plus : on ne
  -- garde pas QUELLES boîtes, le lien compte-boîte ne survit pas à la création.
  CREATE TABLE IF NOT EXISTS depot_creations (
    createur TEXT NOT NULL,
    jour     TEXT NOT NULL,
    n        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (createur, jour)
  );
`);
// Rang d'un objet DANS sa boîte (relecture du 23/11). Le curseur de lecture était le numéro
// de séquence de toute la table : entre deux lectures, un lecteur mesurait le trafic de toutes
// les autres boîtes. Les objets d'avant la migration gardent leur numéro, qui reste croissant.
{
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols('depot_boites').includes('compteur')) db.exec('ALTER TABLE depot_boites ADD COLUMN compteur INTEGER NOT NULL DEFAULT 0');
  if (!cols('depot_objets').includes('rang')) {
    db.exec('ALTER TABLE depot_objets ADD COLUMN rang INTEGER');
    db.exec('UPDATE depot_objets SET rang = seq WHERE rang IS NULL');
    db.exec('UPDATE depot_boites SET compteur = MAX(compteur, COALESCE((SELECT MAX(rang) FROM depot_objets o WHERE o.boite = depot_boites.boite), 0))');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_depot_objets_rang ON depot_objets(boite, rang)');
}

// ── Étape 4 : les comptes qui reçoivent CHEZ UN PROCHE (sans box à eux) ──────
// Le serveur ne retient la copie d'un destinataire servi par dépôt (`deposes`, routes/mail.js)
// que si quelqu'un relèvera ses boîtes. Une box se voit (table boxes) ; l'appareil d'un invité,
// lui, se signale à chaque relève. Muet plus de 7 jours (appareil perdu, données effacées),
// le serveur recommence à garder une copie : aucun message ne tombe dans des boîtes que
// personne ne relève plus. Ce que le central apprend : ce compte reçoit chez un proche, et
// son appareil a relevé tel jour — rien sur le proche, ses boîtes ni ses correspondants.
db.exec(`CREATE TABLE IF NOT EXISTS depot_invites (
  user_id INTEGER PRIMARY KEY,
  vu_a    TEXT NOT NULL
)`);
export const JOURS_INVITE_MUET = 7;
export function signalerInvite(userId, actif) {
  if (actif) db.prepare("INSERT INTO depot_invites (user_id, vu_a) VALUES (?, datetime('now')) ON CONFLICT(user_id) DO UPDATE SET vu_a = excluded.vu_a").run(userId);
  else db.prepare('DELETE FROM depot_invites WHERE user_id = ?').run(userId);
}
export const inviteActif = (userId) => !!db.prepare(`SELECT 1 FROM depot_invites WHERE user_id = ? AND vu_a > datetime('now', '-' || ? || ' days')`).get(userId, JOURS_INVITE_MUET);

// ── Le CARNET d'un invité, scellé pour lui seul ──────────────────────────────
// Ce qui lui permet de reprendre sur un autre appareil (téléphone perdu, remplacé) : le code
// d'invitation, la clé de son appareil, les droits de ses boîtes chez le proche et ceux de sa
// sauvegarde. Chiffré par l'application avec la clé du COMPTE (comme le coffre) : le serveur
// garde des octets qu'il ne lit pas, et ne garde aucun courrier. `appareil` est un numéro tiré
// par l'appareil qui reçoit : un seul reçoit à la fois, et celui qui a été remplacé le découvre
// au refus de sa prochaine écriture (409).
db.exec(`CREATE TABLE IF NOT EXISTS depot_invites_carnets (
  user_id  INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  scelle   TEXT NOT NULL,
  appareil TEXT NOT NULL,
  maj_a    TEXT NOT NULL
)`);
export const CARNET_MAX = 512 * 1024;
const HEX32_APPAREIL = /^[0-9a-f]{32}$/;
const champ = (x, n) => typeof x === 'string' && x.length > 0 && x.length <= n;

/** { scelle, appareil, majLe } ou null. */
export function lireCarnetInvite(userId) {
  const r = db.prepare('SELECT * FROM depot_invites_carnets WHERE user_id = ?').get(userId);
  return r ? { scelle: JSON.parse(r.scelle), appareil: r.appareil, majLe: r.maj_a } : null;
}

/**
 * Garde le carnet scellé. Refusé (409) s'il appartient à un AUTRE appareil, sauf `reprendre` :
 * l'utilisateur a choisi de reprendre la réception ici, l'ancien appareil cesse de recevoir.
 */
export function ecrireCarnetInvite(userId, { scelle, appareil, reprendre = false }) {
  if (!HEX32_APPAREIL.test(String(appareil))) throw new RefusDepot(400, 'Numéro d’appareil invalide.');
  if (!scelle || !champ(scelle.ciphertext, CARNET_MAX) || !champ(scelle.iv, 64) || !champ(scelle.encKey, 4096)) {
    throw new RefusDepot(400, 'Carnet scellé invalide.');
  }
  const texte = JSON.stringify({ ciphertext: scelle.ciphertext, iv: scelle.iv, encKey: scelle.encKey });
  if (texte.length > CARNET_MAX) throw new RefusDepot(413, 'Carnet trop gros.');
  const actuel = db.prepare('SELECT appareil FROM depot_invites_carnets WHERE user_id = ?').get(userId);
  if (actuel && actuel.appareil !== appareil && !reprendre) throw new RefusDepot(409, 'Un autre appareil reçoit désormais chez ce proche.');
  db.prepare(`INSERT INTO depot_invites_carnets (user_id, scelle, appareil, maj_a) VALUES (?, ?, ?, datetime('now'))
              ON CONFLICT(user_id) DO UPDATE SET scelle = excluded.scelle, appareil = excluded.appareil, maj_a = excluded.maj_a`)
    .run(userId, texte, appareil);
  return { appareil, majLe: db.prepare('SELECT maj_a FROM depot_invites_carnets WHERE user_id = ?').get(userId).maj_a };
}

/** Oublie le carnet, seulement si c'est bien celui de cet appareil (409 sinon). */
export function oublierCarnetInvite(userId, appareil) {
  const actuel = db.prepare('SELECT appareil FROM depot_invites_carnets WHERE user_id = ?').get(userId);
  if (!actuel) return { oublie: false };
  if (actuel.appareil !== String(appareil)) throw new RefusDepot(409, 'Un autre appareil reçoit désormais chez ce proche.');
  db.prepare('DELETE FROM depot_invites_carnets WHERE user_id = ?').run(userId);
  return { oublie: true };
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
const egal = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Erreur unique : on ne distingue pas une boîte absente d'un droit faux. */
export class RefusDepot extends Error {
  constructor(statut = 404, message = 'Introuvable.') { super(message); this.statut = statut; }
}
const introuvable = () => new RefusDepot(404, 'Introuvable.');

/**
 * Le droit présenté ouvre-t-il cette boîte pour cet usage ? On compare toujours, même pour
 * une boîte absente (empreinte factice), pour ne pas répondre plus vite à un numéro inconnu.
 */
function autoriser(boite, droit, secret) {
  const b = HEX64.test(String(boite)) ? db.prepare('SELECT * FROM depot_boites WHERE boite = ?').get(boite) : null;
  const attendu = b ? b[`h_${droit}`] : '0'.repeat(64);
  const presente = HEX64.test(String(secret)) ? sha(Buffer.from(secret, 'hex')) : 'x'.repeat(64);
  const ok = egal(attendu, presente);
  if (!b || b.revoquee || !ok) throw introuvable();
  return b;
}

/**
 * Vérifie un droit sans rien faire d'autre (même refus 404 que les opérations). Sert à une box
 * qui doit savoir si le demandeur détient le droit AVANT de lui opposer un quota ou un débit :
 * sinon « invitation pleine » répondrait à qui n'a aucun droit sur la boîte.
 */
export function verifierDroit(boite, droit, secret) {
  if (!DROITS.includes(droit)) throw introuvable();
  autoriser(boite, droit, secret);
}

/**
 * Crée une boîte. Le propriétaire a tiré lui-même le numéro et les quatre secrets : il n'en
 * envoie que les EMPREINTES. Le serveur ne peut donc pas se servir des droits, ni les
 * divulguer s'il est compromis.
 */
export function creerBoite({ boite, empreintes, quota = QUOTA_DEFAUT, createur = null, quotaMax = QUOTA_DEFAUT }) {
  if (!HEX64.test(String(boite))) throw new RefusDepot(400, 'Numéro de boîte invalide (32 octets en hex).');
  for (const d of DROITS) if (!HEX64.test(String(empreintes?.[d]))) throw new RefusDepot(400, `Empreinte du droit « ${d} » invalide.`);
  if (new Set(DROITS.map((d) => empreintes[d])).size !== DROITS.length) throw new RefusDepot(400, 'Chaque droit doit avoir son propre secret.');
  // `quotaMax` : seule une box le relève, pour la boîte où un invité garde sa sauvegarde
  // (server/box/invites.js) ; le central s'en tient à QUOTA_DEFAUT.
  const plafond = Math.max(Number(quotaMax) || QUOTA_DEFAUT, 1024);
  const q = Math.min(Math.max(Number(quota) || QUOTA_DEFAUT, 1024), plafond);
  // `createur` : le central compte par compte ou par box ; une box chez soi ne se limite pas.
  const jour = new Date().toISOString().slice(0, 10);
  if (createur && (db.prepare('SELECT n FROM depot_creations WHERE createur = ? AND jour = ?').get(createur, jour)?.n || 0) >= creationsParJour()) {
    throw new RefusDepot(429, 'Trop de boîtes ouvertes aujourd’hui.');
  }
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO depot_boites (boite, h_depot, h_lecture, h_suppression, h_gestion, quota)
                VALUES (?, ?, ?, ?, ?, ?)`).run(boite, empreintes.depot, empreintes.lecture, empreintes.suppression, empreintes.gestion, q);
    if (createur) {
      db.prepare(`INSERT INTO depot_creations (createur, jour, n) VALUES (?, ?, 1)
                  ON CONFLICT(createur, jour) DO UPDATE SET n = n + 1`).run(createur, jour);
    }
    db.exec('COMMIT');
  } catch {
    db.exec('ROLLBACK');
    // Collision d'un numéro de 256 bits : impossible par hasard, donc une tentative de
    // s'approprier une boîte existante. Même réponse qu'un numéro déjà pris, rien de plus.
    throw new RefusDepot(409, 'Numéro de boîte déjà pris.');
  }
  return { boite, epoque: 1, quota: q };
}

/** Échéance d'un objet qui ne doit pas expirer (la sauvegarde d'un invité chez une box). */
export const SANS_ECHEANCE = '9999-12-31 00:00:00';

/**
 * Dépose un objet chiffré. Idempotent ; un contenu différent sous le même numéro est refusé.
 * `sansEcheance` : l'objet n'expire pas. Seule une box le demande, pour la boîte de sauvegarde
 * d'un invité ; aucune route du central ne le transmet (le central ne garde rien au-delà du transit).
 */
export function deposer({ boite, secret, objet, chiffre, ttlJours = JOURS_TRANSIT, sansEcheance = false }) {
  const b = autoriser(boite, 'depot', secret);
  if (!HEX32.test(String(objet))) throw new RefusDepot(400, 'Numéro d’objet invalide (16 octets en hex).');
  const octets = Buffer.from(String(chiffre || ''), 'base64');
  if (!octets.length) throw new RefusDepot(400, 'Objet vide.');
  if (octets.length > OBJET_MAX) throw new RefusDepot(413, 'Objet trop gros.');
  const empreinte = sha(octets);
  const jours = Math.min(Math.max(Number(ttlJours) || JOURS_TRANSIT, 1), JOURS_TRANSIT);

  const tombe = db.prepare('SELECT empreinte FROM depot_tombes WHERE boite = ? AND objet = ?').get(boite, objet);
  if (tombe) {
    // Déjà reçu puis effacé : un rejeu identique est un succès sans effet, pas une résurrection.
    // MÊME réponse que s'il attendait encore : dire « effacé » apprendrait à l'expéditeur que le
    // destinataire a relevé sa boîte (un accusé de lecture que personne n'a demandé).
    if (tombe.empreinte === empreinte) return { objet, deja: true };
    throw new RefusDepot(409, 'Ce numéro d’objet a déjà servi.');
  }
  const existant = db.prepare('SELECT empreinte FROM depot_objets WHERE boite = ? AND objet = ?').get(boite, objet);
  if (existant) {
    if (existant.empreinte === empreinte) return { objet, deja: true };
    throw new RefusDepot(409, 'Ce numéro d’objet a déjà servi.');
  }
  if (b.utilise + octets.length > b.quota) throw new RefusDepot(507, 'Boîte pleine.');
  const total = db.prepare('SELECT COALESCE(SUM(utilise), 0) AS n FROM depot_boites').get().n;
  if (total + octets.length > stockageTotal()) throw new RefusDepot(507, 'Dépôt saturé.');
  db.exec('BEGIN');
  try {
    const { compteur: rang } = db.prepare('UPDATE depot_boites SET utilise = utilise + ?, compteur = compteur + 1 WHERE boite = ? RETURNING compteur').get(octets.length, boite);
    if (sansEcheance) {
      db.prepare(`INSERT INTO depot_objets (boite, objet, empreinte, chiffre, taille, expire_a, rang)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(boite, objet, empreinte, octets, octets.length, SANS_ECHEANCE, rang);
    } else {
      db.prepare(`INSERT INTO depot_objets (boite, objet, empreinte, chiffre, taille, expire_a, rang)
                  VALUES (?, ?, ?, ?, ?, datetime('now', '+' || ? || ' days'), ?)`).run(boite, objet, empreinte, octets, octets.length, jours, rang);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { objet, deja: false };
}

/**
 * Lit une boîte : les objets déposés après le curseur. Le curseur est opaque pour le
 * client (il le renvoie tel quel) ; il ne sert qu'à paginer CETTE boîte.
 */
export function lire({ boite, secret, apres = '', limite = 100 }) {
  autoriser(boite, 'lecture', secret);
  const depuis = Number.parseInt(Buffer.from(String(apres || ''), 'base64url').toString() || '0', 10) || 0;
  const lim = Math.min(Math.max(Number(limite) || 100, 1), 500);
  const lignes = db.prepare(`SELECT rang, objet, chiffre, taille, depose_a FROM depot_objets
                             WHERE boite = ? AND rang > ? AND expire_a > datetime('now') ORDER BY rang LIMIT ?`).all(boite, depuis, lim);
  const dernier = lignes.length ? lignes[lignes.length - 1].rang : depuis;
  return {
    objets: lignes.map((l) => ({ objet: l.objet, taille: l.taille, deposeA: l.depose_a, chiffre: Buffer.from(l.chiffre).toString('base64') })),
    curseur: Buffer.from(String(dernier)).toString('base64url'),
    encore: lignes.length === lim,
  };
}

/** Efface un objet ; sa tombe empêche qu'un rejeu le fasse revenir. */
export function supprimer({ boite, secret, objet }) {
  autoriser(boite, 'suppression', secret);
  const o = db.prepare('SELECT empreinte, taille FROM depot_objets WHERE boite = ? AND objet = ?').get(boite, objet);
  if (!o) return { supprime: false };
  db.exec('BEGIN');
  try {
    db.prepare("INSERT OR REPLACE INTO depot_tombes (boite, objet, empreinte, oublie_a) VALUES (?, ?, ?, datetime('now'))").run(boite, objet, o.empreinte);
    db.prepare('DELETE FROM depot_objets WHERE boite = ? AND objet = ?').run(boite, objet);
    db.prepare('UPDATE depot_boites SET utilise = MAX(utilise - ?, 0) WHERE boite = ?').run(o.taille, boite);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { supprime: true };
}

/**
 * Rotation : de nouveaux secrets remplacent TOUS les anciens, d'un bloc. Sert quand un droit
 * a fuité (un correspondant indélicat, un appareil perdu). Le propriétaire diffuse ensuite
 * le nouveau droit de dépôt à ses correspondants, par message chiffré.
 */
export function tourner({ boite, secret, empreintes }) {
  const b = autoriser(boite, 'gestion', secret);
  for (const d of DROITS) if (!HEX64.test(String(empreintes?.[d]))) throw new RefusDepot(400, `Empreinte du droit « ${d} » invalide.`);
  if (new Set(DROITS.map((d) => empreintes[d])).size !== DROITS.length) throw new RefusDepot(400, 'Chaque droit doit avoir son propre secret.');
  db.prepare(`UPDATE depot_boites SET h_depot = ?, h_lecture = ?, h_suppression = ?, h_gestion = ?, epoque = epoque + 1 WHERE boite = ?`)
    .run(empreintes.depot, empreintes.lecture, empreintes.suppression, empreintes.gestion, boite);
  return { boite, epoque: b.epoque + 1 };
}

/** Ferme une boîte : plus aucun droit n'y vaut, ses objets sont effacés. */
export function fermer({ boite, secret }) {
  autoriser(boite, 'gestion', secret);
  return fermerParHebergeur(boite);
}

/**
 * Fermeture décidée par celui qui garde la boîte, sans droit de gestion : une box qui retire
 * son invitation ferme les boîtes ouvertes sous elle (étape 4). Mêmes effets que `fermer`.
 */
export function fermerParHebergeur(boite) {
  if (!HEX64.test(String(boite))) return { fermee: false };
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT OR REPLACE INTO depot_tombes (boite, objet, empreinte, oublie_a)
                SELECT boite, objet, empreinte, datetime('now') FROM depot_objets WHERE boite = ?`).run(boite);
    db.prepare('DELETE FROM depot_objets WHERE boite = ?').run(boite);
    db.prepare('UPDATE depot_boites SET revoquee = 1, utilise = 0 WHERE boite = ?').run(boite);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { fermee: true };
}

/** Balayage : objets au-delà du transit (en tombe), tombes au-delà de leur fenêtre. */
export function purgerDepot() {
  const echus = db.prepare("SELECT boite, objet, empreinte, taille FROM depot_objets WHERE expire_a <= datetime('now')").all();
  for (const o of echus) {
    db.prepare("INSERT OR REPLACE INTO depot_tombes (boite, objet, empreinte, oublie_a) VALUES (?, ?, ?, datetime('now'))").run(o.boite, o.objet, o.empreinte);
    db.prepare('DELETE FROM depot_objets WHERE boite = ? AND objet = ?').run(o.boite, o.objet);
    db.prepare('UPDATE depot_boites SET utilise = MAX(utilise - ?, 0) WHERE boite = ?').run(o.taille, o.boite);
  }
  const tombes = db.prepare("DELETE FROM depot_tombes WHERE oublie_a <= datetime('now', '-' || ? || ' days')").run(JOURS_TOMBE).changes;
  return { echus: echus.length, tombes };
}
