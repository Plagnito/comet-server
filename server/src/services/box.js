import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { db, colonnesContenu } from '../db.js';
import { enregistrerAppareil, accuserReception } from './remisedirecte.js';
import { userForSession } from '../auth.js';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config.js';

/**
 * BOX MAISON — étape 1 : la box comme appareil qui garde le courrier.
 *
 * Le pourquoi est dans `docs/box-maison.md`. Ce fichier est le côté CENTRAL :
 *
 *   1. **Appairage.** L'utilisateur crée depuis ses réglages un jeton de box (`cbx_…`,
 *      montré une seule fois, seul son hachage est gardé). Ce jeton n'ouvre QUE les
 *      routes de la box : relire le journal de SA boîte et accuser réception. Il ne
 *      permet ni d'envoyer, ni de lire la clé privée enveloppée, ni d'agir sur le
 *      compte. La box ne connaît jamais le mot de passe.
 *
 *   2. **Connexion sortante.** La box ouvre elle-même un WebSocket vers le central
 *      (`/api/box/tunnel`) et le garde ouvert : rien à configurer sur la box Internet.
 *
 *   3. **Aiguillage.** Tant que la box est connectée, les LECTURES de la boîte (liste,
 *      compteurs, synchronisation) sont servies par elle, à travers ce tunnel. Le
 *      central passe la demande, rend la réponse, et n'en garde rien.
 *
 *   4. **Oubli (option, désactivée par défaut).** Une fois activé, le central efface sa
 *      copie de chaque message dès que la box a confirmé l'avoir enregistré. Désactivé
 *      par défaut pour la même raison que la remise directe : tant que la sauvegarde
 *      chiffrée de la box n'existe pas (étape 5), perdre la box, c'est perdre ce
 *      courrier-là.
 *
 * ⚠️ Ce que l'étape 1 n'est PAS : le central voit encore passer les métadonnées de la
 * boîte (dossier, expéditeur, date) quand il relaie une lecture, comme il les voit
 * aujourd'hui en les stockant. Le contenu, lui, reste chiffré de bout en bout. Le canal
 * appareil ↔ box chiffré (Noise) est l'étape 2.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS boxes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    nom          TEXT NOT NULL DEFAULT 'Box maison',
    jeton_hash   TEXT NOT NULL UNIQUE,
    appareil_cle TEXT NOT NULL,
    oubli        INTEGER NOT NULL DEFAULT 0,
    curseur      INTEGER NOT NULL DEFAULT 0,
    cree_a       TEXT NOT NULL DEFAULT (datetime('now')),
    vu_a         TEXT
  );
  -- Ce que le central a effacé PARCE QUE la box l'a. Sans cette trace, l'effacement
  -- produirait une « suppression » dans le journal, la box la relirait, et effacerait
  -- sa propre copie : le courrier disparaîtrait des deux côtés, sans une erreur.
  CREATE TABLE IF NOT EXISTS box_oublis (
    user_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
`);

/** Les dossiers que le central garde toujours : il en a besoin pour agir. */
const DOSSIERS_GARDES = ['drafts', 'scheduled'];

