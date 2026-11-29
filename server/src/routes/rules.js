import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import { cleanTarget } from '../services/categories.js';
import { applyRuleToInbox } from '../services/rules.js';
import { notifyUser } from '../ws.js';

const router = Router();
router.use(authRequired);

const view = (r) => ({
  id: r.id, matchFrom: r.match_from || '', matchSubject: r.match_subject || '',
  actionFolder: r.action_folder || null,
  actionStar: !!r.action_star, actionRead: !!r.action_read, enabled: !!r.enabled,
});
const owned = (id, userId) => db.prepare('SELECT * FROM mail_rules WHERE id = ? AND user_id = ?').get(id, userId);
// Destinations d'une règle : archive, corbeille, ou une catégorie de l'utilisateur.
// (« inbox » n'a pas de sens ici : le courrier y arrive déjà.)
const cleanFolder = (userId, f) => (f === 'inbox' ? null : cleanTarget(userId, f, { allowTrash: true }));
const cleanFrom = (v) => String(v || '').trim().toLowerCase().slice(0, 120);
const cleanSubject = (v) => String(v || '').trim().slice(0, 120);

router.get('/', (req, res) => {
  res.json({ rules: db.prepare('SELECT * FROM mail_rules WHERE user_id = ? ORDER BY id').all(req.user.id).map(view) });
});

router.post('/', (req, res) => {
  const matchFrom = cleanFrom(req.body.matchFrom);
  const matchSubject = cleanSubject(req.body.matchSubject);
  if (!matchFrom && !matchSubject) return res.status(400).json({ error: 'Indiquez un expéditeur (email ou domaine) ou un mot de l’objet' });
  if (req.body.actionFolder && !cleanFolder(req.user.id, req.body.actionFolder)) return res.status(400).json({ error: 'Dossier de destination inconnu' });
  // `match_from` est NOT NULL dans le schéma d'origine : une règle « objet seul » y met ''.
  const info = db.prepare('INSERT INTO mail_rules (user_id, match_from, match_subject, action_folder, action_star, action_read) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user.id, matchFrom, matchSubject || null, cleanFolder(req.user.id, req.body.actionFolder), req.body.actionStar ? 1 : 0, req.body.actionRead ? 1 : 0);
  res.status(201).json({ rule: view(db.prepare('SELECT * FROM mail_rules WHERE id = ?').get(info.lastInsertRowid)) });
});

router.patch('/:id', (req, res) => {
  const r = owned(req.params.id, req.user.id);
  if (!r) return res.status(404).json({ error: 'Règle introuvable' });
  const next = {
    from: 'matchFrom' in req.body ? cleanFrom(req.body.matchFrom) : r.match_from,
    subject: 'matchSubject' in req.body ? cleanSubject(req.body.matchSubject) : (r.match_subject || ''),
  };
  if (!next.from && !next.subject) return res.status(400).json({ error: 'Une règle a besoin d’au moins un critère' });
  if (req.body.actionFolder && !cleanFolder(req.user.id, req.body.actionFolder)) return res.status(400).json({ error: 'Dossier de destination inconnu' });
  const sets = [], params = [];
  if ('matchFrom' in req.body) { sets.push('match_from = ?'); params.push(next.from); }
  if ('matchSubject' in req.body) { sets.push('match_subject = ?'); params.push(next.subject || null); }
  if ('actionFolder' in req.body) { sets.push('action_folder = ?'); params.push(cleanFolder(req.user.id, req.body.actionFolder)); }
  if ('actionStar' in req.body) { sets.push('action_star = ?'); params.push(req.body.actionStar ? 1 : 0); }
  if ('actionRead' in req.body) { sets.push('action_read = ?'); params.push(req.body.actionRead ? 1 : 0); }
  if ('enabled' in req.body) { sets.push('enabled = ?'); params.push(req.body.enabled ? 1 : 0); }
  if (sets.length) { params.push(r.id); db.prepare(`UPDATE mail_rules SET ${sets.join(', ')} WHERE id = ?`).run(...params); }
  res.json({ rule: view(db.prepare('SELECT * FROM mail_rules WHERE id = ?').get(r.id)) });
});

// Rejoue la règle sur la boîte de réception actuelle.
router.post('/:id/apply', (req, res) => {
  const r = owned(req.params.id, req.user.id);
  if (!r) return res.status(404).json({ error: 'Règle introuvable' });
  const moved = applyRuleToInbox(r);
  if (moved) notifyUser(req.user.id, { type: 'mail:moved' });
  res.json({ ok: true, moved });
});

router.delete('/:id', (req, res) => {
  const info = db.prepare('DELETE FROM mail_rules WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Règle introuvable' });
  res.json({ ok: true });
});

export default router;
