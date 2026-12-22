// Journal de transparence des clés (chantier C2) : voir services/transparence.js.
// La tête, les entrées et les preuves de cohérence sont PUBLIQUES : un témoin (une autre
// instance, un script chez un tiers) doit pouvoir recopier et vérifier le journal sans
// compte. Les feuilles ne portent que des empreintes, l'adresse comprise.
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { tete, entrees, coherence, preuvePour, historiquePour } from '../services/transparence.js';

const router = Router();
const entier = (v) => (/^\d{1,12}$/.test(String(v ?? '')) ? Number(v) : null);
const MAX_ENTREES = 1000;

router.get('/tete', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await tete()); } catch (e) { next(e); }
});

router.get('/entrees', async (req, res, next) => {
  try {
    const debut = entier(req.query.debut) ?? 0;
    const fin = Math.min(entier(req.query.fin) ?? debut + MAX_ENTREES, debut + MAX_ENTREES);
    res.json({ entrees: await entrees(debut, fin) });
  } catch (e) { next(e); }
});

router.get('/coherence', async (req, res, next) => {
  try {
    const de = entier(req.query.de); const a = entier(req.query.a);
    const preuve = de == null || a == null ? null : await coherence(de, a);
    if (!preuve) return res.status(400).json({ error: 'Tailles invalides (0 ≤ de ≤ a ≤ taille du journal).' });
    res.json({ de, a, preuve });
  } catch (e) { next(e); }
});

router.get('/preuve', authRequired, async (req, res, next) => {
  try {
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!email.includes('@') || email.length > 254) return res.status(400).json({ error: 'Adresse invalide.' });
    res.json(await preuvePour(email));
  } catch (e) { next(e); }
});

router.get('/moi', authRequired, async (req, res, next) => {
  try { res.json(await historiquePour(req.user.email)); } catch (e) { next(e); }
});

export default router;