// Étape 2 : la clé publique du canal chiffré de la box (X25519, 32 octets en base64), et le
// certificat que le propriétaire a signé avec son identité Ed25519 après avoir comparé le
// code affiché par la box. Le serveur garde l'un et l'autre sans pouvoir forger le second.
// Étape 3 : `relais` = numéro opaque (16 octets) sous lequel la box reçoit des dépôts à travers
// le central (/api/box/relais/<numéro>/depot/v1). Il ne dit rien du compte à qui le lit dans
// un descripteur ; le central, lui, sait à quelle box il mène (limite documentée).
// `suspendue` (audit du 30/11/2026, F-E31D40) : un changement de mot de passe SUSPEND la box
// au lieu de la laisser lire la boîte avec un jeton émis avant. Le jeton reste le même (rien à
// réinstaller), mais n'ouvre plus rien tant que le propriétaire ne l'a pas reprise, preuve à l'appui.
for (const [col, ddl] of [['cle_canal', 'TEXT'], ['certificat', 'TEXT'], ['relais', 'TEXT'], ['suspendue', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(boxes)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE boxes ADD COLUMN ${col} ${ddl}`);
}

/** Durée maximale d'une demande relayée à la box. */
export const DELAI_REQUETE_MS = 15_000;

/** Taille maximale d'une trame du tunnel (une liste de boîte peut être longue). */
export const TAILLE_MAX_TUNNEL = 16 * 1024 * 1024;

const PREFIXE = 'cbx_';
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const egal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ── Appairage ──────────────────────────────────────────────────────────────

/**
 * Crée (ou remplace) la box d'un compte. Rend le jeton en clair UNE fois.
 *
 * Remplacer plutôt qu'en ajouter une seconde : à l'étape 1 une seule box par compte, et
 * un nouveau jeton doit invalider l'ancien (box réinstallée, jeton égaré).
 */
export function creerBox(userId, nom = 'Box maison') {
  const jeton = PREFIXE + randomBytes(32).toString('base64url');
  const cle = `box-${randomUUID()}`;
  const propre = String(nom || '').trim().slice(0, 60) || 'Box maison';
  const ancienne = db.prepare('SELECT appareil_cle FROM boxes WHERE user_id = ?').get(userId);
  db.exec('BEGIN');
  try {
    if (ancienne) {
      db.prepare('DELETE FROM appareils WHERE user_id = ? AND cle = ?').run(userId, ancienne.appareil_cle);
      db.prepare('DELETE FROM boxes WHERE user_id = ?').run(userId);
    }
    db.prepare('INSERT INTO boxes (user_id, nom, jeton_hash, appareil_cle) VALUES (?, ?, ?, ?)')
      .run(userId, propre, sha(jeton), cle);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  // La box figure dans la liste des appareils du compte, comme un téléphone.
  enregistrerAppareil(userId, cle, propre, 'box');
  fermerTunnel(userId, 'remplacee');
  return { jeton, box: etatBox(userId) };
}

/**
 * Retire la box. Le courrier que le central a déjà oublié n'existe plus que sur elle :
 * le retrait ne le rapatrie pas (l'interface le dit avant de confirmer).
 */
export function retirerBox(userId) {
  const b = db.prepare('SELECT appareil_cle FROM boxes WHERE user_id = ?').get(userId);
  if (!b) return false;
  db.prepare('DELETE FROM appareils WHERE user_id = ? AND cle = ?').run(userId, b.appareil_cle);
  db.prepare('DELETE FROM boxes WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM box_oublis WHERE user_id = ?').run(userId);
  fermerTunnel(userId, 'retiree');
  return true;
}

export function etatBox(userId) {
  const b = db.prepare('SELECT * FROM boxes WHERE user_id = ?').get(userId);
  if (!b) return null;
  return {
    nom: b.nom,
    creeeLe: b.cree_a,
    vueLe: b.vu_a,
    connectee: tunnels.has(userId),
    oubli: !!b.oubli,
    suspendue: !!b.suspendue,
    cleCanal: b.cle_canal || null,
    certificat: b.certificat || null,
    // Ce que le central garde encore pour ce compte : à zéro (hors brouillons et envois
    // programmés), la box est la seule à détenir le courrier.
    gardeParLeServeur: db.prepare(
      `SELECT COUNT(*) AS n FROM mail_items WHERE user_id = ? AND folder NOT IN (${DOSSIERS_GARDES.map(() => '?').join(',')})`,
    ).get(userId, ...DOSSIERS_GARDES).n,
  };
}

export function reglerOubli(userId, actif) {
  const r = db.prepare('UPDATE boxes SET oubli = ? WHERE user_id = ?').run(actif ? 1 : 0, userId);
  if (r.changes && actif) oublierCeQueLaBoxA(userId);
  return !!r.changes;
}

/**
 * Suspend la box du compte (changement de mot de passe) : son jeton n'ouvre plus rien jusqu'à
 * `reprendreBox`. Le tunnel est fermé avec 4003 — la box réessaie d'elle-même, et repart quand
 * elle est reprise ; 4001 la ferait s'arrêter pour de bon.
 */
export function suspendreBox(userId) {
  const n = db.prepare('UPDATE boxes SET suspendue = 1 WHERE user_id = ? AND suspendue = 0').run(userId).changes;
  if (n) fermerTunnel(userId, 'suspendue', 4003);
  return n > 0;
}

export function reprendreBox(userId) {
  return db.prepare('UPDATE boxes SET suspendue = 0 WHERE user_id = ?').run(userId).changes > 0;
}

/**
 * Le compte dont ce jeton ouvre la box, ou null. Comparaison en temps constant. Une box
 * suspendue n'est rendue que si l'appelant le demande (pour dire « suspendue » plutôt que
 * « jeton inconnu »).
 */
export function boxDuJeton(jeton, { memeSuspendue = false } = {}) {
  const j = String(jeton || '');
  if (!j.startsWith(PREFIXE)) return null;
  const h = sha(j);
  const b = db.prepare('SELECT * FROM boxes WHERE jeton_hash = ?').get(h);
  if (!b || !egal(b.jeton_hash, h)) return null;
  if (b.suspendue && !memeSuspendue) return null;
  return b;
}

/** Middleware des routes réservées à la box (`Authorization: Bearer cbx_…`). */
export function boxRequise(req, res, next) {
  const h = req.headers.authorization || '';
  const b = boxDuJeton(h.startsWith('Bearer ') ? h.slice(7) : '', { memeSuspendue: true });
  if (!b) return res.status(401).json({ error: 'Jeton de box invalide.' });
  if (b.suspendue) return res.status(403).json({ error: 'Box suspendue après un changement de mot de passe : reprenez-la depuis Paramètres.', code: 'box_suspendue' });
  db.prepare("UPDATE boxes SET vu_a = datetime('now') WHERE id = ?").run(b.id);
  req.box = b;
  next();
}

// ── Réplication : ce que la box relit ───────────────────────────────────────

// Les colonnes d'un compte qu'une box a le droit de recevoir. Une liste BLANCHE : une
// colonne ajoutée demain au compte (un secret, une clé enveloppée…) ne doit pas partir
// chez la box par défaut. Le hachage du mot de passe, en particulier, ne quitte jamais
// le serveur — la box reçoit une chaîne vide à la place.
const COLONNES_COMPTE = [
  'id', 'email', 'display_name', 'avatar_color', 'is_system', 'is_box', 'public_key',
  'sign_public_key', 'distant_domaine', 'cle_changee_le',
];
const colonnesDe = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));

function comptesPublics(ids) {
  const uniq = [...new Set(ids.filter((x) => Number.isInteger(x)))];
  if (!uniq.length) return [];
  const dispo = colonnesDe('users');
  const cols = COLONNES_COMPTE.filter((c) => dispo.has(c));
  return db.prepare(`SELECT ${cols.join(', ')} FROM users WHERE id IN (${uniq.map(() => '?').join(',')})`)
    .all(...uniq).map((u) => ({ ...u, password_hash: '' }));
}

/**
 * Les lignes brutes de la boîte d'un compte, depuis un curseur du journal.
 *
 * Même logique de curseur que `GET /api/mail/sync` (lire le maximum AVANT les données :
 * un doublon se rattrape, une perte non), mais en LIGNES de table plutôt qu'en vue :
 * la box les insère telles quelles dans sa propre base et sert ensuite les mêmes routes
 * que le central, avec le même code.
 */
export function journalPourBox(userId, depuis = 0, limite = 500) {
  const lim = Math.min(Math.max(Number(limite) || 500, 1), 2000);
  const seqMax = db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM mail_changes').get().s;

  let ids; let supprimes = []; let oubliesDuLot = []; let curseur = seqMax; let encore = false;
  if (depuis <= 0) {
    ids = db.prepare('SELECT id FROM mail_items WHERE user_id = ? ORDER BY id').all(userId).map((r) => r.id);
  } else {
    const ch = db.prepare(
      'SELECT seq, item_id AS itemId, kind FROM mail_changes WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?',
    ).all(userId, depuis, lim);
    const dernier = new Map();
    for (const c of ch) dernier.set(c.itemId, c.kind);
    ids = [...dernier].filter(([, k]) => k === 'upsert').map(([id]) => id);
    const oublies = new Set(db.prepare('SELECT item_id FROM box_oublis WHERE user_id = ?').all(userId).map((r) => r.item_id));
    // Une suppression que le central a faite PARCE QUE la box avait le message n'en est
    // pas une pour elle : la lui transmettre lui ferait effacer sa propre copie.
    supprimes = [...dernier].filter(([id, k]) => k === 'delete' && !oublies.has(id)).map(([id]) => id);
    // Et on lui dit lesquels : désormais, elle seule en a la copie, donc c'est à elle
    // d'en accepter les modifications (lu, déplacé, supprimé).
    oubliesDuLot = [...dernier].filter(([id, k]) => k === 'delete' && oublies.has(id)).map(([id]) => id);
    if (ch.length) { curseur = ch[ch.length - 1].seq; encore = curseur < seqMax; }
  }

  const items = ids.length
    ? db.prepare(`SELECT * FROM mail_items WHERE user_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(userId, ...ids)
    : [];
  // Un élément annoncé mais disparu entre-temps : c'est une suppression.
  const trouves = new Set(items.map((i) => i.id));
  for (const id of ids) if (!trouves.has(id)) supprimes.push(id);

  const mids = [...new Set(items.map((i) => i.message_id))];
  const ph = mids.map(() => '?').join(',');
  const messages = mids.length ? db.prepare(`SELECT *, ${colonnesContenu('messages', { strict: true })} FROM messages WHERE id IN (${ph})`).all(...mids) : [];
  const recipients = mids.length ? db.prepare(`SELECT * FROM recipients WHERE message_id IN (${ph})`).all(...mids) : [];
  // Seulement la clé de message de CE compte : celles des autres lecteurs ne la
  // concernent pas, et la box n'a aucune raison de savoir qui d'autre lit le message.
  const cles = mids.length
    ? db.prepare(`SELECT * FROM message_keys WHERE user_id = ? AND message_id IN (${ph})`).all(userId, ...mids)
    : [];
  const comptes = comptesPublics([
    userId,
    ...messages.map((m) => m.sender_id),
    ...recipients.map((r) => r.user_id),
  ]);

  // Étape 3 : les règles de tri et les catégories du compte, en entier à chaque lot (quelques
  // lignes). La box en a besoin pour ranger le courrier qu'elle reçoit par DÉPÔT, que le
  // central ne voit pas passer ; un instantané complet porte aussi les suppressions.
  const tri = {
    regles: db.prepare('SELECT * FROM mail_rules WHERE user_id = ?').all(userId),
    categories: db.prepare('SELECT * FROM mail_categories WHERE user_id = ?').all(userId),
  };

  return { curseur, complet: depuis <= 0, encore, supprimes, oublies: oubliesDuLot, lignes: { comptes, messages, recipients, cles, items }, tri };
}

/**
 * La box confirme avoir écrit ces éléments sur son disque, jusqu'au curseur `jusqua`.
 *
 * L'effacement (si l'option est active) ne touche qu'un élément qui n'a PAS changé
 * depuis ce curseur : sinon, un « lu » posé entre la relève et l'accusé serait effacé
 * avec la copie du central avant que la box ne l'ait vu.
 */
export function accuserParLaBox(box, itemIds, jusqua) {
  const propres = (Array.isArray(itemIds) ? itemIds : []).map(Number).filter(Number.isInteger);
  const curseur = Math.max(Number(jusqua) || 0, 0);
  if (curseur > box.curseur) db.prepare('UPDATE boxes SET curseur = ? WHERE id = ?').run(curseur, box.id);
  // Même accusé pour la remise directe, si elle est active : la box est un appareil.
  const remise = accuserReception(box.user_id, box.appareil_cle, propres);
  const oublies = oublierCeQueLaBoxA(box.user_id);
  return { accuses: propres.length, oublies, purgesRemise: remise.ok ? remise.purges : 0 };
}

/** Efface, côté central, ce que la box détient déjà — seulement si l'option est active. */
export function oublierCeQueLaBoxA(userId) {
  const b = db.prepare('SELECT * FROM boxes WHERE user_id = ?').get(userId);
  if (!b || !b.oubli || !b.curseur) return 0;
  // « Détient » = le dernier changement de l'élément est couvert par le curseur accusé.
  // Un élément sans trace dans le journal (antérieur aux déclencheurs, ou journal
  // compacté) a été transmis par l'instantané complet, couvert lui aussi.
  const murs = db.prepare(`
    SELECT mi.id, mi.message_id FROM mail_items mi
     WHERE mi.user_id = ?
       AND mi.folder NOT IN (${DOSSIERS_GARDES.map(() => '?').join(',')})
       AND COALESCE((SELECT MAX(seq) FROM mail_changes c WHERE c.item_id = mi.id), 0) <= ?
       -- Pièces jointes venues du dehors : leurs octets sont des fichiers du central, que
       -- l'étape 1 ne transmet pas à la box. Effacer le message les rendrait introuvables.
       AND NOT EXISTS (SELECT 1 FROM mail_attachments pj WHERE pj.message_id = mi.message_id)
  `).all(userId, ...DOSSIERS_GARDES, b.curseur);
  let n = 0;
  for (const it of murs) if (effacerCopieCentrale(userId, it)) n += 1;
  return n;
}

function effacerCopieCentrale(userId, item) {
  db.exec('BEGIN');
  try {
    noterOubli(userId, item.id);
    db.prepare('DELETE FROM remises WHERE item_id = ?').run(item.id);
    db.prepare('DELETE FROM mail_items WHERE id = ?').run(item.id);
    db.prepare('DELETE FROM message_keys WHERE message_id = ? AND user_id = ?').run(item.message_id, userId);
    const restants = db.prepare('SELECT COUNT(*) AS n FROM mail_items WHERE message_id = ?').get(item.message_id).n;
    if (restants === 0) db.prepare('DELETE FROM messages WHERE id = ?').run(item.message_id);
    db.exec('COMMIT');
    return true;
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('box : effacement impossible', e.message);
    return false;
  }
}

/**
 * Note qu'un élément quitte le central parce qu'un appareil du compte l'a (box ou remise
 * directe). Sans effet si le compte n'a pas de box : il n'y a alors personne à protéger
 * d'une suppression mal comprise.
 */
export function noterOubli(userId, itemId) {
  if (!db.prepare('SELECT 1 FROM boxes WHERE user_id = ?').get(userId)) return;
  db.prepare('INSERT OR IGNORE INTO box_oublis (user_id, item_id) VALUES (?, ?)').run(userId, itemId);
}

// ── Le tunnel : la connexion sortante de la box ─────────────────────────────

const tunnels = new Map(); // userId → { ws, attente: Map<id, {resolve, reject, minuterie}> }

export const boxConnectee = (userId) => tunnels.has(userId);

const serveurTunnel = new WebSocketServer({ noServer: true, maxPayload: TAILLE_MAX_TUNNEL });

/** Appelé par le répartiteur d'`upgrade` de ws.js pour `/api/box/tunnel`. */
export function accueillirTunnel(req, socket, head) {
  serveurTunnel.handleUpgrade(req, socket, head, (ws) => installerTunnel(ws));
}

function installerTunnel(ws) {
  ws.on('error', () => { /* fermé par la bibliothèque */ });
  // Même règle que /ws : le jeton voyage dans le premier message, jamais dans l'adresse
  // (une adresse finit dans les journaux du tunnel Cloudflare).
  const delai = setTimeout(() => { try { ws.close(4001, 'auth'); } catch { /* */ } }, 10_000);
  delai.unref?.();
  ws.once('message', (raw) => {
    clearTimeout(delai);
    let b = null; let cleCanalAnnoncee = null;
    try {
      const m = JSON.parse(raw.toString());
      if (m?.type === 'auth') { b = boxDuJeton(m.jeton, { memeSuspendue: true }); cleCanalAnnoncee = m.cleCanal; }
    } catch { /* */ }
    if (!b) { ws.close(4001, 'auth'); return; }
    if (b.suspendue) { ws.close(4003, 'suspendue'); return; }
    const userId = b.user_id;
    fermerTunnel(userId, 'remplacee'); // une seule connexion par box
    enregistrerCleCanal(b, cleCanalAnnoncee);
    const t = { ws, attente: new Map(), boxId: b.id, canaux: new Map() };
    tunnels.set(userId, t);
    db.prepare("UPDATE boxes SET vu_a = datetime('now') WHERE id = ?").run(b.id);
    enregistrerAppareil(userId, b.appareil_cle, b.nom, 'box'); // rafraîchit « vu à »
    const relais = b.relais || (() => {
      const r = randomBytes(16).toString('hex');
      db.prepare('UPDATE boxes SET relais = ? WHERE id = ?').run(r, b.id);
      return r;
    })();
    ws.send(JSON.stringify({ type: 'pret', userId, relais }));

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      if (m?.type === 'canal:d' || m?.type === 'canal:fermer') { versAppareil(t, m); return; }
      // Étape 3 : la box a intégré un dépôt ; les appareils connectés l'apprennent. Le central
      // ne sait pas de quoi il s'agit (il a vu passer des octets scellés).
      if (m?.type === 'signal') { notifier(userId, { type: 'mail:new' }); return; }
      if (m?.type === 'reponse' && t.attente.has(m.id)) {
        const p = t.attente.get(m.id);
        t.attente.delete(m.id);
        clearTimeout(p.minuterie);
        p.resolve(m);
      }
    });
    ws.on('close', () => {
      if (tunnels.get(userId) === t) tunnels.delete(userId);
      for (const p of t.attente.values()) { clearTimeout(p.minuterie); p.reject(new Error('box-deconnectee')); }
      t.attente.clear();
      for (const a of t.canaux.values()) { try { a.close(4404, 'box-deconnectee'); } catch { /* */ } }
      t.canaux.clear();
    });
  });
}

