// Lire l'agenda depuis l'écran, et en supprimer un événement. Sans React. Une panne se dit : une grille
// vide parce que le serveur n'a pas répondu ne doit pas passer pour une grille sans rien de prévu.
import { api } from './api.js';
import { ouvrirAgenda } from './agenda-distant.js';
import { tr, trServeur } from './i18n.js';

/** Ce que rend `GET /calendar` pour cette plage, prêt à afficher : { bruts, evenements } ou { panne }. Ne lève jamais. */
export async function lireAgenda({ de, a }, privateKey) {
  try {
    const r = await api.get(`/calendar?from=${de}&to=${a}T23:59`);
    if (!Array.isArray(r?.events)) return { panne: tr("La réponse du serveur est illisible.") }; // une page d'erreur rendue avec un code 200
    return { bruts: r.events, evenements: await ouvrirAgenda(r.events, privateKey) };
  } catch (e) {
    // Sans statut, la requête n'a pas abouti : le navigateur le dit dans sa langue à lui.
    return { panne: e?.status ? e.message : tr("Le serveur ne répond pas. Vérifiez votre connexion.") };
  }
}

/**
 * Ce que l'écran doit dire des jours affichés. `plage` : celle qu'il montre ; `lue` : la dernière reçue ;
 * `panne` : { plage, raison } du dernier échec. `inconnu` : les jours sans événement n'ont pas été lus.
 */
export function etatAgenda({ plage, lue, panne }) {
  const inconnu = lue !== plage;
  if (panne?.plage !== plage) return { inconnu, texte: '', attente: inconnu };
  return {
    inconnu, attente: false,
    texte: inconnu
      ? tr("Votre agenda n’a pas pu être chargé : un jour vide ici ne veut pas dire que rien n’est prévu. {raison}", { raison: panne.raison })
      : tr("Votre agenda n’a pas pu être mis à jour : ce qui s’affiche date du dernier chargement. {raison}", { raison: panne.raison }),
  };
}

/** Supprime un événement. Rend ce que le serveur en dit : venu d'un agenda extérieur, il reviendra. */
export async function supprimerEvenement(id) {
  const r = await api.del(`/calendar/${id}`);
  return r?.note ? trServeur(r.note) : '';
}
