import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { requestHost } from '../util/proxy.js';
import { paquetBox } from '../services/paquet-box.js';
import { baseUrl } from '../util/adresse-publique.js';
import {
  creerBox, retirerBox, etatBox, reglerOubli, enregistrerCertificat,
  boxRequise, journalPourBox, accuserParLaBox,
} from '../services/box.js';

// La box maison, étape 1. Le pourquoi et les limites sont dans services/box.js et
// docs/box-maison.md.
const router = Router();

// ── Routes de la BOX (jeton cbx_…) ─────────────────────────────────────────
// Déclarées AVANT `authRequired` : le jeton de box n'est pas un jeton de session, et il
// n'ouvre que ces deux routes-là.

/** La box relit la boîte de son propriétaire depuis son curseur. */
router.get('/journal', boxRequise, (req, res) => {
  const depuis = Number.parseInt(req.query.depuis, 10) || 0;
  res.json({ userId: req.box.user_id, ...journalPourBox(req.box.user_id, depuis, req.query.limite) });
});

/**
 * « Je les ai écrits sur mon disque. » La box n'accuse qu'APRÈS avoir validé son
 * écriture : accuser puis perdre l'écriture, c'est perdre le message si le central oublie.
 */
router.post('/recu', boxRequise, (req, res) => {
  res.json({ ok: true, ...accuserParLaBox(req.box, req.body?.items, req.body?.jusqua) });
});

/**
 * Le code de la box, à la version exacte de ce serveur, pour l'installer ou la mettre à jour.
 * Réservé à une box appairée : le jeton cbx_ ouvre ceci, rien de plus.
 */
router.get('/paquet', boxRequise, (req, res) => {
  const p = paquetBox();
  res.set('Content-Type', 'application/gzip');
  res.set('Content-Disposition', 'attachment; filename="comet-box.tar.gz"');
  res.set('X-Comet-Box-Version', p.version);
  res.set('Cache-Control', 'no-store');
  res.send(p.octets);
});

// ── Installation : le script, public (il ne contient aucun secret) ──────────
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'deploy', 'installer-box.sh');
const ADRESSE_SURE = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;

/**
 * `curl -fsSL <serveur>/api/box/installer.sh | sudo bash -s -- <jeton>` : le script arrive
 * avec l'adresse de CE serveur déjà remplie. L'adresse vient de COMET_BASE_URL quand elle est
 * réglée ; sinon de la requête, et seulement si elle a une forme d'adresse simple — elle est
 * écrite dans un script shell, rien d'autre n'y passe.
 */
router.get('/installer.sh', (req, res) => {
  const adresse = baseUrl(req); // COMET_BASE_URL, ou l'autre adresse déclarée sous laquelle on nous appelle
  const central = ADRESSE_SURE.test(adresse) ? adresse : '';
  let texte;
  try { texte = readFileSync(SCRIPT, 'utf8'); } catch { return res.status(404).type('text/plain').send('Script indisponible sur ce serveur.\n'); }
  res.type('text/x-shellscript; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.send(texte.replace('CENTRAL_PAR_DEFAUT=""', `CENTRAL_PAR_DEFAUT="${central}"`));
});

// ── Routes de l'UTILISATEUR (sa session) ───────────────────────────────────
router.use(authRequired);

router.get('/', (req, res) => res.json({ box: etatBox(req.user.id) }));

/** Crée la box du compte (ou la remplace) : le jeton n'est rendu qu'ici, une fois. */
router.post('/', (req, res) => {
  const { jeton, box } = creerBox(req.user.id, req.body?.nom);
  res.status(201).json({ jeton, box });
});

router.delete('/', (req, res) => {
  if (!retirerBox(req.user.id)) return res.status(404).json({ error: 'Aucune box pour ce compte.' });
  res.json({ ok: true });
});

/**
 * Le certificat de la clé de la box, signé sur l'appareil par l'identité du compte APRÈS
 * que l'utilisateur a constaté que le code affiché par la box est le même que le sien.
 */
router.put('/certificat', (req, res) => {
  const r = enregistrerCertificat(req.user.id, req.body?.certificat);
  if (!r.ok) return res.status(400).json({ error: r.erreur });
  res.json({ ok: true, box: etatBox(req.user.id) });
});

/** Le central oublie-t-il ce que la box a confirmé ? Désactivé par défaut. */
router.post('/oubli', (req, res) => {
  if (!reglerOubli(req.user.id, req.body?.actif === true)) return res.status(404).json({ error: 'Aucune box pour ce compte.' });
  res.json({ ok: true, box: etatBox(req.user.id) });
});

export default router;