function fermerTunnel(userId, raison, code = 4000) {
  const t = tunnels.get(userId);
  if (!t) return;
  tunnels.delete(userId);
  try { t.ws.close(code, raison); } catch { /* */ }
}

/** Battement : une box disparue sans fermer proprement (coupure de courant) est oubliée. */
const battement = setInterval(() => {
  for (const [userId, t] of tunnels) {
    if (t.ws.isAlive === false) { fermerTunnel(userId, 'muette'); continue; }
    t.ws.isAlive = false;
    try { t.ws.ping(); } catch { /* */ }
  }
}, 30_000);
battement.unref?.();

/** Signale à la box qu'il y a du nouveau dans le journal : elle relève sans attendre. */
export function signalerBox(userId) {
  const t = tunnels.get(userId);
  if (t) try { t.ws.send(JSON.stringify({ type: 'nouveau' })); } catch { /* */ }
}

/**
 * Relaie une requête HTTP à la box et attend sa réponse.
 *
 * `fraicheur` = le curseur du journal central à cet instant : la box relève jusque-là
 * AVANT de répondre. Sans lui, un « lu » posé une seconde plus tôt sur le central
 * (message encore détenu par lui) n'apparaîtrait pas dans la liste servie par la box.
 */
export function demanderALaBox(userId, { methode, chemin, corps }) {
  const fraicheur = db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM mail_changes WHERE user_id = ?').get(userId).s;
  return envoyerEtAttendre(userId, { type: 'requete', methode, chemin, corps: corps ?? null, fraicheur });
}

