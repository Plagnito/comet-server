// Comet s'appelle désormais Crymios : les PAGES demandées sous l'ancien nom sont renvoyées vers
// l'adresse principale (COMET_BASE_URL).
//
//   COMET_REDIRIGER_DEPUIS  noms d'hôte à rediriger, séparés par des virgules
//                           (ex. comet.plagnito.com). Vide : rien n'est redirigé.
//
// Ce qui n'est JAMAIS redirigé :
//  - l'API (/api/…), le temps réel (/ws) et tout ce qui n'est pas une page : les applications
//    installées (Android, extension, connecteur…) gardent l'ancienne adresse et doivent
//    continuer de marcher sans mise à jour ;
//  - l'application de bureau : elle n'accepte de naviguer que sur SON serveur, une redirection
//    vers un autre nom la couperait. Elle change d'adresse dans sa propre mise à jour.
// Redirection temporaire (302) : un navigateur ne la retient pas, on peut revenir en arrière.
//
// Attention : un navigateur range ses données locales PAR ADRESSE (verrou, fonds, mémoire de la
// connexion protégée, courrier reçu chez un proche). Sous le nouveau nom, on repart de zéro sur
// cet appareil : il faut se reconnecter, et refaire ces réglages.
import { requestHost } from '../util/proxy.js';

const liste = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export function redirectionNom(req, res, next) {
  const depuis = liste(process.env.COMET_REDIRIGER_DEPUIS);
  const vers = String(process.env.COMET_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!depuis.length || !vers) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const hote = requestHost(req);
  if (!depuis.includes(hote)) return next();
  let cible;
  try { cible = new URL(vers); } catch { return next(); }
  if (cible.host === hote) return next(); // jamais de boucle
  if (req.path.startsWith('/api/') || req.path === '/ws' || req.path.startsWith('/ws/')) return next();
  if (!String(req.get('accept') || '').includes('text/html')) return next();
  if (/\bElectron\//.test(String(req.get('user-agent') || ''))) return next();
  res.set('Cache-Control', 'no-store');
  return res.redirect(302, `${cible.origin}${req.originalUrl}`);
}
