import { Router } from 'express';
import { authRequired } from '../auth.js';
import { definir, etat, exporter } from '../services/conservation.js';

// Conservation du courrier chiffré (docs/confidentialite-persistante.md).
//   GET  /api/conservation          → choix, préavis, ce qui sera effacé sous 30 jours
//   PUT  /api/conservation { mois } → 0 (conserver) | 6 | 12 | 24
//   GET  /api/conservation/export   → le courrier à exporter, CHIFFRÉ, par pages
//        ?tout=1 (tout le courrier chiffré) ou ?jours=N (ce qui échoit sous N jours)
//        &apres=<itemId> pour la page suivante (`suite` dans la réponse)
const router = Router();
router.use(authRequired);

router.get('/', (req, res) => res.json(etat(req.user.id)));

router.put('/', (req, res) => {
  const mois = req.body?.mois;
  try {
    res.json(definir(req.user.id, typeof mois === 'number' ? mois : NaN));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.get('/export', (req, res) => {
  const jours = Math.min(Math.max(Number.parseInt(req.query.jours, 10) || 30, 0), 3660);
  res.json(exporter(req.user.id, {
    tout: req.query.tout === '1', dansJours: jours,
    apres: Number.parseInt(req.query.apres, 10) || 0, limite: req.query.limite,
  }));
});

export default router;
