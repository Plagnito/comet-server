import { db, contenu, poidsContenu } from '../db.js';
import { effacerElements } from './conservation.js';

/**
 * ARCHIVAGE SUR CLÉ USB (docs/archive-usb.md).
 *
 * L'app de bureau copie le courrier ancien d'un compte sur une clé USB qu'il a désignée,
 * vérifie la copie, puis demande au serveur d'oublier SA copie. Le serveur ne fait que
 * deux choses, toutes deux sans lire aucun contenu chiffré :
 *
 *   1. donner, page par page, ce qui est assez ancien pour partir (le courrier chiffré
 *      TEL QU'IL EST STOCKÉ, le courrier venu du dehors tel qu'il est arrivé) ;
 *   2. effacer les éléments que l'appareil lui désigne APRÈS avoir vérifié sa copie.
 *
 * L'ordre est la seule garantie : rien n'est effacé tant que l'appareil ne l'a pas
 * demandé, et il ne le demande qu'après avoir relu son fichier sur la clé. Les
 * correspondants gardent leurs copies : chacun décide pour sa boîte.
 *
 * Jamais touchés : brouillons, envois programmés, éléments en attente de rappel (ce n'est
 * pas encore du courrier rangé), et tout ce qui est plus récent que le délai demandé.
 */

export const JOURS_DEFAUT = 30;
export const JOURS_MIN = 1;
const EXCLUS = "('drafts', 'scheduled')";
const PAGE_MAX = 50;
const OUBLI_MAX = 500;

const borne = (n, min, max, defaut) => {
  const v = Number.parseInt(n, 10);
  return Number.isFinite(v) ? Math.min(Math.max(v, min), max) : defaut;
};

function filtreAge(now) {
  return `datetime(mi.created_at) <= datetime(${now ? '?' : "datetime('now')"}, ?)`;
}

/** Combien d'éléments partiraient, et leur poids approximatif (pour l'écran de réglages). */
export function resume(userId, { jours = JOURS_DEFAUT, now = null } = {}) {
  const j = borne(jours, JOURS_MIN, 36500, JOURS_DEFAUT);
  const r = db.prepare(`
    SELECT COUNT(*) AS n,
           COALESCE(SUM(${poidsContenu('m')}), 0) AS octets
      FROM mail_items mi JOIN messages m ON m.id = mi.message_id
     WHERE mi.user_id = ? AND mi.folder NOT IN ${EXCLUS} AND mi.snoozed_until IS NULL
       AND ${filtreAge(now)}
  `).get(userId, ...(now ? [now] : []), `-${j} days`);
  return { jours: j, nombre: r.n, octets: r.octets };
}

/**
 * Une page du courrier à archiver, par identifiant d'élément croissant (`apres`).
 * Lecture pure : rien n'est marqué lu, rien n'est détruit (pas de « détruire après
 * lecture » déclenché par l'archivage).
 */
export function page(userId, { jours = JOURS_DEFAUT, apres = 0, limite = 25, now = null } = {}) {
  const j = borne(jours, JOURS_MIN, 36500, JOURS_DEFAUT);
  const taille = borne(limite, 1, PAGE_MAX, 25);
  const lignes = db.prepare(`
    SELECT mi.id AS itemId, mi.folder, mi.is_read AS isRead, mi.is_starred AS isStarred,
           mi.created_at AS recuLe,
           m.id AS messageId, m.thread_id AS threadId, m.sent_at AS sentAt,
           m.is_encrypted AS chiffre, ${contenu('m', 'ciphertext', { strict: true })} AS ciphertext, m.iv, mk.enc_key AS encKey,
           m.subject, ${contenu('m', 'body', { strict: true })} AS body, ${contenu('m', 'body_html', { strict: true })} AS bodyHtml,
           u.email AS fromEmail, u.display_name AS fromName,
           m.from_email AS fromEmailAffiche, m.ext_from_name AS extFromName
      FROM mail_items mi
      JOIN messages m ON m.id = mi.message_id
      JOIN users u ON u.id = m.sender_id
      LEFT JOIN message_keys mk ON mk.message_id = m.id AND mk.user_id = mi.user_id
     WHERE mi.user_id = ? AND mi.folder NOT IN ${EXCLUS} AND mi.snoozed_until IS NULL
       AND mi.id > ? AND ${filtreAge(now)}
     ORDER BY mi.id ASC LIMIT ?
  `).all(userId, Number.parseInt(apres, 10) || 0, ...(now ? [now] : []), `-${j} days`, taille + 1);

  const tranche = lignes.slice(0, taille);
  const lecteurs = db.prepare('SELECT r.kind, u.email, u.display_name AS displayName FROM recipients r JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY r.id');
  const pieces = db.prepare('SELECT idx, filename, mimetype, size, etat FROM mail_attachments WHERE message_id = ? ORDER BY idx');
  const items = tranche.map((l) => {
    const rs = lecteurs.all(l.messageId);
    const base = {
      itemId: l.itemId, threadId: l.threadId, folder: l.folder,
      isRead: !!l.isRead, isStarred: !!l.isStarred, sentAt: l.sentAt, recuLe: l.recuLe,
      from: { email: l.fromEmailAffiche || l.fromEmail, displayName: l.extFromName || l.fromName },
      to: rs.filter((x) => x.kind === 'to').map(({ email, displayName }) => ({ email, displayName })),
      cc: rs.filter((x) => x.kind === 'cc').map(({ email, displayName }) => ({ email, displayName })),
    };
    if (l.chiffre) return { ...base, chiffre: true, ciphertext: l.ciphertext, iv: l.iv, encKey: l.encKey || null };
    // Courrier venu du dehors : le serveur l'a reçu en clair, l'appareil le chiffrera
    // lui-même avant de l'écrire sur la clé.
    return {
      ...base, chiffre: false, subject: l.subject, body: l.body, bodyHtml: l.bodyHtml || null,
      pieces: pieces.all(l.messageId).map((p) => ({ index: p.idx, nom: p.filename, type: p.mimetype, taille: p.size, etat: p.etat })),
    };
  });
  return { items, suite: lignes.length > taille ? tranche[tranche.length - 1].itemId : null };
}

/**
 * Oublie les éléments que l'appareil a archivés et vérifiés. Ne prend que des éléments
 * du compte, assez anciens pour le délai DEMANDÉ (même règle que la page qui les a
 * donnés) : un client fautif ne peut pas vider la boîte récente en passant par ici.
 */
export function oublier(userId, itemIds, { jours = JOURS_DEFAUT, now = null } = {}) {
  const j = borne(jours, JOURS_MIN, 36500, JOURS_DEFAUT);
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : []).filter((x) => Number.isSafeInteger(x) && x > 0))].slice(0, OUBLI_MAX);
  if (!ids.length) return { oublies: 0, refuses: 0 };
  const lire = db.prepare(`
    SELECT mi.id, mi.message_id FROM mail_items mi
     WHERE mi.id = ? AND mi.user_id = ? AND mi.folder NOT IN ${EXCLUS} AND mi.snoozed_until IS NULL
       AND ${filtreAge(now)}
  `);
  const items = [];
  for (const id of ids) {
    const it = lire.get(id, userId, ...(now ? [now] : []), `-${j} days`);
    if (it) items.push(it);
  }
  effacerElements(userId, items);
  return { oublies: items.length, refuses: ids.length - items.length };
}
