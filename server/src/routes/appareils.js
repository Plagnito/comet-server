import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import {
  enregistrerAppareil, appareilsDe, oublierAppareil,
  accuserReception, enAttentePour, purgerCeQuiPeutLEtre,
  JOURS_AVANT_ABANDON, remiseDirecteActive,
} from '../services/remisedirecte.js';
import { elementsPourAppareil } from './mail.js';
import { etatHorsServeur, horsServeurImpose, suivreLeCourrierDejaLa } from '../services/hors-serveur.js';

// Les appareils d'un compte, et la remise directe qui s'appuie dessus.
// Le pourquoi et les limites exactes sont dans services/remisedirecte.js.
const router = Router();
router.use(authRequired);

router.get('/', (req, res) => {
  const u = db.prepare('SELECT remise_directe, remise_directe_choix FROM users WHERE id = ?').get(req.user.id);
  res.json({
    appareils: appareilsDe(req.user.id),
    remiseDirecte: !!u?.remise_directe,
    // 'accepte' | 'refuse' | 'existant' (compte d'avant la question) | null (jamais demandé).
    choix: u?.remise_directe_choix ?? null,
    // Seul un compte qui n'a jamais rien choisi se voit proposer de garder son courrier chez lui.
    aProposer: !!u && u.remise_directe_choix == null && !u.remise_directe,
    joursAvantAbandon: JOURS_AVANT_ABANDON,
    // L7 : null, ou le délai pour installer l'app et l'état du transit. Un compte L7 ne peut
    // pas répondre « laisser sur le serveur » ni couper la remise directe.
    horsServeur: etatHorsServeur(req.user.id),
  });
});

/**
 * Un appareil se présente. Idempotent : la même clé rafraîchit la ligne existante
 * plutôt que d'en créer une seconde — sinon chaque lancement de l'application
 * ajouterait un appareil fantôme, et chaque fantôme retiendrait les purges.
 */
router.post('/', (req, res) => {
  const { cle, nom, plateforme } = req.body || {};
  const a = enregistrerAppareil(req.user.id, cle, nom, plateforme);
  if (!a) return res.status(400).json({ error: 'Identifiant d\'appareil manquant.' });
  // L7 : un appareil arrive après l'activation, le courrier reçu entre-temps part aussi.
  if (horsServeurImpose(req.user.id) && remiseDirecteActive(req.user.id)) suivreLeCourrierDejaLa(req.user.id);
  res.json({ appareil: a });
});

router.delete('/:id', (req, res) => {
  if (!oublierAppareil(req.user.id, Number(req.params.id))) {
    return res.status(404).json({ error: 'Appareil introuvable' });
  }
  res.json({ ok: true });
});

/**
 * Active ou coupe la remise directe.
 *
 * L'activation ne touche PAS au courrier déjà reçu : elle ne vaut que pour ce qui
 * arrivera ensuite. Effacer rétroactivement ce que l'utilisateur n'a peut-être pas
 * encore lu sur un second appareil serait une mauvaise surprise irréversible.
 */
router.post('/remise-directe', (req, res) => {
  const actif = req.body?.actif === true;
  if (!actif && horsServeurImpose(req.user.id)) {
    return res.status(403).json({
      error: 'Sur ce serveur, un nouveau compte garde son courrier sur ses appareils : la remise directe ne peut pas être coupée.',
      code: 'hors_serveur_impose',
    });
  }
  // Activer ou couper, c'est répondre à la question : elle ne sera plus posée.
  db.prepare('UPDATE users SET remise_directe = ?, remise_directe_choix = ? WHERE id = ?')
    .run(actif ? 1 : 0, actif ? 'accepte' : 'refuse', req.user.id);
  // En coupant l'option, les messages en attente n'ont plus de raison d'être suivis —
  // mais ils restent sur le serveur, ce qui est précisément ce que l'utilisateur demande.
  if (!actif) db.prepare('DELETE FROM remises WHERE user_id = ?').run(req.user.id);
  // L7 : le courrier reçu pendant le délai (dans le navigateur) part lui aussi, une fois copié.
  else suivreLeCourrierDejaLa(req.user.id);
  res.json({ ok: true, remiseDirecte: actif });
});

/** Ce que cet appareil doit encore récupérer avant que le serveur ne l'oublie. */
router.get('/en-attente', (req, res) => {
  const cle = String(req.query.cle || '');
  if (!cle) return res.status(400).json({ error: 'Identifiant d\'appareil manquant.' });
  res.json({ items: enAttentePour(req.user.id, cle) });
});

/**
 * Ce que cet appareil doit garder, prêt à être écrit chez lui : une page d'éléments
 * complets (voir `elementsPourAppareil`), sans rien marquer lu.
 *
 * `disparus` : des éléments encore suivis que le compte n'a plus (supprimés ailleurs
 * entre-temps, éphémère expiré). L'appareil les accuse tels quels : il n'y a rien à
 * garder, et l'accusé referme le suivi.
 */
router.get('/elements', (req, res) => {
  const cle = String(req.query.cle || '');
  if (!cle) return res.status(400).json({ error: 'Identifiant d\'appareil manquant.' });
  const limite = Math.min(Math.max(Number.parseInt(req.query.limite, 10) || 20, 1), 50);
  // `apres` : l'appareil peut laisser un élément en attente (pièce jointe encore en
  // route, message éphémère qu'il ne garde pas) ; sans curseur, ces éléments-là
  // occuperaient indéfiniment la première page et il ne verrait jamais la suite.
  const apres = Number.parseInt(req.query.apres, 10) || 0;
  const ids = enAttentePour(req.user.id, cle).filter((id) => id > apres);
  const page = ids.slice(0, limite);
  const items = elementsPourAppareil(req.user.id, page);
  const trouves = new Set(items.map((i) => i.itemId));
  res.json({ items, disparus: page.filter((id) => !trouves.has(id)), reste: Math.max(ids.length - page.length, 0) });
});

/**
 * « Je les ai, tu peux oublier. »
 *
 * C'est le seul endroit qui déclenche l'effacement dans le cas courant. Un appareil ne
 * doit accuser réception qu'APRÈS avoir écrit le message sur son propre stockage :
 * accuser puis échouer à enregistrer, c'est perdre le message pour de bon.
 */
router.post('/recu', (req, res) => {
  const cle = String(req.body?.cle || '');
  const items = Array.isArray(req.body?.items) ? req.body.items.map(Number).filter(Number.isInteger) : [];
  if (!cle) return res.status(400).json({ error: 'Identifiant d\'appareil manquant.' });

  const r = accuserReception(req.user.id, cle, items);
  if (!r.ok) return res.status(404).json({ error: 'Appareil non enregistré.', code: r.erreur });
  res.json(r);
});

/** Balayage manuel — utile pour les tests et pour un bouton d'entretien. */
router.post('/purger', (req, res) => {
  res.json({ ok: true, purges: purgerCeQuiPeutLEtre(req.user.id) });
});

export default router;
