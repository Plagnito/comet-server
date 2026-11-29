import { db } from '../db.js';
import { notifyUser } from '../ws.js';

/**
 * Catégories de courrier : des dossiers personnels (`folder = 'cat:<id>'`) alimentés par
 * les règles de tri, avec une durée de conservation propre à chacune.
 *
 * Le balayage de conservation tourne côté serveur, mais il ne lit RIEN du contenu : il
 * ne regarde que le dossier, la date d'entrée et l'étoile. Le courrier chiffré reste
 * chiffré — la loi E2EE-COMPUTE n'est pas en jeu ici.
 */

export const CAT_PREFIX = 'cat:';
const BUILTIN_TARGETS = ['inbox', 'archive'];

export const categoryFolder = (id) => `${CAT_PREFIX}${id}`;

export function categoryIdOf(folder) {
  const s = String(folder || '');
  if (!s.startsWith(CAT_PREFIX)) return null;
  const n = Number.parseInt(s.slice(CAT_PREFIX.length), 10);
  return Number.isInteger(n) && n > 0 && String(n) === s.slice(CAT_PREFIX.length) ? n : null;
}

export const ownedCategory = (userId, id) =>
  db.prepare('SELECT * FROM mail_categories WHERE id = ? AND user_id = ?').get(id, userId) || null;

/** Le dossier `folder` est-il une catégorie appartenant à `userId` ? */
export function isOwnedCategoryFolder(userId, folder) {
  const id = categoryIdOf(folder);
  return id !== null && !!ownedCategory(userId, id);
}

/**
 * Normalise une cible de déplacement automatique (règle ou conservation).
 * Rend le dossier propre, ou null si la cible est inconnue / pas à l'utilisateur.
 */
export function cleanTarget(userId, target, { allowTrash = false } = {}) {
  const t = String(target || '');
  if (BUILTIN_TARGETS.includes(t)) return t;
  if (allowTrash && t === 'trash') return t;
  return isOwnedCategoryFolder(userId, t) ? t : null;
}

/**
 * Applique la conservation de toutes les catégories (ou d'un seul utilisateur).
 * Rend le nombre de messages traités. Ne lève jamais : un balayage raté se refait au
 * prochain passage, il ne doit pas tuer le planificateur.
 */
export function runRetention({ userId = null, now = null } = {}) {
  let total = 0;
  try {
    const cats = userId
      ? db.prepare('SELECT * FROM mail_categories WHERE user_id = ? AND retention_days > 0 AND retention_action IS NOT NULL').all(userId)
      : db.prepare('SELECT * FROM mail_categories WHERE retention_days > 0 AND retention_action IS NOT NULL').all();
    const touched = new Set();
    // Horloge injectable pour les tests : `now` au format SQLite UTC.
    const ref = now ? '?' : "datetime('now')";
    for (const c of cats) {
      let dest = null;
      if (c.retention_action === 'trash') dest = 'trash';
      else if (c.retention_action === 'move') dest = cleanTarget(c.user_id, c.retention_target);
      // Cible disparue (catégorie supprimée) ou boucle sur soi-même : on ne fait rien
      // plutôt que de deviner — garder un message ne perd rien, le déplacer au hasard si.
      if (!dest || dest === categoryFolder(c.id)) continue;
      const params = [dest, c.user_id, categoryFolder(c.id)];
      if (now) params.push(now);
      params.push(`-${Number(c.retention_days)} days`);
      const info = db.prepare(`
        UPDATE mail_items SET folder = ?
         WHERE user_id = ? AND folder = ?
           AND COALESCE(folder_at, created_at) <= datetime(${ref}, ?)
           ${c.keep_starred ? 'AND is_starred = 0' : ''}
      `).run(...params);
      if (info.changes) { total += Number(info.changes); touched.add(c.user_id); }
    }
    for (const uid of touched) notifyUser(uid, { type: 'mail:moved' });
  } catch (e) {
    console.error('runRetention failed:', e.message);
  }
  return total;
}

let timer = null;
/** Balayage toutes les 10 minutes : une conservation se compte en jours, pas en secondes. */
export function startRetentionSweeper() {
  if (timer) return;
  runRetention();
  timer = setInterval(() => runRetention(), 10 * 60_000);
  timer.unref?.();
}
