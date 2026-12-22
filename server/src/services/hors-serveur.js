import { db } from '../db.js';
import { octetsDesElements, lisible } from './quota.js';
import { suivreLivraison } from './remisedirecte.js';

/**
 * L7 — LE COURRIER HORS DU SERVEUR, OBLIGATOIRE POUR LES NOUVEAUX COMPTES
 * (docs/stockage-et-fichiers.md, décidé le 05/12/2026).
 *
 * Le serveur central n'a pas une place illimitée. Sur un serveur qui l'active
 * (`COMET_COURRIER_HORS_SERVEUR=1`, comet.plagnito.com), un compte créé à partir de là garde
 * son courrier sur un appareil (app de bureau, Android) ou une box : le serveur n'est plus
 * qu'un lieu de passage, grâce à la remise directe (services/remisedirecte.js), qu'il ne
 * peut pas couper.
 *
 * Ce qui est imposé, et seulement ça :
 *   - 14 jours pour installer une app ; pendant ce délai le navigateur marche normalement
 *     (l'interface montre un rappel, puis un écran qui renvoie vers l'app) ;
 *   - le TRANSIT est borné : le courrier reçu qu'aucun appareil n'a encore relevé pèse au
 *     plus 100 Mo et attend au plus 30 jours. Au-delà, les NOUVEAUX messages sont refusés et
 *     l'expéditeur en reçoit le motif. Rien n'est jamais effacé sans prévenir.
 *
 * Les comptes d'avant (`hors_serveur_depuis` NULL) ne sont pas touchés. Si l'exploitant coupe
 * le réglage, plus rien n'est imposé à personne : la marque reste, sans effet.
 *
 * Le blocage du navigateur après le délai est un écran, pas un verrou du serveur : le serveur
 * ne distingue pas le navigateur de l'app de bureau, qui charge la même interface. Ce qui
 * protège le disque, ce sont les bornes du transit, appliquées ici à chaque arrivée.
 */

export const JOURS_POUR_INSTALLER = 14;
export const JOURS_DE_TRANSIT = 30;

export const horsServeurActif = () => process.env.COMET_COURRIER_HORS_SERVEUR === '1';

/** 100 Mo, réglable par `COMET_TRANSIT_OCTETS` ; une valeur illisible retombe sur le défaut. */
export function limiteTransit() {
  const n = Number(process.env.COMET_TRANSIT_OCTETS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100 * 1024 * 1024;
}

// Ce qui est « en transit » : le courrier REÇU encore sur le serveur. Pas les envois, les
// brouillons ni les programmés (ils sont à l'expéditeur), ni la corbeille, ni l'éphémère
// (il disparaît de lui-même, et l'appareil ne le garde pas exprès).
const EN_TRANSIT = `mi.folder NOT IN ('sent', 'drafts', 'scheduled', 'trash')
  AND m.expires_at IS NULL AND COALESCE(m.burn_after_read, 0) = 0`;

/** Marque un compte qui vient d'être créé, si le serveur impose L7. */
export function marquerCompteNeuf(userId) {
  if (!horsServeurActif() || !userId) return false;
  return db.prepare("UPDATE users SET hors_serveur_depuis = datetime('now') WHERE id = ? AND hors_serveur_depuis IS NULL")
    .run(userId).changes > 0;
}

/** Vrai si L7 s'applique à ce compte (serveur qui l'impose ET compte marqué). */
export function horsServeurImpose(userId) {
  if (!horsServeurActif()) return false;
  return !!db.prepare('SELECT hors_serveur_depuis FROM users WHERE id = ?').get(userId)?.hors_serveur_depuis;
}

function transit(userId) {
  const octets = octetsDesElements(userId, EN_TRANSIT);
  const ancien = db.prepare(
    `SELECT MIN(mi.created_at) AS d FROM mail_items mi JOIN messages m ON m.id = mi.message_id
      WHERE mi.user_id = ? AND ${EN_TRANSIT}`,
  ).get(userId)?.d || null;
  const perime = !!ancien && !!db.prepare(`SELECT 1 AS x WHERE ? < datetime('now', '-${JOURS_DE_TRANSIT} days')`).get(ancien);
  return { octets, limite: limiteTransit(), plusAncien: ancien, perime };
}

/**
 * Le motif pour lequel un message de `octets` ne peut pas être remis à ce compte, ou null.
 * Seul point où les deux bornes sont appliquées : envoi d'ici, autres serveurs, courrier du
 * dehors (par services/quota.js).
 */
export function refusTransit(userId, octets = 0) {
  if (!horsServeurImpose(userId)) return null;
  const t = transit(userId);
  if (t.perime) {
    return {
      code: 'boite_non_relevee',
      message: `Cette boîte n'a pas été relevée depuis plus de ${JOURS_DE_TRANSIT} jours : le message ne peut pas lui être remis.`,
    };
  }
  if (t.octets + Math.max(0, Number(octets) || 0) > t.limite) {
    return {
      code: 'transit_plein',
      message: `Le courrier en attente de cette boîte atteint ${lisible(t.limite)} : le message ne peut pas lui être remis tant qu'elle n'a pas été relevée.`,
    };
  }
  return null;
}

/** Ce que l'interface montre au propriétaire du compte ; null si L7 ne s'applique pas. */
export function etatHorsServeur(userId) {
  if (!horsServeurImpose(userId)) return null;
  const u = db.prepare(
    `SELECT hors_serveur_depuis AS depuis,
            datetime(hors_serveur_depuis, '+${JOURS_POUR_INSTALLER} days') AS fin,
            CAST(julianday(hors_serveur_depuis, '+${JOURS_POUR_INSTALLER} days') - julianday('now') AS REAL) AS reste
       FROM users WHERE id = ?`,
  ).get(userId);
  const t = transit(userId);
  return {
    depuis: u.depuis,
    finDelai: u.fin,
    joursRestants: Math.max(0, Math.ceil(u.reste)),
    delaiEcoule: u.reste <= 0,
    transit: { octets: t.octets, limite: t.limite, plusAncien: t.plusAncien, joursMax: JOURS_DE_TRANSIT, refuse: t.perime || t.octets >= t.limite },
  };
}

/**
 * À l'activation de la remise directe par un compte L7 : le courrier reçu AVANT (pendant le
 * délai, dans le navigateur) est suivi lui aussi, sinon il resterait sur le serveur pour
 * toujours. Rien n'est effacé ici : chaque message ne part qu'une fois copié par un appareil.
 */
export function suivreLeCourrierDejaLa(userId) {
  if (!horsServeurImpose(userId)) return 0;
  const ids = db.prepare(
    `SELECT mi.id FROM mail_items mi JOIN messages m ON m.id = mi.message_id
      WHERE mi.user_id = ? AND ${EN_TRANSIT}
        AND NOT EXISTS (SELECT 1 FROM remises r WHERE r.item_id = mi.id)`,
  ).all(userId);
  let n = 0;
  for (const { id } of ids) if (suivreLivraison(userId, id)) n += 1;
  return n;
}
