import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import { isOnline, onlineUserIds } from '../ws.js';
import { activite } from '../services/activite.js';
import { flux } from '../services/trafic.js';
import { localCommit } from '../services/updater.js';
import { volumes, courrierLent, maintenirVolumes, limiteOrganisation, usageOrganisation, reglerLimiteOrganisation, UPLOAD_LIMITS, limiteCompte, limiteTotale, reglerLimiteCompte } from '../services/attachment-storage.js';
import { estEntrepriseCrymios } from '../services/entreprises.js';
import { lisible } from '../services/quota.js';

const router = Router();
router.use(authRequired);
router.use((req, res, next) => {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Accès réservé aux administrateurs' });
  next();
});

const count = (sql, ...p) => db.prepare(sql).get(...p)?.n ?? 0;

// Ce que fait ce serveur : connexions sortantes, requêtes reçues, ce qu'il garde.
router.get('/activite', (req, res) => {
  res.set('Cache-Control', 'no-store').json(activite({ version: localCommit() }));
});

// Données reçues et envoyées, par heure (jours <= 2) ou par jour : ?jours=1|7|30.
router.get('/trafic', (req, res) => {
  res.set('Cache-Control', 'no-store').json(flux(req.query.jours));
});

// ── Journal des actions d'administration ────────────────────────────────────
// Accorder les droits d'administration ou supprimer un compte se fait avec la seule
// session : sans trace, une session volée ou un administrateur indélicat ne laissait
// rien derrière lui. Le journal ne contient aucun contenu, seulement qui a fait quoi à
// quel compte, et quand. Il n'est pas effaçable par l'API.
db.exec(`CREATE TABLE IF NOT EXISTS admin_journal (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  acteur_id INTEGER,
  acteur    TEXT NOT NULL,
  action    TEXT NOT NULL,
  cible_id  INTEGER,
  cible     TEXT,
  detail    TEXT,
  quand     TEXT NOT NULL DEFAULT (datetime('now'))
)`);
function journaliser(req, action, cible, detail = null) {
  db.prepare('INSERT INTO admin_journal (acteur_id, acteur, action, cible_id, cible, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user.id, req.user.email, action, cible?.id ?? null, cible?.email ?? null, detail);
}
router.get('/journal', (req, res) => {
  const limite = Math.min(500, Math.max(1, Number(req.query.limite) || 100));
  res.json({ entrees: db.prepare('SELECT * FROM admin_journal ORDER BY id DESC LIMIT ?').all(limite) });
});

// ── Statistiques globales ───────────────────────────────────────────────────
router.get('/stats', (req, res) => {
  res.json({
    users: count('SELECT COUNT(*) AS n FROM users WHERE is_system = 0 AND distant_domaine IS NULL'),
    online: onlineUserIds().length,
    messages: count('SELECT COUNT(*) AS n FROM messages'),
    sessions: count('SELECT COUNT(*) AS n FROM sessions'),
    pendingAttachments: count('SELECT COUNT(*) AS n FROM attachments'),
    twoFactor: count('SELECT COUNT(*) AS n FROM users WHERE totp_enabled = 1'),
  });
});

// ── Liste des comptes ───────────────────────────────────────────────────────
router.get('/users', (req, res) => {
  const rows = db.prepare(`
    SELECT u.id, u.email, u.display_name AS displayName, u.created_at AS createdAt,
           u.is_admin AS isAdmin, u.totp_enabled AS twoFactor, u.is_system AS isSystem,
           u.can_pipelines AS canPipelines,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS sessions,
           (SELECT MAX(s.last_seen) FROM sessions s WHERE s.user_id = u.id) AS lastSeen
    FROM users u WHERE u.distant_domaine IS NULL -- correspondants d'autres serveurs : pas des comptes d'ici
    ORDER BY u.is_system ASC, u.created_at ASC
  `).all();
  res.json({
    users: rows.map((u) => ({
      id: u.id, email: u.email, displayName: u.displayName, createdAt: u.createdAt,
      isAdmin: !!u.isAdmin, twoFactor: !!u.twoFactor, isSystem: !!u.isSystem,
      canPipelines: !!u.canPipelines,
      sessions: u.sessions, lastSeen: u.lastSeen, online: isOnline(u.id),
    })),
  });
});

// ── Modifier un compte (droits admin) ───────────────────────────────────────
router.patch('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND distant_domaine IS NULL').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Compte introuvable' });
  if (typeof req.body.isAdmin === 'boolean') {
    if (u.id === req.user.id && !req.body.isAdmin) return res.status(400).json({ error: 'Vous ne pouvez pas retirer vos propres droits' });
    // Un compte système ou une boîte (partagée, agent) n'est pas une personne : il ne doit
    // jamais porter les droits d'administration.
    if (req.body.isAdmin && (u.is_system || u.is_box)) return res.status(400).json({ error: 'Ce compte ne peut pas être administrateur', code: 'admin_interdit' });
    if (!!u.is_admin !== req.body.isAdmin) {
      db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(req.body.isAdmin ? 1 : 0, u.id);
      journaliser(req, req.body.isAdmin ? 'admin:accorder' : 'admin:retirer', u);
    }
  }
  if (typeof req.body.canPipelines === 'boolean' && !!u.can_pipelines !== req.body.canPipelines) {
    db.prepare('UPDATE users SET can_pipelines = ? WHERE id = ?').run(req.body.canPipelines ? 1 : 0, u.id);
    journaliser(req, req.body.canPipelines ? 'pipelines:accorder' : 'pipelines:retirer', u);
  }
  res.json({ ok: true });
});

