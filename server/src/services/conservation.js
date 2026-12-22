import { existsSync, rmSync } from 'node:fs';
import { db, contenu } from '../db.js';
import { notifyUser } from '../ws.js';

/**
 * Conservation du courrier chiffré (docs/confidentialite-persistante.md).
 *
 * Chaque compte choisit combien de temps le serveur garde son courrier CHIFFRÉ. Passé ce
 * délai, la copie du compte est effacée : l'élément de boîte, la clé du message enveloppée
 * pour lui, et le chiffré lui-même quand plus aucune boîte n'y renvoie. Une clé privée
 * volée plus tard n'ouvre alors que la fenêtre de conservation.
 *
 * Le balayage ne lit aucun contenu (dossier, date d'arrivée, drapeau « chiffré ») : la loi
 * E2EE-COMPUTE n'est pas en jeu. Il ne touche jamais :
 *   - le courrier en clair (reçu de l'extérieur : le serveur l'a lu de toute façon, et
 *     l'effacer sans prévenir surprendrait) ;
 *   - les brouillons et les envois programmés (pas encore du courrier échangé) ;
 *   - les copies des AUTRES comptes : chacun décide pour sa boîte.
 *
 * Préavis : l'effacement ne commence que PREAVIS_JOURS après le choix (ou un
 * raccourcissement), pour laisser le temps d'exporter sur l'appareil ce qu'on veut garder.
 */

export const CHOIX = [0, 6, 12, 24]; // 0 = conserver
export const PREAVIS_JOURS = 30;
const PAR_PASSAGE = 2000; // borne d'un balayage : le reste part au passage suivant

const EXCLUS = "('drafts', 'scheduled')";
const horloge = (now) => (now ? '?' : "datetime('now')");
const avecHorloge = (now, ...params) => (now ? [now, ...params] : params);

function reglageBrut(userId) {
  return db.prepare('SELECT conservation_mois AS mois, conservation_depuis AS depuis, is_box, is_system FROM users WHERE id = ?').get(userId);
}

/**
 * Ce que le compte voit dans ses réglages : le choix, la date où l'effacement devient
 * actif, et ce qui sera effacé dans les `dansJours` prochains jours.
 */
export function etat(userId, { dansJours = PREAVIS_JOURS, now = null } = {}) {
  const r = reglageBrut(userId);
  if (!r) return null;
  const mois = r.mois ?? null;
  const actifLe = mois > 0 && r.depuis
    ? db.prepare("SELECT datetime(?, ?) AS d").get(r.depuis, `+${PREAVIS_JOURS} days`).d
    : null;
  let echeance = { nombre: 0, premiere: null };
  if (mois > 0) {
    const ligne = db.prepare(`
      SELECT COUNT(*) AS n, MIN(datetime(mi.created_at)) AS plusAncien
        FROM mail_items mi JOIN messages m ON m.id = mi.message_id
       WHERE mi.user_id = ? AND m.is_encrypted = 1 AND mi.folder NOT IN ${EXCLUS}
         AND datetime(mi.created_at) <= datetime(${horloge(now)}, ?, ?)
    `).get(userId, ...avecHorloge(now, `+${Number(dansJours)} days`, `-${mois} months`));
    if (ligne.n) {
      // Date du premier effacement : l'échéance du plus ancien, mais jamais avant la fin
      // du préavis.
      const due = db.prepare('SELECT datetime(?, ?) AS d').get(ligne.plusAncien, `+${mois} months`).d;
      echeance = { nombre: ligne.n, premiere: actifLe && actifLe > due ? actifLe : due };
    }
  }
  return {
    mois, choisi: mois !== null, depuis: r.depuis || null, actifLe,
    choix: CHOIX, preavisJours: PREAVIS_JOURS, echeance,
    applicable: !r.is_box && !r.is_system,
  };
}