function envoyerEtAttendre(userId, message) {
  const t = tunnels.get(userId);
  if (!t) return Promise.reject(new Error('box-deconnectee'));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const minuterie = setTimeout(() => { t.attente.delete(id); reject(new Error('box-delai')); }, DELAI_REQUETE_MS);
    minuterie.unref?.();
    t.attente.set(id, { resolve, reject, minuterie });
    try {
      t.ws.send(JSON.stringify({ ...message, id }));
    } catch (e) {
      clearTimeout(minuterie); t.attente.delete(id); reject(e);
    }
  });
}

/** Notification des appareils (fournie par ws.js, qui importe ce module : pas d'import croisé). */
let notifier = () => {};
export function definirNotificateur(fn) { notifier = fn; }

const RELAIS = /^[0-9a-f]{32}$/;
/**
 * Étape 3 : un dépôt adressé à la box à travers le central. Le central passe la demande au
 * tunnel et rend la réponse de la box ; il ne garde ni l'objet, ni le droit présenté.
 * Box éteinte : 503, et l'expéditeur compte sur le dépôt de secours. Relais qui ne mène plus
 * à aucune box (retirée, remplacée) : 410, et l'expéditeur cesse de déposer — sinon son
 * courrier attendrait au secours une box qui ne viendra plus le chercher.
 */
