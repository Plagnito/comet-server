// Les adresses Crymios partagent le même espace de noms : utilisateurs, alias
// (réservés même lorsqu'ils sont désactivés) et listes de diffusion.
// Aucun créateur de compte, boîte ou alias ne peut masquer l'adresse d'un tiers.
//
// Deux domaines « maison » depuis le renommage de Comet en Crymios (25/11/2026) :
// `crymios.mail` pour tout ce qui est créé désormais, et `comet.mail`, celui des comptes
// d'avant, qui garde de marcher. Ils sont ÉQUIVALENTS : un nom n'existe qu'une fois sur les
// deux, si bien que « lea », « lea@crymios.mail » et « lea@comet.mail » désignent le même
// compte, quel que soit le domaine sous lequel il est enregistré. Le courrier adressé à
// l'ancienne adresse arrive donc toujours, et personne ne peut prendre « lea@crymios.mail »
// à côté de « lea@comet.mail ».
import { db } from '../db.js';

import { DOMAINE_NOUVEAUX, DOMAINES_MAISON, propre, decouperAdresse as decouper, estMaison, variantes } from '../util/domaines.js';
import { domaineLocal } from '../federation/config.js';

export { DOMAINE_NOUVEAUX, DOMAINES_MAISON, estMaison, variantes };

const PAR_TABLE = [
  ['SELECT email AS a FROM users WHERE email = ?'],
  ['SELECT alias_email AS a FROM aliases WHERE alias_email = ?'],
  ['SELECT group_email AS a FROM groups WHERE group_email = ?'],
];

/**
 * L'adresse telle qu'ENREGISTRÉE pour ce qu'on a saisi : un nom nu reçoit le domaine maison ;
 * une adresse maison est cherchée sous ses deux écritures (comptes, alias, listes) et rendue
 * sous celle qui existe. Sans correspondance, un nom nu ou maison devient une adresse
 * @crymios.mail, et toute autre adresse est rendue telle quelle (en minuscules).
 */
export function adresseEnregistree(raw) {
  let a = propre(raw);
  if (!a) return '';
  if (!a.includes('@')) a = `${a}@${DOMAINE_NOUVEAUX}`;
  if (!estMaison(a)) {
    // L'adresse de CE serveur dans la fédération (COMET_DOMAINE) : « camille@entreprise.fr »
    // désigne le compte « camille » d'ici — c'est l'adresse que ses utilisateurs connaissent,
    // et celle qu'un compte déménagé reçoit. Un compte enregistré tel quel reste prioritaire.
    const p = decouper(a);
    if (!p || p.domaine !== domaineLocal()) return a;
    for (const [sql] of PAR_TABLE) { const r = db.prepare(sql).get(a); if (r) return r.a; }
    for (const v of variantes(`${p.local}@${DOMAINE_NOUVEAUX}`)) {
      for (const [sql] of PAR_TABLE) { const r = db.prepare(sql).get(v); if (r) return r.a; }
    }
    return a;
  }
  for (const v of variantes(a)) {
    for (const [sql] of PAR_TABLE) { const r = db.prepare(sql).get(v); if (r) return r.a; }
  }
  return `${decouper(a).local}@${DOMAINE_NOUVEAUX}`;
}

/** L'adresse d'une CRÉATION (compte, alias, liste) : une adresse maison s'écrit en @crymios.mail. */
export function adresseNouvelle(raw) {
  let a = propre(raw);
  if (a && !a.includes('@')) a = `${a}@${DOMAINE_NOUVEAUX}`;
  return estMaison(a) ? `${decouper(a).local}@${DOMAINE_NOUVEAUX}` : a;
}

/** L'adresse (ou l'une de ses variantes maison) est-elle déjà prise ? */
export function adresseReservee(raw, saufUserId = null) {
  const adresse = propre(raw);
  if (!adresse) return true;
  return variantes(adresse).some((v) => !!(db.prepare('SELECT 1 FROM users WHERE email = ? AND (? IS NULL OR id <> ?)').get(v, saufUserId, saufUserId)
    || db.prepare('SELECT 1 FROM aliases WHERE alias_email = ?').get(v)
    || db.prepare('SELECT 1 FROM groups WHERE group_email = ?').get(v)));
}
