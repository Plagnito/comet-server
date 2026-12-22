import express, { Router } from 'express';
import { authRequired } from '../auth.js';
import { fichierChezMaBox, fichierParRelais, relaisDe } from '../services/box.js';

// Fichiers partagés depuis la box maison (server/box/fichiers.js, client/src/fichiers-box.js).
//
// Le central ne fait que passer : les morceaux arrivent chiffrés de l'appareil du propriétaire
// et repartent chiffrés vers qui a le lien. Rien n'est écrit ici, pas même le nom du fichier
// (chiffré dans l'en-tête). La clé est dans le fragment du lien, que le navigateur n'envoie pas.
const router = Router();

const renvoyer = (res, r) => res.set('Cache-Control', 'no-store').status(r.statut).json(r.corps);

// ── Lien public : aucune session ───────────────────────────────────────────
router.get('/publics/:relais/:id', async (req, res) => {
  res.set('Referrer-Policy', 'no-referrer');
  renvoyer(res, await fichierParRelais(req.params.relais, 'meta', { id: req.params.id }));
});

router.get('/publics/:relais/:id/:n', async (req, res) => {
  const r = await fichierParRelais(req.params.relais, 'lire', { id: req.params.id, n: Number(req.params.n) });
  if (r.statut !== 200 || typeof r.corps?.d !== 'string') return renvoyer(res, r);
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', 'Referrer-Policy': 'no-referrer' });
  res.send(Buffer.from(r.corps.d, 'base64'));
});

// ── Le propriétaire de la box ──────────────────────────────────────────────
router.use(authRequired);

router.get('/', async (req, res) => {
  const r = await fichierChezMaBox(req.user.id, 'lister');
  if (r.statut === 200) r.corps.relais = relaisDe(req.user.id);
  renvoyer(res, r);
});

router.post('/', async (req, res) => {
  const { taille, entete, expireJours } = req.body || {};
  const r = await fichierChezMaBox(req.user.id, 'creer', { taille, entete, expireJours });
  if (r.statut === 201) r.corps.relais = relaisDe(req.user.id);
  renvoyer(res, r);
});

// Un morceau chiffré, en octets bruts (au plus 1 Mio de contenu + IV et étiquette).
router.put('/:id/morceaux/:n', express.raw({ type: 'application/octet-stream', limit: '1100kb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Morceau vide.' });
  renvoyer(res, await fichierChezMaBox(req.user.id, 'ecrire', { id: req.params.id, n: Number(req.params.n), d: req.body.toString('base64') }));
});

router.post('/:id/fin', async (req, res) => {
  renvoyer(res, await fichierChezMaBox(req.user.id, 'terminer', { id: req.params.id }));
});

router.delete('/:id', async (req, res) => {
  renvoyer(res, await fichierChezMaBox(req.user.id, 'supprimer', { id: req.params.id }));
});

export default router;