// ── Supprimer un compte ─────────────────────────────────────────────────────
router.delete('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND distant_domaine IS NULL').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Compte introuvable' });
  if (u.is_system) return res.status(400).json({ error: 'Compte système non supprimable' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'Vous ne pouvez pas vous supprimer vous-même' });

  // Nettoie les références sans ON DELETE CASCADE puis supprime (transaction)
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM messages WHERE sender_id = ?').run(u.id); // cascade recipients/mail_items/message_keys liés
    db.prepare('DELETE FROM mail_items WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM recipients WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM message_keys WHERE user_id = ?').run(u.id);
    db.prepare('UPDATE tasks SET assignee_id = NULL WHERE assignee_id = ?').run(u.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    journaliser(req, 'compte:supprimer', u);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('[admin] suppression compte échouée:', e);
    return res.status(500).json({ error: 'Suppression impossible', code: 'delete_failed' });
  }
  res.json({ ok: true });
});

// ── Volumes de stockage des fichiers (docs/stockage-et-fichiers.md, lot 1) ──────
// Disques rapides qui reçoivent tout, disques lents qui reçoivent ce qu'on ne lit plus.
const repondreErreur = (res, e) => {
  if (e?.expose) return res.status(e.status || 400).json({ error: e.message, code: e.code });
  if (e instanceof SyntaxError) return res.status(400).json({ error: 'Réglage des volumes illisible', code: 'volumes_invalides' });
  throw e;
};
// L6 : l'état rendu porte aussi le courrier archivé sur les disques lents.
const etatVolumes = (etat = volumes.etat()) => ({ ...etat, courrier: courrierLent.etat() });
router.get('/volumes', (req, res) => {
  res.set('Cache-Control', 'no-store').json(etatVolumes());
});
router.put('/volumes', (req, res) => {
  try {
    const etat = volumes.enregistrer(req.body);
    journaliser(req, 'volumes:regler', null, `${etat.volumes.map((v) => `${v.id}:${v.type}`).join(',')} courrier:${etat.courrierApresJours || 0}j`);
    res.json(etatVolumes(etat));
  } catch (e) { repondreErreur(res, e); }
});
router.post('/volumes/hierarchiser', async (req, res) => {
  try {
    const rapport = await maintenirVolumes();
    journaliser(req, 'volumes:hierarchiser', null, `${rapport.deplaces} déplacé(s), ${rapport.echecs.length} échec(s), courrier ${rapport.courrier.deplaces} message(s)`);
    res.json(rapport);
  } catch (e) { repondreErreur(res, e); }
});
// Ramène dans la base principale le courrier d'un disque lent, avant de le retirer.
router.post('/volumes/:id/rapatrier-courrier', (req, res) => {
  try {
    let total = 0; let r;
    do { r = courrierLent.rapatrier(String(req.params.id)); total += r.rapatries; } while (r.rapatries > 0 && !r.echecs.length);
    journaliser(req, 'volumes:rapatrier-courrier', null, `${req.params.id} : ${total} message(s)`);
    res.json({ rapatries: total, echecs: r.echecs, raison: r.raison || null, etat: etatVolumes() });
  } catch (e) { repondreErreur(res, e); }
});

