// Les domaines « maison » des adresses (le pendant de server/src/util/domaines.js).
//
// Depuis le renommage de Comet en Crymios (25/11/2026) : `crymios.mail` pour tout ce qui est
// créé désormais, et `comet.mail`, celui des comptes d'avant, qui garde de marcher. Les deux sont
// ÉQUIVALENTS : un même nom n'existe qu'une fois sur les deux, et le serveur retrouve le compte
// sous l'une ou l'autre écriture. Une adresse maison n'est JAMAIS externe : le courrier vers elle
// part chiffré de bout en bout, quel que soit le domaine écrit.
export const DOMAINE_NOUVEAUX = 'crymios.mail';
export const DOMAINES_MAISON = [DOMAINE_NOUVEAUX, 'comet.mail'];

const domaine = (adresse) => {
  const a = String(adresse || '').trim().toLowerCase();
  const i = a.lastIndexOf('@');
  return i > 0 ? a.slice(i + 1) : '';
};

/** L'adresse relève-t-elle d'un domaine maison ? */
export const estMaison = (adresse) => DOMAINES_MAISON.includes(domaine(adresse));

/** Les écritures possibles d'une adresse : ses variantes maison, ou elle-même. */
export function variantes(adresse) {
  const a = String(adresse || '').trim().toLowerCase();
  if (!estMaison(a)) return [a];
  const local = a.slice(0, a.lastIndexOf('@'));
  return DOMAINES_MAISON.map((d) => `${local}@${d}`);
}
