import { Router } from 'express';
import { db } from '../db.js';
import { authRequired, orgRequired } from '../auth.js';
import { vuePour } from '../util/enveloppe-contenu.js';

const router = Router();
router.use(authRequired);

const projectView = (p) => ({ id: p.id, name: p.name, description: p.description, color: p.color, status: p.status, ownerId: p.owner_id, createdAt: p.created_at });

// ── Espaces de projet (partagés DANS L'ORGANISATION — réservés aux membres) ──
router.get('/projects', orgRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM projects WHERE org_id = ? ORDER BY (status = \'active\') DESC, id DESC').all(req.user.org_id);
  const out = rows.map((p) => {
    const t = db.prepare('SELECT COUNT(*) n, SUM(completed) d FROM tasks WHERE project_id = ?').get(p.id);
    return { ...projectView(p), tasks: t.n || 0, done: t.d || 0 };
  });
  res.json({ projects: out });
});
router.post('/projects', orgRequired, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: 'Nom requis' });
  const info = db.prepare('INSERT INTO projects (name, description, color, owner_id, org_id) VALUES (?, ?, ?, ?, ?)')
    .run(name, String(req.body.description || '').slice(0, 500), String(req.body.color || '#4f46e5'), req.user.id, req.user.org_id);
  res.status(201).json({ project: projectView(db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid)) });
});
router.patch('/projects/:id', orgRequired, (req, res) => {
  // Scopé à l'organisation : on ne voit/modifie que les projets de SON org.
  const p = db.prepare('SELECT * FROM projects WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!p) return res.status(404).json({ error: 'Introuvable' });
  // Cohérent avec DELETE : seul le propriétaire (ou un admin) peut modifier le projet.
  if (p.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Propriétaire uniquement' });
  const sets = [], params = [];
  for (const [k, col] of [['name', 'name'], ['description', 'description'], ['color', 'color'], ['status', 'status']]) {
    if (k in req.body) { sets.push(`${col} = ?`); params.push(req.body[k]); }
  }
  if (sets.length) { params.push(p.id); db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...params); }
  res.json({ project: projectView(db.prepare('SELECT * FROM projects WHERE id = ?').get(p.id)) });
});
router.delete('/projects/:id', orgRequired, (req, res) => {
  const p = db.prepare('SELECT * FROM projects WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!p) return res.status(404).json({ error: 'Introuvable' });
  if (p.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Propriétaire uniquement' });
  db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
  res.json({ ok: true });
});

// ── OKR / Objectifs ─────────────────────────────────────────────────────────
function okrView(o) {
  const krs = db.prepare('SELECT id, title, progress FROM key_results WHERE objective_id = ? ORDER BY id').all(o.id);
  const progress = krs.length ? Math.round(krs.reduce((a, k) => a + k.progress, 0) / krs.length) : 0;
  return { id: o.id, title: o.title, period: o.period, ownerId: o.owner_id, keyResults: krs, progress };
}
router.get('/okr', orgRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM objectives WHERE org_id = ? ORDER BY id DESC').all(req.user.org_id);
  res.json({ objectives: rows.map(okrView) });
});
router.post('/okr', orgRequired, (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 160);
  if (!title) return res.status(400).json({ error: 'Titre requis' });
  const info = db.prepare('INSERT INTO objectives (owner_id, title, period, org_id) VALUES (?, ?, ?, ?)').run(req.user.id, title, String(req.body.period || '').slice(0, 40), req.user.org_id);
  const oid = info.lastInsertRowid;
  for (const kr of (Array.isArray(req.body.keyResults) ? req.body.keyResults : [])) {
    const t = String(kr || '').trim(); if (t) db.prepare('INSERT INTO key_results (objective_id, title) VALUES (?, ?)').run(oid, t.slice(0, 160));
  }
  res.status(201).json({ objective: okrView(db.prepare('SELECT * FROM objectives WHERE id = ?').get(oid)) });
});
router.post('/okr/:id/kr', orgRequired, (req, res) => {
  const o = db.prepare('SELECT * FROM objectives WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!o) return res.status(404).json({ error: 'Introuvable' });
  if (o.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Propriétaire uniquement' });
  const title = String(req.body?.title || '').trim().slice(0, 160);
  if (!title) return res.status(400).json({ error: 'Titre requis' });
  db.prepare('INSERT INTO key_results (objective_id, title) VALUES (?, ?)').run(o.id, title);
  res.json({ objective: okrView(o) });
});
router.patch('/okr/kr/:id', orgRequired, (req, res) => {
  const kr = db.prepare('SELECT * FROM key_results WHERE id = ?').get(req.params.id);
  if (!kr) return res.status(404).json({ error: 'Introuvable' });
  const obj = db.prepare('SELECT owner_id, org_id FROM objectives WHERE id = ?').get(kr.objective_id);
  if (!obj || obj.org_id !== req.user.org_id) return res.status(404).json({ error: 'Introuvable' });
  if (obj.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Propriétaire uniquement' });
  const p = Math.max(0, Math.min(100, Number(req.body?.progress)));
  db.prepare('UPDATE key_results SET progress = ? WHERE id = ?').run(Number.isFinite(p) ? p : kr.progress, kr.id);
  res.json({ objective: okrView(db.prepare('SELECT * FROM objectives WHERE id = ?').get(kr.objective_id)) });
});
router.delete('/okr/:id', orgRequired, (req, res) => {
  const o = db.prepare('SELECT * FROM objectives WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!o) return res.status(404).json({ error: 'Introuvable' });
  if (o.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Propriétaire uniquement' });
  db.prepare('DELETE FROM objectives WHERE id = ?').run(o.id);
  res.json({ ok: true });
});

// ── Suivi du temps ──────────────────────────────────────────────────────────
router.get('/time', (req, res) => {
  // Une entrée héritée peut référencer un projet étranger : ne divulguer ni
  // son nom ni son identifiant, y compris dans les agrégats.
  const rows = db.prepare(`SELECT te.*, p.id AS visible_project_id
    FROM time_entries te LEFT JOIN projects p ON p.id = te.project_id AND p.org_id = ?
    WHERE te.user_id = ? ORDER BY te.day DESC, te.id DESC LIMIT 100`).all(req.user.org_id, req.user.id);
  const byProject = db.prepare(`SELECT p.name, SUM(te.minutes) AS minutes FROM time_entries te
    LEFT JOIN projects p ON p.id = te.project_id AND p.org_id = ?
    WHERE te.user_id = ? GROUP BY p.id ORDER BY minutes DESC`).all(req.user.org_id, req.user.id);
  const todayMin = db.prepare("SELECT COALESCE(SUM(minutes),0) m FROM time_entries WHERE user_id = ? AND day = date('now')").get(req.user.id).m;
  res.json({ entries: rows.map((e) => ({ id: e.id, projectId: e.visible_project_id, label: e.label, minutes: e.minutes, day: e.day })), byProject, todayMin });
});
router.post('/time', (req, res) => {
  const minutes = Math.max(1, Math.min(24 * 60, Number(req.body?.minutes) || 0));
  const rawId = req.body?.projectId;
  let projectId = null;
  if (rawId !== undefined && rawId !== null && rawId !== '') {
    const id = Number(rawId);
    if (!req.user.org_id || !Number.isSafeInteger(id) || id <= 0
      || !db.prepare('SELECT id FROM projects WHERE id = ? AND org_id = ?').get(id, req.user.org_id)) {
      return res.status(404).json({ error: 'Projet introuvable' });
    }
    projectId = id;
  }
  const info = db.prepare("INSERT INTO time_entries (user_id, project_id, label, minutes, day) VALUES (?, ?, ?, ?, COALESCE(?, date('now')))")
    .run(req.user.id, projectId, String(req.body?.label || '').slice(0, 160), minutes, req.body?.day || null);
  res.status(201).json({ id: info.lastInsertRowid });
});
router.delete('/time/:id', (req, res) => {
  db.prepare('DELETE FROM time_entries WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.json({ ok: true });
});

// ── Tableau de bord (synthèse personnelle) ──────────────────────────────────
router.get('/dashboard', (req, res) => {
  const me = req.user.id;
  const openTasks = db.prepare('SELECT COUNT(*) n FROM tasks WHERE owner_id = ? AND completed = 0').get(me).n;
  const dueTasks = db.prepare("SELECT COUNT(*) n FROM tasks WHERE owner_id = ? AND completed = 0 AND due_at IS NOT NULL AND date(due_at) <= date('now')").get(me).n;
  const eventsToday = db.prepare("SELECT COUNT(*) n FROM events WHERE owner_id = ? AND date(starts_at) = date('now')").get(me).n;
  const unread = db.prepare("SELECT COUNT(*) n FROM mail_items WHERE user_id = ? AND folder = 'inbox' AND is_read = 0").get(me).n;
  const timeToday = db.prepare("SELECT COALESCE(SUM(minutes),0) m FROM time_entries WHERE user_id = ? AND day = date('now')").get(me).m;
  const projects = req.user.org_id ? db.prepare("SELECT COUNT(*) n FROM projects WHERE status = 'active' AND org_id = ?").get(req.user.org_id).n : 0;
  const krRows = db.prepare('SELECT k.progress FROM key_results k JOIN objectives o ON o.id = k.objective_id WHERE o.owner_id = ?').all(me);
  const okrProgress = krRows.length ? Math.round(krRows.reduce((a, k) => a + k.progress, 0) / krRows.length) : 0;
  // Titres chiffrés : l'appareil les ouvre (client/src/agenda-chiffre.js).
  const upcoming = db.prepare("SELECT id, title, chiffre, starts_at AS startsAt FROM events WHERE owner_id = ? AND datetime(starts_at) >= datetime('now') ORDER BY starts_at LIMIT 5").all(me)
    .map((e) => ({ ...e, chiffre: vuePour(e.chiffre, me) }));
  const tasks = db.prepare("SELECT id, title, chiffre, due_at AS dueAt FROM tasks WHERE owner_id = ? AND completed = 0 ORDER BY (due_at IS NULL), due_at LIMIT 6").all(me)
    .map((t) => ({ ...t, chiffre: vuePour(t.chiffre, me) }));
  res.json({ stats: { openTasks, dueTasks, eventsToday, unread, timeToday, projects, okrProgress }, upcoming, tasks });
});

// ── Rapports (synthèse de L'ORGANISATION — réservés aux membres) ────────────
router.get('/reports', orgRequired, (req, res) => {
  const org = req.user.org_id;
  const tasksDone = db.prepare('SELECT COUNT(*) n FROM tasks t JOIN users u ON u.id = t.owner_id WHERE u.org_id = ? AND t.completed = 1').get(org).n;
  const tasksOpen = db.prepare('SELECT COUNT(*) n FROM tasks t JOIN users u ON u.id = t.owner_id WHERE u.org_id = ? AND t.completed = 0').get(org).n;
  const timeByProject = db.prepare("SELECT COALESCE(p.name,'(sans projet)') AS name, SUM(te.minutes) AS minutes FROM time_entries te JOIN users u ON u.id = te.user_id LEFT JOIN projects p ON p.id = te.project_id AND p.org_id = u.org_id WHERE u.org_id = ? GROUP BY p.id ORDER BY minutes DESC LIMIT 10").all(org);
  const tasksByMember = db.prepare("SELECT u.display_name AS name, COUNT(*) AS open FROM tasks t JOIN users u ON u.id = t.owner_id WHERE u.org_id = ? AND t.completed = 0 GROUP BY t.owner_id ORDER BY open DESC LIMIT 10").all(org);
  const totalTime = db.prepare('SELECT COALESCE(SUM(te.minutes),0) m FROM time_entries te JOIN users u ON u.id = te.user_id WHERE u.org_id = ?').get(org).m;
  const activeProjects = db.prepare("SELECT COUNT(*) n FROM projects WHERE status = 'active' AND org_id = ?").get(org).n;
  res.json({ tasksDone, tasksOpen, totalTime, activeProjects, timeByProject, tasksByMember });
});

export default router;
