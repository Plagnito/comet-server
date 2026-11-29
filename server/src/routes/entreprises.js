import { Router } from 'express';
import { authRequired } from '../auth.js';
import {
  maDemande, demanderEntreprise, annulerDemande, listerDemandes, deciderDemande,
  monEntreprise, quitterEntreprise, retirerMembre, nommerResponsable,
} from '../services/entreprises.js';

// Entreprises créées dans Crymios, sans Atlas (cf. services/entreprises.js).
const router = Router();
router.use(authRequired);
const adminSeulement = (req, res, next) => (req.user.is_admin ? next() : res.status(403).json({ error: 'Accès réservé aux administrateurs.' }));

router.get('/', (req, res) => {
  res.json({ entreprise: monEntreprise(req.user), demande: req.user.org_id ? null : (maDemande(req.user.id) || null), organisation: !!req.user.org_id });
});
router.post('/demande', (req, res) => {
  res.status(202).json({ demande: demanderEntreprise(req.user, req.body?.nom, req.body?.motif) });
});
router.delete('/demande', (req, res) => { annulerDemande(req.user.id); res.json({ ok: true }); });
router.post('/quitter', (req, res) => res.json({ ok: true, ...quitterEntreprise(req.user) }));
router.post('/membres/:id/retirer', (req, res) => { retirerMembre(req.user, req.params.id); res.json({ ok: true }); });
router.post('/membres/:id/responsable', (req, res) => { nommerResponsable(req.user, req.params.id); res.json({ ok: true }); });

router.get('/admin/demandes', adminSeulement, (req, res) => res.json({ demandes: listerDemandes() }));
router.post('/admin/demandes/:id/accepter', adminSeulement, (req, res) => res.json({ demande: deciderDemande(req.params.id, req.user, true, req.body?.reponse) }));
router.post('/admin/demandes/:id/refuser', adminSeulement, (req, res) => res.json({ demande: deciderDemande(req.params.id, req.user, false, req.body?.reponse) }));

export default router;
