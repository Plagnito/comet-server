import { Router } from 'express';
import { authRequired } from '../auth.js';
import { asyncHandler, AppError } from '../util/errors.js';
import { securityChange } from '../services/reauth.js';
import { preuvePasskey } from '../services/passkeys.js';
import { annoncerDepart, confirmerDepart, prevenirArrivee, departEnCours, arriveesOuvertes, etatDepart } from '../federation/demenagement.js';
import { domaineLocal } from '../federation/config.js';

// Déménager son compte vers un autre serveur Crymios (docs/demenagement.md), côté départ.
// Les échanges avec le serveur d'arrivée passent par la fédération (routes/federation.js).
const router = Router();

// Suivi après confirmation : les sessions de ce serveur sont déjà fermées.
router.get('/depart/:id/etat', (req, res) => {
  const e = etatDepart(req.params.id);
  if (!e) throw new AppError('Départ inconnu.', { status: 404 });
  res.json(e);
});

router.use(authRequired);

router.get('/', (req, res) => {
  res.json({ possible: !!domaineLocal(), depart: departEnCours(req.user.id), arriveesOuvertes: arriveesOuvertes(), domaine: domaineLocal() });
});

// 1. Annoncer la nouvelle adresse : le serveur d'arrivée dit s'il accueille ce compte.
router.post('/depart', asyncHandler(async (req, res) => {
  res.json(await annoncerDepart(req.user, req.body?.vers));
}));

// 2. Confirmer : mot de passe, second facteur, et la redirection signée par l'appareil. Comme
// tout changement sensible, les sessions de ce serveur sont fermées : le compte s'en va.
router.post('/depart/confirmer', preuvePasskey, asyncHandler(async (req, res) => {
  const { data } = securityChange(req, (user) => confirmerDepart(user, req.body?.id, req.body?.signature));
  const r = await prevenirArrivee(data.id);
  res.json({ ok: true, vers: data.vers, ...r });
}));

export default router;
