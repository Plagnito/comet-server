import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { empreinte } from '../../box/maj-signee.js';

/**
 * Ce que contient le code de la box maison. UNE seule définition, lue par deux côtés :
 *   • le central, qui en fait l'archive qu'il remet à une box (services/paquet-box.js) ;
 *   • la construction automatique, qui en signe la liste (scripts/signer-box.mjs).
 * Si les deux lisaient deux listes, la première différence ferait refuser toutes les
 * mises à jour par les box — sans rien casser, mais sans plus rien installer.
 *
 * Contenu : ce que `server/box/index.js` exécute réellement (le serveur de courrier, sa base,
 * le canal Noise) — pas les tests, pas les données, pas les secrets, pas `node_modules`
 * (l'installateur fait `npm ci` sur la box, pour son processeur à elle). Plus la clé publique
 * de publication, que l'installateur pose sur la box pour vérifier ses mises à jour.
 */
export const INCLUS = [
  'server/package.json', 'server/package-lock.json', 'server/src', 'server/box',
  'client/src/noise.js', 'client/src/hpke.js', 'client/src/depot.js',
  'desktop/cle-mises-a-jour.pem',
];
// Jamais dans le paquet, même s'ils traînaient dans un dossier inclus.
export const EXCLU = /(^|\/)(node_modules|data|test|\.env[^/]*)(\/|$)/;
// Écrit par le central dans l'archive (sa version), jamais signé : la box l'écrit elle-même.
export const VERSION_BOX = 'server/box/VERSION';

/** Les fichiers de la box sous `racine` (le dépôt) : [{ chemin, octets, mode }]. */
export function fichiersDeLaBox(racine) {
  const out = [];
  const parcourir = (rel) => {
    const abs = join(racine, rel);
    let st;
    try { st = statSync(abs); } catch { return; } // ex. la clé publique absente d'une édition dérivée
    if (st.isDirectory()) {
      for (const n of readdirSync(abs).sort()) parcourir(`${rel}/${n}`);
    } else if (st.isFile() && !EXCLU.test(rel) && rel !== VERSION_BOX) {
      out.push({ chemin: rel.split(sep).join('/'), octets: readFileSync(abs), mode: 0o644 });
    }
  };
  for (const r of INCLUS) parcourir(r);
  return out;
}

/** La liste que la construction signe : [chemin, sha256], triée. */
export function listeSignable(racine) {
  return fichiersDeLaBox(racine)
    .map((f) => [f.chemin, empreinte(f.octets)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
