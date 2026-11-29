import { Router } from 'express';
import { authRequired } from '../auth.js';
import { db } from '../db.js';
import { resume, page, oublier } from '../services/archive.js';

// Archivage sur clé USB (docs/archive-usb.md). L'app de bureau copie, vérifie, PUIS demande
// l'oubli : le serveur n'efface jamais de lui-même ce qui part sur la clé.
//   GET  /api/archive?jours=30                    → combien d'éléments partiraient
//   GET  /api/archive/page?jours=30&apres=<itemId> → une page à archiver (`suite` = page suivante)
//   POST /api/archive/oublier { itemIds, jours }   → efface la copie du compte, archivée et vérifiée
const router = Router();
router.use(authRequired);
router.use((req, res, next) => {
  const u = db.prepare('SELECT is_box, is_system FROM users WHERE id = ?').get(req.user.id);
  if (!u || u.is_box || u.is_system) return res.status(409).json({ error: 'Archivage indisponible pour ce compte.' });
  next();
});

router.get('/', (req, res) => res.json(resume(req.user.id, { jours: req.query.jours })));
router.get('/page', (req, res) => res.json(page(req.user.id, { jours: req.query.jours, apres: req.query.apres, limite: req.query.limite })));
router.post('/oublier', (req, res) => {
  try {
    res.json(oublier(req.user.id, req.body?.itemIds, { jours: req.body?.jours }));
  } catch (e) {
    res.status(500).json({ error: 'Effacement impossible pour le moment.' });
  }
});

export default router;
