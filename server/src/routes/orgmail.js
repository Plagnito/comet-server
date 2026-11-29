import { Router } from 'express';
import { authRequired } from '../auth.js';
import * as orgmail from '../services/orgmail.js';
import { demanderDomaine, annulerDemande, derniereDemande, listerDemandes, deciderDemande } from '../services/orgmail-demandes.js';

// Adresses e-mail PRO de l'organisation (<user>@<org>.mail), gérées par le responsable.
// Le domaine se DEMANDE ; un administrateur du serveur l'accepte (cf. orgmail-demandes.js).
const router = Router();
router.use(authRequired);
const isManager = (u) => u.org_role === 'manager' && !!u.org_id;
const adminSeulement = (req, res, next) => (req.user.is_admin ? next() : res.status(403).json({ error: 'Accès réservé aux administrateurs.' }));

// ── Administration : les demandes de tout le serveur ──────────────────────────
router.get('/admin/demandes', adminSeulement, (req, res) => {
  res.json({ demandes: listerDemandes() });
});
router.post('/admin/demandes/:id/accepter', adminSeulement, (req, res) => {
  const d = deciderDemande(req.params.id, req.user, true, req.body?.reponse);
  res.json({ demande: d });
});
router.post('/admin/demandes/:id/refuser', adminSeulement, (req, res) => {
  res.json({ demande: deciderDemande(req.params.id, req.user, false, req.body?.reponse) });
});

// État pour le membre courant (+ roster et demande si responsable).
router.get('/', (req, res) => {
  if (!req.user.org_id) return res.json({ org: false });
  const cfg = orgmail.getConfig(req.user.org_id);
  const out = {
    org: true,
    domain: cfg && cfg.enabled ? cfg.domain : null,
    enabled: !!(cfg && cfg.enabled),
    canManage: isManager(req.user),
    proEmail: orgmail.proAddressFor(req.user.id, req.user.org_id),
  };
  if (isManager(req.user)) {
    out.members = orgmail.summary(req.user.org_id).members;
    out.demande = derniereDemande(req.user.org_id) || null;
  }
  res.json(out);
});

// Demander un domaine pro (responsable). Rien n'est activé avant la décision d'un administrateur.
router.post('/', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Réservé au responsable.' });
  res.status(202).json({ ok: true, demande: demanderDomaine(req.user, req.body?.domain, req.body?.motif) });
});

router.delete('/demande', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Réservé au responsable.' });
  annulerDemande(req.user.org_id);
  res.json({ ok: true });
});

// (Re)provisionner l'adresse pro d'un membre, avec une partie locale au choix (responsable).
router.post('/provision', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Réservé au responsable.' });
  const r = orgmail.provisionMember(req.user.org_id, Number(req.body.userId), req.body.local);
  if (!r.ok) return res.status(400).json(r);
  res.json({ ...r, ...orgmail.summary(req.user.org_id) });
});

// Désactiver le domaine pro (retire les adresses) — responsable. Le domaine reste attaché à
// l'organisation (historique) : aucune autre ne pourra le reprendre.
router.delete('/', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Réservé au responsable.' });
  const r = orgmail.disable(req.user.org_id);
  res.json(r);
});

export default router;
