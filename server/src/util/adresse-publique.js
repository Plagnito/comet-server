// L'adresse publique du serveur pour une requête : retours de connexion (Atlas, Google,
// Microsoft), liens envoyés, cookies.
//
//   COMET_BASE_URL         l'adresse principale (ex. https://crymios.plagnito.com) ;
//   COMET_AUTRES_ADRESSES  d'autres adresses sous lesquelles le MÊME serveur répond, séparées par
//                          des virgules (ex. https://comet.plagnito.com, l'ancien nom après le
//                          renommage de Comet en Crymios).
//
// Une requête arrivée par l'une de ces adresses obtient des retours vers elle : une connexion
// Atlas commencée sur l'ancien nom revient sur l'ancien nom (la page qui l'attend y est), une
// commencée sur le nouveau revient sur le nouveau. Tout AUTRE nom d'hôte est ignoré : un en-tête
// Host forgé ne peut pas détourner un retour de connexion vers un site tiers.
import { requestHost } from './proxy.js';

const sansBarre = (u) => String(u || '').trim().replace(/\/+$/, '');

function origine(u) {
  try { const x = new URL(sansBarre(u)); return x.protocol === 'https:' || x.protocol === 'http:' ? x.origin : null; } catch { return null; }
}

/** Les adresses sous lesquelles ce serveur répond (la principale d'abord), en origines. */
export function adressesPubliques() {
  const toutes = [process.env.COMET_BASE_URL, ...String(process.env.COMET_AUTRES_ADRESSES || '').split(',')].map(origine).filter(Boolean);
  return [...new Set(toutes)];
}

/** L'adresse publique à utiliser pour cette requête. */
export function baseUrl(req) {
  const principale = sansBarre(process.env.COMET_BASE_URL);
  if (!principale) return sansBarre(`${req.protocol}://${requestHost(req)}`); // dev, instances sans adresse fixée
  const hote = requestHost(req);
  return adressesPubliques().find((o) => new URL(o).host === hote) || principale;
}
