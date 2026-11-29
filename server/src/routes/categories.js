import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import { categoryFolder, cleanTarget, ownedCategory, runRetention } from '../services/categories.js';
import { notifyUser } from '../ws.js';

// Catégories de courrier : dossiers personnels + conservation automatique.
//   GET    /api/categories          → liste (avec compteurs)
//   POST   /api/categories          → créer
//   PATCH  /api/categories/:id      → renommer / couleur / conservation
//   DELETE /api/categories/:id      → supprimer (ses messages reviennent en boîte de réception)
const router = Router();
router.use(authRequired);

const MAX_CATEGORIES = 50;
const MAX_DAYS = 3650;
const COLOR = /^#[0-9a-f]{6}$/i;
const ORDRE = new Intl.Collator('fr', { sensitivity: 'base' });

function view(c) {
  const n = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread
                          FROM mail_items WHERE user_id = ? AND folder = ?`).get(c.user_id, categoryFolder(c.id));
  return {
    id: c.id, folder: categoryFolder(c.id), name: c.name, color: c.color,
    retentionDays: c.retention_days || null,
    retentionAction: c.retention_days ? (c.retention_action || null) : null,
    retentionTarget: c.retention_action === 'move' ? (c.retention_target || null) : null,
    keepStarred: !!c.keep_starred,
    total: n.total || 0, unread: n.unread || 0,
  };
}

/**
 * Valide la partie « conservation » d'une demande. Rend { ok, values } ou { error }.
 * `current` = ligne existante (PATCH) pour compléter les champs non envoyés.
 */
function retentionFrom(userId, body, current = null, selfId = null) {
  const has = (k) => k in body;
  let days = has('retentionDays') ? body.retentionDays : current?.retention_days ?? null;
  let action = has('retentionAction') ? body.retentionAction : current?.retention_action ?? null;
  let target = has('retentionTarget') ? body.retentionTarget : current?.retention_target ?? null;

  if (days === '' || days === null || days === undefined || Number(days) === 0) days = null;
  else {
    days = Number(days);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return { error: `Durée invalide (1 à ${MAX_DAYS} jours)` };
  }
  if (!days || !action) return { values: { days: null, action: null, target: null } };
  if (action === 'trash') return { values: { days, action, target: null } };
  if (action !== 'move') return { error: 'Action inconnue (supprimer ou déplacer)' };
  const clean = cleanTarget(userId, target);
  if (!clean) return { error: 'Choisissez où déplacer les messages' };
  if (selfId && clean === categoryFolder(selfId)) return { error: 'Une catégorie ne peut pas se déplacer vers elle-même' };
  return { values: { days, action, target: clean } };
}

router.get('/', (req, res) => {
  // Tri alphabétique à la française : SQLite classe « À lire » après « Zèbre » (octets).
  const rows = db.prepare('SELECT * FROM mail_categories WHERE user_id = ?').all(req.user.id)
    .sort((a, b) => ORDRE.compare(a.name, b.name) || a.id - b.id);
  res.json({ categories: rows.map(view) });
});

router.post('/', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Nom requis' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM mail_categories WHERE user_id = ?').get(req.user.id).n;
  if (count >= MAX_CATEGORIES) return res.status(400).json({ error: `${MAX_CATEGORIES} catégories au maximum` });
  if (db.prepare('SELECT 1 FROM mail_categories WHERE user_id = ? AND name = ? COLLATE NOCASE').get(req.user.id, name)) {
    return res.status(409).json({ error: 'Une catégorie porte déjà ce nom' });
  }
  const color = COLOR.test(req.body.color || '') ? req.body.color : '#5b6cff';
  const ret = retentionFrom(req.user.id, req.body);
  if (ret.error) return res.status(400).json({ error: ret.error });
  const info = db.prepare(`INSERT INTO mail_categories (user_id, name, color, retention_days, retention_action, retention_target, keep_starred)
                           VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, name, color, ret.values.days, ret.values.action, ret.values.target, req.body.keepStarred === false ? 0 : 1);
  res.status(201).json({ category: view(ownedCategory(req.user.id, info.lastInsertRowid)) });
});

router.patch('/:id', (req, res) => {
  const c = ownedCategory(req.user.id, req.params.id);
  if (!c) return res.status(404).json({ error: 'Catégorie introuvable' });
  const sets = [], params = [];
  if ('name' in req.body) {
    const name = String(req.body.name || '').trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: 'Nom requis' });
    if (db.prepare('SELECT 1 FROM mail_categories WHERE user_id = ? AND name = ? COLLATE NOCASE AND id <> ?').get(req.user.id, name, c.id)) {
      return res.status(409).json({ error: 'Une catégorie porte déjà ce nom' });
    }
    sets.push('name = ?'); params.push(name);
  }
  if ('color' in req.body) {
    if (!COLOR.test(req.body.color || '')) return res.status(400).json({ error: 'Couleur invalide' });
    sets.push('color = ?'); params.push(req.body.color);
  }
  if ('keepStarred' in req.body) { sets.push('keep_starred = ?'); params.push(req.body.keepStarred ? 1 : 0); }
  if ('retentionDays' in req.body || 'retentionAction' in req.body || 'retentionTarget' in req.body) {
    const ret = retentionFrom(req.user.id, req.body, c, c.id);
    if (ret.error) return res.status(400).json({ error: ret.error });
    sets.push('retention_days = ?', 'retention_action = ?', 'retention_target = ?');
    params.push(ret.values.days, ret.values.action, ret.values.target);
  }
  if (sets.length) { params.push(c.id); db.prepare(`UPDATE mail_categories SET ${sets.join(', ')} WHERE id = ?`).run(...params); }
  // Une conservation raccourcie s'applique tout de suite, pas dans dix minutes : sinon
  // l'utilisateur règle « 7 jours », voit encore ses vieux messages et croit que ça ne marche pas.
  const swept = runRetention({ userId: req.user.id });
  res.json({ category: view(ownedCategory(req.user.id, c.id)), swept });
});

router.delete('/:id', (req, res) => {
  const c = ownedCategory(req.user.id, req.params.id);
  if (!c) return res.status(404).json({ error: 'Catégorie introuvable' });
  const folder = categoryFolder(c.id);
  db.exec('BEGIN');
  try {
    // Rien ne disparaît avec la catégorie : ses messages reviennent en boîte de réception.
    const back = db.prepare("UPDATE mail_items SET folder = 'inbox' WHERE user_id = ? AND folder = ?").run(req.user.id, folder).changes;
    // Les règles qui y menaient trient désormais… nulle part (elles gardent étoile/lu).
    db.prepare('UPDATE mail_rules SET action_folder = NULL WHERE user_id = ? AND action_folder = ?').run(req.user.id, folder);
    // Les autres catégories qui s'y déversaient arrêtent leur conservation plutôt que
    // de basculer en silence sur une autre destination.
    db.prepare("UPDATE mail_categories SET retention_action = NULL, retention_target = NULL WHERE user_id = ? AND retention_action = 'move' AND retention_target = ?").run(req.user.id, folder);
    db.prepare('DELETE FROM mail_categories WHERE id = ?').run(c.id);
    db.exec('COMMIT');
    if (back) notifyUser(req.user.id, { type: 'mail:moved' });
    res.json({ ok: true, returnedToInbox: back });
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
});

export default router;
