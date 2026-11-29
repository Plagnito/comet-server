// Les domaines « maison » des adresses, sans base de données (importable partout, y compris
// par la fédération et les modules purs).
//
// Depuis le renommage de Comet en Crymios (25/11/2026) : `crymios.mail` pour tout ce qui est
// créé désormais, et `comet.mail`, celui des comptes d'avant, qui garde de marcher. Les deux
// sont ÉQUIVALENTS : un même nom n'existe qu'une fois sur les deux (services/address-reservation.js).

/** Le domaine des comptes, alias et listes créés désormais. */
export const DOMAINE_NOUVEAUX = 'crymios.mail';
/** Les domaines maison, équivalents (le premier est celui des créations). */
export const DOMAINES_MAISON = [DOMAINE_NOUVEAUX, 'comet.mail'];

export const propre = (raw) => String(raw || '').trim().toLowerCase();

export function decouperAdresse(adresse) {
  const a = propre(adresse);
  const i = a.lastIndexOf('@');
  return i > 0 && i < a.length - 1 ? { local: a.slice(0, i), domaine: a.slice(i + 1) } : null;
}

/** Le domaine est-il maison ? */
export const estDomaineMaison = (domaine) => DOMAINES_MAISON.includes(propre(domaine));

/** L'adresse relève-t-elle d'un domaine maison ? */
export function estMaison(raw) {
  const p = decouperAdresse(raw);
  return !!p && estDomaineMaison(p.domaine);
}

/** Les écritures possibles d'une adresse : toutes ses variantes maison, ou elle-même. */
export function variantes(raw) {
  const p = decouperAdresse(raw);
  return p && estDomaineMaison(p.domaine) ? DOMAINES_MAISON.map((d) => `${p.local}@${d}`) : [propre(raw)];
}
