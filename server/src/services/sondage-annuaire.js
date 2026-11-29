// Budget de « sondage » de l'annuaire, par compte.
//
// /users/keys et /users/recipients répondent pour n'importe quelle adresse : c'est
// nécessaire pour chiffrer vers quelqu'un qu'on ne connaît pas encore. Mais sans
// limite, un compte peut essayer des milliers d'adresses locales à la minute et
// retrouver ce qui existe — en particulier les adresses de listes de diffusion, que
// /recipients DÉVELOPPE en adresses de membres. L'annuaire limité à l'organisation
// ne protège rien si la résolution, elle, se laisse balayer.
//
// On ne compte que les adresses LOCALES INCONNUES : une personne qui écrit à des
// comptes existants ou à des adresses externes n'est jamais freinée. Énumérer, en
// revanche, c'est accumuler des réponses « inconnu ».
import { estMaison } from '../util/domaines.js';

export const BUDGET_INCONNUES = 200;
export const FENETRE_MS = 60 * 60 * 1000;

const compteurs = new Map(); // userId -> { debut, n }

const estLocale = (adresse) => estMaison(adresse); // @crymios.mail ou @comet.mail

export function inconnuesLocales(adresses) {
  return adresses.filter(estLocale).length;
}

// Vrai si la requête peut être servie ; consomme alors le budget. Faux si elle le
// dépasserait : la réponse ne doit pas partir, puisqu'elle dirait ce qui existe.
export function consommer(userId, n, maintenant = Date.now()) {
  if (!n) return true;
  let c = compteurs.get(userId);
  if (!c || maintenant - c.debut >= FENETRE_MS) {
    c = { debut: maintenant, n: 0 };
    compteurs.set(userId, c);
    if (compteurs.size > 10_000) {
      for (const [id, v] of compteurs) if (maintenant - v.debut >= FENETRE_MS) compteurs.delete(id);
    }
  }
  if (c.n + n > BUDGET_INCONNUES) return false;
  c.n += n;
  return true;
}

export function reinitialiserSondage() { compteurs.clear(); }

export const REPONSE_BUDGET = {
  error: 'Trop d’adresses inconnues recherchées : réessayez dans une heure.',
  code: 'annuaire_sondage',
};
