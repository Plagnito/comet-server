// Langue de l'interface (français ou anglais).
//
// Le texte français EST la clé : `tr('Envoyer')` rend « Envoyer » en français et la
// traduction de `langues/en.json` en anglais. Une traduction absente retombe sur le
// français : l'interface reste utilisable, jamais une clé brute à l'écran.
//
// La langue est fixée une fois, au chargement, AVANT les modules qui s'en servent
// (libellés calculés à l'import compris). En changer recharge la page : pas besoin
// d'un contexte React ni de rendre chaque composant réactif à la langue.
//
// Variables : `tr('Compte : {compte}', { compte })`. Les noms entre accolades restent
// identiques dans la traduction.
import { cloneElement, createElement, Fragment } from 'react';
import en from './langues/en.json';

const CLE = 'crymios.langue';
export const LANGUES = [
  { id: 'fr', nom: 'Français' },
  { id: 'en', nom: 'English' },
];

function lireChoix() {
  try {
    const l = localStorage.getItem(CLE);
    if (l === 'fr' || l === 'en') return l;
  } catch { /* stockage indisponible (navigation privée stricte) */ }
  return null;
}

function detecter() {
  // Hors navigateur (tests du serveur qui exécutent des modules du client) : français. Node
  // expose un `navigator.language` qui suit la langue du système, ce qui changerait les
  // messages d'une machine à l'autre.
  if (typeof window === 'undefined') return 'fr';
  const choix = lireChoix();
  if (choix) return choix;
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const prefs = nav ? (nav.languages?.length ? nav.languages : [nav.language]) : [];
  for (const p of prefs) {
    const code = String(p || '').slice(0, 2).toLowerCase();
    if (code === 'fr' || code === 'en') return code;
  }
  return 'fr';
}

export const langue = detecter();
const dico = langue === 'en' ? en : null;

if (typeof document !== 'undefined') {
  document.documentElement.lang = langue;
  // Le <title> d'index.html reste en français pour les moteurs de recherche ; l'onglet suit la langue.
  if (langue === 'en' && typeof document.title === 'string') document.title = 'Crymios — encrypted productivity suite, by Plagnito';
}

//
// Balises : `tr('Clé <1>non branchée</1>.', null, [<b />])`. Le traducteur déplace `<1>…</1>`
// avec les mots qu'elle entoure ; l'élément est recréé autour du texte traduit.
export function tr(texte, vars, balises) {
  const s = (dico && dico[texte]) || texte;
  if (!vars && !balises) return s;
  const v = vars || {};
  const objets = Object.values(v).some((x) => x !== null && typeof x === 'object');
  if (!balises && !objets) return s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));
  // Sinon un fragment React : morceaux de texte et éléments dans l'ordre de la phrase traduite.
  const remplir = (t) => t.split(/\{(\w+)\}/).map((m, i) => (i % 2 ? (m in v ? v[m] : `{${m}}`) : m)).filter((m) => m !== '');
  const morceaux = [];
  const re = /<(\d+)>([\s\S]*?)<\/\1>/g;
  let fin = 0;
  for (let m; (m = re.exec(s));) {
    morceaux.push(...remplir(s.slice(fin, m.index)));
    const el = balises?.[Number(m[1]) - 1];
    morceaux.push(el ? cloneElement(el, null, ...remplir(m[2])) : m[2]);
    fin = re.lastIndex;
  }
  morceaux.push(...remplir(s.slice(fin)));
  return createElement(Fragment, null, ...morceaux);
}

// Messages du serveur (`{ error }`), toujours en français. Ceux qu'il assemble (« Le serveur
// exemple.fr ne répond pas pour l’instant. ») ont pour clé leur texte avec {1}, {2}… à la place
// des parties variables : on les reconnaît à leurs parties fixes. Le plus précis d'abord.
let modeles = null;
const echapper = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function listeModeles() {
  return Object.keys(dico).filter((k) => /\{\d+\}/.test(k)).map((cle) => {
    const morceaux = cle.split(/\{\d+\}/);
    return { cle, fixe: morceaux.join('').length, re: new RegExp(`^${morceaux.map(echapper).join('([\\s\\S]+?)')}$`) };
  }).sort((a, b) => b.fixe - a.fixe);
}
export function trServeur(texte) {
  if (!dico || typeof texte !== 'string' || dico[texte]) return texte && tr(texte); // absent : à l'appelant de dire quoi afficher
  modeles ||= listeModeles();
  for (const { cle, re } of modeles) {
    const m = re.exec(texte);
    // Une partie variable est parfois elle-même un message du serveur (la cause).
    if (m) return tr(cle, Object.fromEntries(m.slice(1).map((v, i) => [i + 1, dico[v] || v])));
  }
  return texte;
}

/** Locale des dates et des nombres (`toLocaleString(locale())`). */
// Unités de taille : « Go » en français, « GB » en anglais. Les formateurs de taille
// écrivent l'unité française et la passent ici.
const UNITES_EN = { o: 'B', ko: 'kB', Ko: 'KB', Mo: 'MB', Go: 'GB', To: 'TB' };
export function unite(u) {
  return langue === 'en' ? (UNITES_EN[u] || u) : u;
}

export function locale() {
  return langue === 'en' ? 'en-GB' : 'fr-FR';
}

/** La langue choisie explicitement (null = celle du navigateur). */
export function langueChoisie() {
  return lireChoix();
}

export function choisirLangue(l) {
  try {
    if (l === 'fr' || l === 'en') localStorage.setItem(CLE, l);
    else localStorage.removeItem(CLE);
  } catch { /* rien à garder */ }
  location.reload();
}