// ── Organisations : place occupée et plafond commun ─────────────────────────
// Une organisation, ici, c'est un numéro porté par des comptes (users.org_id) : une entreprise
// créée dans Crymios ou une organisation venue d'Atlas. On liste aussi celles qui ont un
// plafond réglé mais plus aucun membre, pour pouvoir le retirer.
function vueOrganisation(orgId) {
  const membres = db.prepare('SELECT COUNT(*) AS n, MAX(org_name) AS nom FROM users WHERE org_id = ? AND is_system = 0').get(orgId);
  const limite = limiteOrganisation(orgId);
  return {
    id: orgId, nom: membres.nom || null, membres: membres.n,
    origine: estEntrepriseCrymios(orgId) ? 'crymios' : 'externe',
    utilise: usageOrganisation(orgId), limite: limite.octets, parDefaut: limite.parDefaut,
  };
}
router.get('/organisations', (req, res) => {
  const ids = db.prepare(`SELECT org_id FROM users WHERE org_id IS NOT NULL AND is_system = 0
    UNION SELECT org_id FROM org_quota`).all().map((r) => r.org_id);
  const organisations = ids.map(vueOrganisation).sort((a, b) => b.utilise - a.utilise || String(a.nom).localeCompare(String(b.nom)));
  const compte = limiteCompte(); const serveur = limiteTotale();
  res.set('Cache-Control', 'no-store').json({ organisations, parDefaut: UPLOAD_LIMITS.org,
    parCompte: compte.octets, parCompteSource: compte.source, placeServeur: serveur.octets, placeServeurSource: serveur.source });
});
// Place de chaque compte. Corps : { octets: entier > 0 } ou { octets: null } (toute la place du serveur).
router.put('/quota-compte', (req, res) => {
  const brut = req.body?.octets;
  if (brut !== null && typeof brut !== 'number') return res.status(400).json({ error: 'Place invalide' });
  try {
    const r = reglerLimiteCompte(brut);
    journaliser(req, 'stockage:quota-compte', null, brut === null ? `toute la place du serveur (${lisible(r.octets)})` : lisible(r.octets));
    res.json({ parCompte: r.octets, parCompteSource: r.source });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Réglage impossible', code: e.code });
  }
});
// Corps : { octets: entier >= 0 } (0 = aucun plafond pour elle) ou { octets: null } (défaut du serveur).
router.put('/organisations/:id/quota', (req, res) => {
  const orgId = Number(req.params.id);
  if (!Number.isSafeInteger(orgId)) return res.status(400).json({ error: 'Organisation invalide' });
  const connue = db.prepare('SELECT 1 FROM users WHERE org_id = ? UNION SELECT 1 FROM org_quota WHERE org_id = ?').get(orgId, orgId);
  if (!connue) return res.status(404).json({ error: 'Organisation inconnue' });
  // Un nombre ou null, rien d'autre : Number('') vaut 0, et 0 veut dire « aucun plafond ».
  const brut = req.body?.octets;
  if (brut !== null && typeof brut !== 'number') return res.status(400).json({ error: 'Plafond invalide' });
  const octets = brut;
  try {
    reglerLimiteOrganisation(orgId, octets);
    const vue = vueOrganisation(orgId);
    const plafond = octets === null ? `défaut du serveur (${vue.limite ? lisible(vue.limite) : 'aucun'})` : (octets === 0 ? 'aucun plafond' : lisible(octets));
    journaliser(req, 'organisation:quota', null, `${vue.nom || `n° ${orgId}`} : ${plafond}`);
    res.json(vue);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Réglage impossible' });
  }
});

export default router;
