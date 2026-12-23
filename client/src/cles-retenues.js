// Ce que cet appareil retient des clés de fichiers (docs/stockage-et-fichiers.md, L12 et L13).
//
// À la racine, la clé d'un élément est enveloppée pour la clé PUBLIQUE du compte : un serveur sait
// en envelopper une à lui, puis lire ce qu'on mettrait ensuite dans le dossier. La clé d'un élément
// ne change jamais : l'appareil en retient l'empreinte et refuse toute autre. Dans un dossier, la clé
// est scellée sous celle du dossier, qu'un serveur n'a pas.
import { tr } from './i18n.js';

const te = new TextEncoder();
const CLE_PARTAGES = 'crymios.partages.cles'; // « domaine|élément » → { e: empreinte de la clé, s: signée }
const CLE_MIENNES = 'crymios.fichiers.cles'; //  élément → empreinte de la clé
const memoire = (nom) => ({
  lire() { try { return JSON.parse(localStorage.getItem(nom) || '{}') || {}; } catch { return {}; } },
  ecrire(v) { try { localStorage.setItem(nom, JSON.stringify(v)); } catch { /* stockage indisponible */ } },
});
export const memoirePartages = memoire(CLE_PARTAGES);
const miennes = memoire(CLE_MIENNES);

export async function empreinteCle(id, cle) {
  const tete = te.encode(`crymios-partage-cle-v1\n${id}\n`);
  const tout = new Uint8Array(tete.length + cle.length); tout.set(tete); tout.set(cle, tete.length);
  return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', tout))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const bloquer = (n, nom, bloque) => ({ ...n, cleBrute: null, nom, mime: '', apercu: null, illisible: true, bloque });

/** Retient la clé d'un élément qu'on vient de créer ou de ranger à la racine : l'appareil la connaît de lui-même. */
export async function retenirMienne(id, cle) {
  const e = await empreinteCle(id, cle);
  const v = miennes.lire();
  if (v[id] !== e) miennes.ecrire({ ...v, [id]: e });
}

/**
 * Mes éléments de la racine, déjà ouverts : celui dont la clé n'est plus celle retenue est bloqué,
 * avec la raison. Au premier contact, un nom qui ne s'ouvre pas sous la clé rendue ne prouve rien de
 * bon : l'élément reste illisible.
 */
export async function verifierMiennes(ouverts) {
  const empreintes = await Promise.all(ouverts.map((n) => (n.cleBrute ? empreinteCle(n.id, n.cleBrute) : null)));
  const connues = miennes.lire();
  const neuves = {};
  const rendus = ouverts.map((n, i) => {
    const e = empreintes[i];
    if (!e || connues[n.id] === e) return n;
    if (connues[n.id]) return bloquer(n, tr("Élément bloqué"), tr("La clé de cet élément n’est plus celle que cet appareil connaît : un serveur a pu la remplacer. Prévenez votre administrateur."));
    if (n.nomIllisible) return bloquer(n, tr("Élément illisible"), undefined);
    neuves[n.id] = e;
    return n;
  });
  if (Object.keys(neuves).length) miennes.ecrire({ ...connues, ...neuves });
  return rendus;
}