export async function deposerChezLaBox(relais, { boite, autorisation, corps }) {
  return relayerALaBox(relais, { op: 'deposer', boite, autorisation, corps });
}

/** Opérations qu'un relais de box accepte de passer (étape 4 : les boîtes des invités). */
export const OPERATIONS_RELAIS = ['creer', 'deposer', 'lire', 'supprimer', 'tourner', 'fermer'];

/**
 * Étape 4 : toute opération du dépôt opaque adressée au relais d'une box. Le central ne
 * décide de rien : la box seule sait si son relais est ouvert aux invités, si un code
 * d'invitation vaut, et si un droit ouvre une boîte. Il ne garde ni objet ni droit.
 */
export async function relayerALaBox(relais, { op, boite = '', objet = '', autorisation, corps = null, query = null }) {
  if (!OPERATIONS_RELAIS.includes(op)) return { statut: 404, corps: { error: 'Introuvable.' } };
  const b = RELAIS.test(String(relais)) ? db.prepare('SELECT user_id FROM boxes WHERE relais = ?').get(relais) : null;
  if (!b) return { statut: 410, corps: { error: 'Relais fermé.' } };
  if (!tunnels.has(b.user_id)) return { statut: 503, corps: { error: 'Relais indisponible.' } };
  try {
    const r = await envoyerEtAttendre(b.user_id, { type: 'depot', op, boite, objet, autorisation, corps, query });
    return { statut: Number(r.statut) || 502, corps: r.corps ?? {} };
  } catch {
    return { statut: 503, corps: { error: 'Relais indisponible.' } };
  }
}

