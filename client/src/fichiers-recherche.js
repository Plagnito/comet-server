// Recherche dans l'espace Fichiers (carnet n° 66), faite SUR L'APPAREIL.
//
// Les noms sont chiffrés : le serveur ne peut pas chercher dedans, et il ne le doit pas (loi
// E2EE-COMPUTE : un calcul sur des données chiffrées se fait là où vit la clé). La page
// parcourt donc l'arborescence comme on l'ouvrirait dossier par dossier, déchiffre chaque nom
// avec la clé de son dossier, et compare ici. Le serveur voit seulement qu'on liste ses
// dossiers, ce qu'il voit déjà quand on les ouvre ; la requête ne lui est jamais envoyée.
//
// L'index (noms déchiffrés et chemin) vit en mémoire le temps de la page : rien n'est écrit.

/** Minuscules, sans accents ni espaces superflus : « Été » trouve « ete ». */
export function normaliser(texte) {
  return String(texte || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Tous les mots de la requête figurent dans le nom, dans n'importe quel ordre. */
export function correspond(nom, requete) {
  const mots = normaliser(requete).split(' ').filter(Boolean);
  if (!mots.length) return false;
  const n = normaliser(nom);
  return mots.every((m) => n.includes(m));
}

export const MAX_ELEMENTS = 20_000;
const SIMULTANES = 4;

/**
 * Parcourt l'arborescence à partir des éléments de départ (déjà déchiffrés) et rend chaque
 * élément avec le chemin des dossiers qui y mènent.
 *   racine : [{ id, type, nom, cleBrute, droit?, distant?, illisible? }]
 *   lister(dossier) : Promise des enfants DÉCHIFFRÉS d'un dossier (même forme)
 * Les dossiers d'un autre serveur (distant) et les illisibles ne sont pas ouverts.
 * Rend { elements: [{ noeud, chemin: [dossier…] }], complet, erreurs }.
 */
export async function indexer(racine, lister, { max = MAX_ELEMENTS, annule = () => false } = {}) {
  const elements = [];
  let erreurs = 0;
  const file = [];
  const ajouter = (noeuds, chemin) => {
    for (const noeud of noeuds) {
      if (elements.length >= max) return;
      elements.push({ noeud, chemin });
      if (noeud.type === 'dossier' && !noeud.illisible && !noeud.distant) file.push({ dossier: noeud, chemin: [...chemin, noeud] });
    }
  };
  ajouter(racine, []);
  const vus = new Set();
  async function travailleur() {
    while (file.length && elements.length < max && !annule()) {
      const { dossier, chemin } = file.shift();
      if (vus.has(dossier.id)) continue; // un dossier partagé deux fois, ou un cycle
      vus.add(dossier.id);
      try { ajouter(await lister(dossier), chemin); } catch { erreurs += 1; }
    }
  }
  // Plusieurs dossiers à la fois, sans noyer le serveur. Un travailleur qui trouve la file
  // vide s'arrête ; les autres continuent tant qu'il reste à ouvrir.
  while (file.length && elements.length < max && !annule()) {
    await Promise.all(Array.from({ length: Math.min(SIMULTANES, file.length) }, travailleur));
  }
  return { elements, complet: !file.length && elements.length < max, erreurs };
}

/** Les éléments dont le nom correspond, dossiers d'abord puis par nom. */
export function chercher(index, requete) {
  return index.elements
    .filter(({ noeud }) => !noeud.illisible && correspond(noeud.nom, requete))
    .sort((a, b) => (a.noeud.type === b.noeud.type ? a.noeud.nom.localeCompare(b.noeud.nom, 'fr', { numeric: true }) : a.noeud.type === 'dossier' ? -1 : 1));
}
