import { Router } from 'express';
import { authRequired } from '../auth.js';
import { boxDuJeton, relayerALaBox } from '../services/box.js';
import {
  creerBoite, deposer, lire, supprimer, tourner, fermer, RefusDepot, signalerInvite,
  lireCarnetInvite, ecrireCarnetInvite, oublierCarnetInvite,
} from '../services/depot.js';

// Dépôt opaque (services/depot.js). Monté seulement si COMET_DEPOT_OPAQUE=1 (server.js).
//
// Les droits voyagent dans l'en-tête Authorization, chacun sous son propre nom :
//   Depot <secret>  ·  Lecture <secret>  ·  Suppression <secret>  ·  Gestion <secret>
// Jamais dans l'adresse : une adresse finit dans les journaux des proxys et du tunnel.
const router = Router();

const droitPresente = (req, nom) => {
  const h = String(req.headers.authorization || '');
  return h.startsWith(`${nom} `) ? h.slice(nom.length + 1).trim() : '';
};

// Erreurs : une seule forme, sans détail qui distinguerait une boîte absente d'un droit faux.
function traiter(res, fn) {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(fn());
  } catch (e) {
    if (e instanceof RefusDepot) return res.status(e.statut).json({ error: e.message });
    console.error('dépôt opaque :', e.message);
    res.status(500).json({ error: 'Erreur.' });
  }
}

/**
 * Création : anti-abus par une session ou un jeton de box. ⚠️ Cela relie le compte à la boîte
 * au moment de la création (limite documentée, cf. services/depot.js).
 */
function createurAuthentifie(req, res, next) {
  const h = String(req.headers.authorization || '');
  const box = h.startsWith('Bearer cbx_') ? boxDuJeton(h.slice(7)) : null;
  if (box) { req.createurDepot = `box:${box.id}`; return next(); }
  return authRequired(req, res, () => { req.createurDepot = `compte:${req.user.id}`; next(); });
}

// L'application demande si le dépôt existe ici avant d'en montrer les réglages (étape 4 : un
// invité sans box). Monté seulement quand il est actif : désactivé, cette adresse rend 404.
router.get('/etat', (req, res) => res.set('Cache-Control', 'no-store').json({ actif: true }));

// L'appareil d'un invité (étape 4) se signale à chaque relève, et en partant : tant qu'il
// relève, le serveur ne garde pas de seconde copie de ce qui lui est déposé (routes/mail.js).
router.post('/invite', authRequired, (req, res) => {
  signalerInvite(req.user.id, req.body?.actif !== false);
  res.set('Cache-Control', 'no-store').json({ actif: req.body?.actif !== false });
});

// Le carnet scellé de l'invité (services/depot.js) : reprendre sur un autre appareil.
// `?entete=1` : sans le carnet lui-même, pour qu'un appareil vérifie à chaque relève qu'il est
// toujours celui qui reçoit, sans retélécharger le carnet.
router.get('/invite/carnet', authRequired, (req, res) => {
  const c = lireCarnetInvite(req.user.id);
  res.set('Cache-Control', 'no-store');
  if (!c) return res.status(404).json({ error: 'Aucun carnet.' });
  res.json(req.query.entete ? { appareil: c.appareil, majLe: c.majLe } : c);
});
router.put('/invite/carnet', authRequired, (req, res) => traiter(res, () => ecrireCarnetInvite(req.user.id, {
  scelle: req.body?.scelle, appareil: req.body?.appareil, reprendre: req.body?.reprendre === true,
})));
router.post('/invite/carnet/oublier', authRequired, (req, res) => traiter(res, () => oublierCarnetInvite(req.user.id, req.body?.appareil)));

router.post('/boites', createurAuthentifie, (req, res) => traiter(res, () => creerBoite({
  boite: req.body?.boite, empreintes: req.body?.empreintes, quota: req.body?.quota, createur: req.createurDepot,
})));

router.post('/boites/:boite/objets', (req, res) => traiter(res, () => deposer({
  boite: req.params.boite, secret: droitPresente(req, 'Depot'),
  objet: req.body?.objet, chiffre: req.body?.chiffre, ttlJours: req.body?.ttlJours,
})));

router.get('/boites/:boite/objets', (req, res) => traiter(res, () => lire({
  boite: req.params.boite, secret: droitPresente(req, 'Lecture'), apres: req.query.apres, limite: req.query.limite,
})));

router.delete('/boites/:boite/objets/:objet', (req, res) => traiter(res, () => supprimer({
  boite: req.params.boite, secret: droitPresente(req, 'Suppression'), objet: req.params.objet,
})));

router.post('/boites/:boite/rotation', (req, res) => traiter(res, () => tourner({
  boite: req.params.boite, secret: droitPresente(req, 'Gestion'), empreintes: req.body?.empreintes,
})));

router.delete('/boites/:boite', (req, res) => traiter(res, () => fermer({
  boite: req.params.boite, secret: droitPresente(req, 'Gestion'),
})));

export default router;

/**
 * Le relais d'une box : `/api/box/relais/<numéro>/depot/v1/…`, les mêmes routes que le dépôt
 * du central. Le DÉPÔT y passe toujours ; la box relève ses propres boîtes chez elle. Étape 4 :
 * si la box s'est ouverte à « mes invités », un invité y crée aussi ses boîtes (en-tête
 * `Invitation <code>`), les lit, les vide, en fait tourner les droits et les ferme. Le central
 * ne tranche rien : les droits voyagent tels quels jusqu'à la box, qui seule en connaît
 * l'empreinte, et c'est elle qui refuse.
 */
export const relaisBox = Router();
const relayer = (op, extraire) => async (req, res) => {
  const r = await relayerALaBox(req.params.relais, {
    op,
    boite: req.params.boite || '',
    objet: req.params.objet || '',
    autorisation: String(req.headers.authorization || ''),
    ...extraire(req),
  });
  res.set('Cache-Control', 'no-store').status(r.statut).json(r.corps);
};
const base = '/:relais/depot/v1/boites';
relaisBox.post(base, relayer('creer', (req) => ({
  // `garde` : la boîte de sauvegarde d'un invité (server/box/invites.js). Le central ne fait que
  // passer la demande ; son propre dépôt ne connaît pas la sauvegarde.
  corps: { boite: req.body?.boite, empreintes: req.body?.empreintes, quota: req.body?.quota, ...(req.body?.garde === true ? { garde: true } : {}) },
})));
relaisBox.post(`${base}/:boite/objets`, relayer('deposer', (req) => ({
  objet: req.body?.objet, corps: { objet: req.body?.objet, chiffre: req.body?.chiffre },
})));
relaisBox.get(`${base}/:boite/objets`, relayer('lire', (req) => ({
  query: { apres: String(req.query.apres || ''), limite: String(req.query.limite || '') },
})));
relaisBox.delete(`${base}/:boite/objets/:objet`, relayer('supprimer', () => ({})));
relaisBox.post(`${base}/:boite/rotation`, relayer('tourner', (req) => ({ corps: { empreintes: req.body?.empreintes } })));
relaisBox.delete(`${base}/:boite`, relayer('fermer', () => ({})));