/** Le compte a-t-il une box ? (Question posée à chaque requête de courrier : une ligne indexée.) */
export const aUneBox = (userId) => !!db.prepare('SELECT 1 FROM boxes WHERE user_id = ?').get(userId);

// ── Étape 2 : le canal chiffré de bout en bout appareil ↔ box ──────────────
//
// Le central ne fait ici que passer des octets : la poignée de main Noise et tout ce qui
// suit sont chiffrés entre l'appareil et la box (client/src/noise.js). Il sait QU'un
// appareil parle à sa box, et combien d'octets passent ; il ne sait plus CE QUI passe.

/** Taille maximale d'une trame du canal : un message Noise fait au plus 65 535 octets. */
export const TRAME_CANAL_MAX = 65_535;
/** Canaux ouverts en même temps vers une même box (onglets, appareils). */
export const CANAUX_MAX = 16;

const CLE_CANAL = /^[A-Za-z0-9+/]{43}=$/; // 32 octets en base64

function enregistrerCleCanal(box, cle) {
  if (typeof cle !== 'string' || !CLE_CANAL.test(cle) || cle === box.cle_canal) return;
  // Clé neuve (box réinstallée, données perdues) : l'ancien certificat ne la couvre pas.
  // Le propriétaire devra comparer le nouveau code avant que ses appareils s'y fient.
  db.prepare('UPDATE boxes SET cle_canal = ?, certificat = NULL WHERE id = ?').run(cle, box.id);
}