/** Pose le choix du compte. Raccourcir (ou activer) relance le préavis. */
export function definir(userId, mois, { now = null } = {}) {
  if (!CHOIX.includes(mois)) throw Object.assign(new Error('Durée de conservation invalide.'), { status: 400 });
  const r = reglageBrut(userId);
  if (!r || r.is_box || r.is_system) throw Object.assign(new Error('Réglage indisponible pour ce compte.'), { status: 409 });
  const avant = r.mois ?? null;
  if (avant === mois) return etat(userId, { now });
  const raccourcit = mois > 0 && (avant === null || avant === 0 || mois < avant);
  if (raccourcit || avant === null) {
    db.prepare(`UPDATE users SET conservation_mois = ?, conservation_depuis = ${horloge(now)} WHERE id = ?`)
      .run(...(now ? [mois, now, userId] : [mois, userId]));
  } else {
    // Allonger (ou passer à « conserver ») ne met rien en danger : on garde la date du
    // choix, et donc un préavis déjà écoulé reste écoulé.
    db.prepare('UPDATE users SET conservation_mois = ? WHERE id = ?').run(mois, userId);
  }
  return etat(userId, { now });
}

/** Identifiants des éléments qui seront effacés d'ici `dansJours` (pour l'export). */
export function aEffacer(userId, { dansJours = PREAVIS_JOURS, limite = 500, now = null } = {}) {
  const r = reglageBrut(userId);
  if (!r || !(r.mois > 0)) return [];
  return db.prepare(`
    SELECT mi.id FROM mail_items mi JOIN messages m ON m.id = mi.message_id
     WHERE mi.user_id = ? AND m.is_encrypted = 1 AND mi.folder NOT IN ${EXCLUS}
       AND datetime(mi.created_at) <= datetime(${horloge(now)}, ?, ?)
     ORDER BY datetime(mi.created_at) ASC LIMIT ?
  `).all(userId, ...avecHorloge(now, `+${Number(dansJours)} days`, `-${r.mois} months`), Math.min(Number(limite) || 500, 5000))
    .map((x) => x.id);
}

/**
 * Une page de courrier chiffré à exporter, TEL QU'IL EST STOCKÉ (chiffré + clé enveloppée
 * pour ce compte) : l'appareil le déchiffre lui-même. Lecture pure : rien n'est marqué lu
 * ni détruit (contrairement à l'ouverture d'un message, qui applique « détruire après
 * lecture »). Pagination par identifiant d'élément croissant (`apres`).
 * @param tout  vrai : tout le courrier chiffré du compte ; sinon ce qui échoit sous `dansJours`
 */
export function exporter(userId, { tout = false, dansJours = PREAVIS_JOURS, apres = 0, limite = 100, now = null } = {}) {
  const r = reglageBrut(userId);
  if (!r) return { items: [], suite: null };
  if (!tout && !(r.mois > 0)) return { items: [], suite: null };
  const taille = Math.min(Math.max(Number(limite) || 100, 1), 200);
  const filtreDate = tout ? '' : `AND datetime(mi.created_at) <= datetime(${horloge(now)}, ?, ?)`;
  const lignes = db.prepare(`
    SELECT mi.id AS itemId, mi.folder, m.id AS messageId, m.sent_at AS sentAt, ${contenu('m', 'ciphertext', { strict: true })} AS ciphertext, m.iv,
           mk.enc_key AS encKey, u.email AS fromEmail, u.display_name AS fromName,
           m.from_email AS fromEmailAffiche
      FROM mail_items mi
      JOIN messages m ON m.id = mi.message_id
      JOIN users u ON u.id = m.sender_id
      LEFT JOIN message_keys mk ON mk.message_id = m.id AND mk.user_id = mi.user_id
     WHERE mi.user_id = ? AND m.is_encrypted = 1 AND mi.folder NOT IN ${EXCLUS} AND mi.id > ?
       ${filtreDate}
     ORDER BY mi.id ASC LIMIT ?
  `).all(userId, Number(apres) || 0, ...(tout ? [] : avecHorloge(now, `+${Number(dansJours)} days`, `-${r.mois} months`)), taille + 1);
  const page = lignes.slice(0, taille);
  const lecteurs = db.prepare(`SELECT r.kind, u.email, u.display_name AS displayName FROM recipients r JOIN users u ON u.id = r.user_id WHERE r.message_id = ? ORDER BY r.id`);
  const items = page.map((l) => {
    const rs = lecteurs.all(l.messageId);
    return {
      itemId: l.itemId, folder: l.folder, sentAt: l.sentAt,
      from: { email: l.fromEmailAffiche || l.fromEmail, displayName: l.fromName },
      to: rs.filter((x) => x.kind === 'to').map(({ email, displayName }) => ({ email, displayName })),
      cc: rs.filter((x) => x.kind === 'cc').map(({ email, displayName }) => ({ email, displayName })),
      ciphertext: l.ciphertext, iv: l.iv, encKey: l.encKey || null,
    };
  });
  return { items, suite: lignes.length > taille ? page[page.length - 1].itemId : null };
}

