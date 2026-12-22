// Arrière-plans de l'application (Paramètres → Apparence).
//
// Par défaut, les fonds de Comet ALTERNENT : un autre à chaque démarrage de l'application.
// On peut aussi en fixer un, mettre sa propre image, ou n'en mettre aucun.
//
// L'image personnelle reste sur CET appareil (IndexedDB du navigateur) : elle ne part pas au
// serveur, qui n'a pas à savoir à quoi ressemble votre écran. Elle est réduite avant d'être
// gardée (2560 px au plus sur le grand côté), pour ne pas peser sur le démarrage.
import { useEffect } from 'react';
import bleue from './assets/fonds/voie-lactee-bleue.webp';
import bleueVignette from './assets/fonds/voie-lactee-bleue-vignette.webp';
import horizon from './assets/fonds/voie-lactee-horizon.webp';
import horizonVignette from './assets/fonds/voie-lactee-horizon-vignette.webp';
import diagonale from './assets/fonds/voie-lactee-diagonale.webp';
import diagonaleVignette from './assets/fonds/voie-lactee-diagonale-vignette.webp';
import { tr } from './i18n.js';

export const FONDS = [
  { id: 'voie-lactee-bleue', nom: tr("Voie lactée, nuit bleue"), url: bleue, vignette: bleueVignette },
  { id: 'voie-lactee-horizon', nom: tr("Voie lactée, à l’horizon"), url: horizon, vignette: horizonVignette },
  { id: 'voie-lactee-diagonale', nom: tr("Voie lactée, en diagonale"), url: diagonale, vignette: diagonaleVignette },
];

const CLE_CHOIX = 'comet.fond';        // 'alterner' (défaut) | id d'un fond | 'perso' | 'aucun'
const CLE_TOUR = 'comet.fond.tour';    // rang du prochain fond à montrer en alternance
const CLE_VOILE = 'comet.fond.voile';  // opacité des panneaux posés sur le fond
// Par défaut (styles.css) : 0,6 en sombre, 0,66 en clair (avec un verre dépoli éclairci).
export const voileParDefaut = () => (document.documentElement.getAttribute('data-theme') === 'dark' ? 0.6 : 0.66);
export const VOILE_MIN = 0.4;
export const VOILE_MAX = 0.97;
export const IMAGE_MAX_OCTETS = 25 * 1024 * 1024;
const COTE_MAX = 2560;

const lire = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const ecrire = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* navigation privée */ } };

export function choixFond() {
  const c = lire(CLE_CHOIX);
  return c === 'aucun' || c === 'perso' || FONDS.some((f) => f.id === c) ? c : 'alterner';
}
export const reglerChoix = (c) => ecrire(CLE_CHOIX, c);

/** L'opacité choisie au curseur, ou null : chaque thème garde alors la sienne. */
export function voileChoisi() {
  const brut = lire(CLE_VOILE);
  const v = Number(brut);
  return brut !== null && Number.isFinite(v) && v >= VOILE_MIN && v <= VOILE_MAX ? v : null;
}
export const voileFond = () => voileChoisi() ?? voileParDefaut();
export const reglerVoile = (v) => ecrire(CLE_VOILE, Math.min(VOILE_MAX, Math.max(VOILE_MIN, Number(v) || voileParDefaut())));

/**
 * Le fond de CE démarrage, en alternance. Tiré une seule fois par chargement de l'application :
 * ouvrir et fermer les Paramètres, ou se reconnecter sans recharger, ne le fait pas tourner.
 */
let fondDuDemarrage = null;
export function fondEnAlternance() {
  if (!fondDuDemarrage) {
    const tour = Math.max(0, Math.floor(Number(lire(CLE_TOUR)) || 0));
    fondDuDemarrage = FONDS[tour % FONDS.length];
    ecrire(CLE_TOUR, (tour + 1) % FONDS.length);
  }
  return fondDuDemarrage;
}

// ── Image personnelle : IndexedDB, sur cet appareil seulement ───────────────
const BASE = 'comet-apparence';
function ouvrirBase() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open(BASE, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('fonds');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
}
async function transaction(mode, fn) {
  const db = await ouvrirBase();
  try {
    return await new Promise((ok, ko) => {
      const t = db.transaction('fonds', mode);
      const req = fn(t.objectStore('fonds'));
      t.oncomplete = () => ok(req?.result ?? null);
      t.onerror = () => ko(t.error);
      t.onabort = () => ko(t.error);
    });
  } finally { db.close(); }
}
export const lireImagePerso = () => transaction('readonly', (s) => s.get('perso')).catch(() => null);
export const effacerImagePerso = () => transaction('readwrite', (s) => s.delete('perso'));

/** Réduit l'image choisie (2560 px au plus) et la garde sur l'appareil. Rend le Blob gardé. */
export async function enregistrerImagePerso(fichier) {
  if (!fichier || !/^image\//.test(fichier.type)) throw new Error(tr("Choisissez une image (JPEG, PNG, WebP…)."));
  if (fichier.size > IMAGE_MAX_OCTETS) throw new Error(tr("Image trop lourde (25 Mo au plus)."));
  let bitmap;
  try { bitmap = await createImageBitmap(fichier); } catch { throw new Error(tr("Cette image ne peut pas être lue.")); }
  const echelle = Math.min(1, COTE_MAX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * echelle);
  canvas.height = Math.round(bitmap.height * echelle);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.86));
  if (!blob) throw new Error(tr("Cette image ne peut pas être enregistrée."));
  await transaction('readwrite', (s) => s.put(blob, 'perso'));
  return blob;
}

// ── Application à l'écran ───────────────────────────────────────────────────
let urlPerso = null;
function poser(url) {
  const racine = document.documentElement;
  if (url) {
    racine.style.setProperty('--fond-image', `url("${url}")`);
    const v = voileChoisi();
    if (v === null) racine.style.removeProperty('--fond-voile'); else racine.style.setProperty('--fond-voile', String(v));
    racine.setAttribute('data-fond', '');
  } else {
    racine.removeAttribute('data-fond');
    racine.style.removeProperty('--fond-image');
    racine.style.removeProperty('--fond-voile');
  }
}

/** Montre le fond choisi. Une image personnelle absente retombe sur l'alternance. */
export async function appliquerFond() {
  const c = choixFond();
  if (c === 'aucun') return poser(null);
  if (c === 'perso') {
    const blob = await lireImagePerso();
    if (blob) {
      if (urlPerso) URL.revokeObjectURL(urlPerso);
      urlPerso = URL.createObjectURL(blob);
      return poser(urlPerso);
    }
  }
  const fixe = FONDS.find((f) => f.id === c);
  return poser((fixe || fondEnAlternance()).url);
}

/** À la sortie de l'application (déconnexion) : la page d'accueil garde son propre décor. */
export function retirerFond() {
  poser(null);
  if (urlPerso) { URL.revokeObjectURL(urlPerso); urlPerso = null; }
}

/**
 * Pose le fond tant que l'écran qui l'appelle est affiché (`visible`), ou le retire. Sert aux
 * écrans du démarrage (connexion, verrouillage) comme à l'application : c'est le MÊME fond du
 * démarrage partout, tiré une fois par chargement. La page de présentation du site, elle, le retire.
 */
export function useFond(visible = true) {
  useEffect(() => { if (visible) appliquerFond(); else retirerFond(); }, [visible]);
}

/** Le curseur de transparence agit tout de suite, sans relire l'image. */
export function appliquerVoile() {
  const v = voileChoisi();
  if (document.documentElement.hasAttribute('data-fond') && v !== null) document.documentElement.style.setProperty('--fond-voile', String(v));
}