/**
 * Enregistre le certificat de la clé de la box, signé par l'identité Ed25519 du compte.
 *
 * Le contrôle ici n'est PAS ce qui protège (le serveur pourrait mentir) : ce sont les
 * appareils qui vérifient le certificat avec l'identité qu'ils connaissent. Il évite
 * seulement d'enregistrer n'importe quoi.
 */
export function enregistrerCertificat(userId, certificat) {
  const b = db.prepare('SELECT * FROM boxes WHERE user_id = ?').get(userId);
  if (!b?.cle_canal) return { ok: false, erreur: 'La box ne s\'est pas encore connectée : pas de clé à certifier.' };
  const u = db.prepare('SELECT sign_public_key FROM users WHERE id = ?').get(userId);
  if (!u?.sign_public_key) return { ok: false, erreur: 'Ce compte n\'a pas encore d\'identité de signature.' };
  let valide = false;
  try {
    const cle = createPublicKey({ key: Buffer.from(u.sign_public_key, 'base64'), format: 'der', type: 'spki' });
    valide = verify(null, Buffer.from(`comet-box/cle/1\n${userId}\n${b.cle_canal}`), cle, Buffer.from(String(certificat || ''), 'base64'));
  } catch { valide = false; }
  if (!valide) return { ok: false, erreur: 'Certificat invalide.' };
  db.prepare('UPDATE boxes SET certificat = ? WHERE id = ?').run(String(certificat), b.id);
  return { ok: true };
}

function versAppareil(t, m) {
  const a = t.canaux.get(m.canal);
  if (!a) return;
  if (m.type === 'canal:fermer') { t.canaux.delete(m.canal); try { a.close(4000, 'box'); } catch { /* */ } return; }
  try { a.send(Buffer.from(String(m.d || ''), 'base64')); } catch { /* */ }
}