/**
 * Efface des éléments de boîte d'UN compte : l'élément, la clé du message enveloppée pour
 * lui, et le message lui-même (avec ses pièces jointes) quand plus aucune boîte n'y renvoie.
 * Les copies des autres comptes ne sont jamais touchées. Partagé par la conservation et par
 * l'archivage sur clé USB (services/archive.js).
 * @param items  [{ id, message_id }] appartenant à `userId`
 */
export function effacerElements(userId, items) {
  if (!items.length) return 0;
  const fichiers = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const supprItem = db.prepare('DELETE FROM mail_items WHERE id = ? AND user_id = ?');
    const supprCle = db.prepare('DELETE FROM message_keys WHERE message_id = ? AND user_id = ?');
    const restants = db.prepare('SELECT COUNT(*) AS n FROM mail_items WHERE message_id = ?');
    const delier = db.prepare('UPDATE messages SET in_reply_to = NULL WHERE in_reply_to = ?');
    const pj = db.prepare("SELECT chemin FROM mail_attachments WHERE message_id = ? AND chemin IS NOT NULL");
    const supprMsg = db.prepare('DELETE FROM messages WHERE id = ?');
    for (const it of items) {
      if (!supprItem.run(it.id, userId).changes) continue; // `remises` suit par ON DELETE CASCADE
      supprCle.run(it.message_id, userId);
      if (restants.get(it.message_id).n === 0) {
        for (const f of pj.all(it.message_id)) fichiers.push(f.chemin);
        delier.run(it.message_id); // une réponse ne doit pas retenir le message d'origine
        supprMsg.run(it.message_id);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  for (const f of fichiers) { try { if (existsSync(f)) rmSync(f, { force: true }); } catch { /* disque */ } }
  try { notifyUser(userId, { type: 'mail:moved' }); } catch { /* WS absent */ }
  return items.length;
}

/**
 * Efface ce qui a dépassé la durée choisie, pour un compte ou pour tous. Rend le nombre
 * d'éléments effacés. Ne lève jamais : un passage raté se refait au suivant.
 */
export function purger({ userId = null, now = null } = {}) {
  let total = 0;
  try {
    const comptes = db.prepare(`
      SELECT id, conservation_mois AS mois FROM users
       WHERE conservation_mois > 0 AND is_box = 0 AND is_system = 0
         AND conservation_depuis IS NOT NULL
         AND datetime(${horloge(now)}) >= datetime(conservation_depuis, ?)
         ${userId ? 'AND id = ?' : ''}
    `).all(...avecHorloge(now, `+${PREAVIS_JOURS} days`), ...(userId ? [userId] : []));

    for (const c of comptes) {
      const items = db.prepare(`
        SELECT mi.id, mi.message_id FROM mail_items mi JOIN messages m ON m.id = mi.message_id
         WHERE mi.user_id = ? AND m.is_encrypted = 1 AND mi.folder NOT IN ${EXCLUS}
           AND datetime(mi.created_at) <= datetime(${horloge(now)}, ?)
         LIMIT ?
      `).all(c.id, ...avecHorloge(now, `-${c.mois} months`), PAR_PASSAGE - total);
      if (!items.length) continue;

      effacerElements(c.id, items);
      total += items.length;
      if (total >= PAR_PASSAGE) break;
    }
  } catch (e) {
    console.error('conservation : balayage impossible', e.message);
  }
  return total;
}

let minuterie = null;
/** Un balayage par heure : la conservation se compte en mois. */
export function demarrerConservation() {
  if (minuterie) return;
  purger();
  minuterie = setInterval(() => purger(), 60 * 60_000);
  minuterie.unref?.();
}