const serveurCanal = new WebSocketServer({ noServer: true, maxPayload: TRAME_CANAL_MAX + 1024 });

/** Appelé par le répartiteur d'`upgrade` de ws.js pour `/api/box/canal`. */
export function accueillirCanal(req, socket, head) {
  serveurCanal.handleUpgrade(req, socket, head, (ws) => installerCanal(ws));
}

function installerCanal(ws) {
  ws.on('error', () => { /* fermé par la bibliothèque */ });
  const delai = setTimeout(() => { try { ws.close(4001, 'auth'); } catch { /* */ } }, 10_000);
  delai.unref?.();
  // Premier message : la session de l'utilisateur, comme sur /ws. Ensuite, que des trames
  // binaires opaques.
  ws.once('message', (raw, binaire) => {
    clearTimeout(delai);
    let userId = null;
    try {
      const m = binaire ? null : JSON.parse(raw.toString());
      if (m?.type === 'auth' && typeof m.token === 'string') userId = userForSession(jwt.verify(m.token, JWT_SECRET))?.id ?? null;
    } catch { userId = null; }
    if (!userId) { ws.close(4001, 'auth'); return; }
    const t = tunnels.get(userId);
    if (!t) { ws.close(4404, 'box-deconnectee'); return; }
    if (t.canaux.size >= CANAUX_MAX) { ws.close(4429, 'trop-de-canaux'); return; }

    const canal = randomUUID();
    t.canaux.set(canal, ws);
    t.ws.send(JSON.stringify({ type: 'canal:ouvrir', canal }));
    ws.send(JSON.stringify({ type: 'pret' }));
    ws.on('message', (data, estBinaire) => {
      if (!estBinaire || data.length > TRAME_CANAL_MAX) { try { ws.close(4400, 'trame'); } catch { /* */ } return; }
      try { t.ws.send(JSON.stringify({ type: 'canal:d', canal, d: Buffer.from(data).toString('base64') })); } catch { /* */ }
    });
    ws.on('close', () => {
      if (t.canaux.get(canal) === ws) {
        t.canaux.delete(canal);
        try { t.ws.send(JSON.stringify({ type: 'canal:fermer', canal })); } catch { /* */ }
      }
    });
  });
}

// ── Fichiers partagés depuis la box (server/box/fichiers.js) ───────────────
// Le central passe les morceaux chiffrés dans un sens ou dans l'autre ; il ne garde ni le
// fichier, ni sa clé (qui ne quitte jamais le fragment du lien). `proprietaire` n'est posé
// que par les routes authentifiées du propriétaire : un lien public ne lit que `meta` et `lire`.
export const OPERATIONS_FICHIER_PUBLIQUES = ['meta', 'lire'];

async function demanderFichier(userId, message) {
  if (!tunnels.has(userId)) return { statut: 503, corps: { error: 'La box est éteinte ou déconnectée.' } };
  try {
    const r = await envoyerEtAttendre(userId, { type: 'fichier', ...message });
    return { statut: Number(r.statut) || 502, corps: r.corps ?? {} };
  } catch {
    return { statut: 503, corps: { error: 'La box ne répond pas.' } };
  }
}

/** Opération du propriétaire sur les fichiers de SA box. */
export function fichierChezMaBox(userId, op, corps = {}) {
  return demanderFichier(userId, { op, proprietaire: true, corps });
}

/** Lecture publique d'un fichier par le relais de la box qui le sert. */
export function fichierParRelais(relais, op, corps = {}) {
  if (!OPERATIONS_FICHIER_PUBLIQUES.includes(op)) return Promise.resolve({ statut: 404, corps: { error: 'Introuvable.' } });
  const b = RELAIS.test(String(relais)) ? db.prepare('SELECT user_id FROM boxes WHERE relais = ?').get(relais) : null;
  if (!b) return Promise.resolve({ statut: 404, corps: { error: 'Fichier introuvable ou expiré.' } });
  return demanderFichier(b.user_id, { op, corps });
}

/** Le relais de la box d'un compte (pour fabriquer le lien d'un fichier). */
export const relaisDe = (userId) => db.prepare('SELECT relais FROM boxes WHERE user_id = ?').get(userId)?.relais || null;
