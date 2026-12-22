import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { localCommit } from './updater.js';
import { fichiersDeLaBox, VERSION_BOX } from './contenu-box.js';

/**
 * Le paquet d'installation de la box maison, servi par le central lui-même.
 *
 * Pourquoi ici et pas sur une page publique : la box doit parler EXACTEMENT le protocole de
 * son central (canal Noise, journal, aiguillage). Le central a ce code sous la main — c'est le
 * sien. Et il ne le remet qu'à une box appairée (jeton cbx_) : le code du dépôt ne devient pas
 * public pour autant.
 *
 * Ce qu'il contient est défini dans services/contenu-box.js, que la construction automatique
 * lit aussi pour signer la liste : une box ne s'en remet pas à cette archive sans la signature
 * (server/box/maj-signee.js).
 */
const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const fichiers = () => fichiersDeLaBox(RACINE);

// ── Tar (ustar, POSIX.1-1988) : l'en-tête de 512 octets, puis le contenu, complété à 512.
function champOctal(n, taille) {
  return `${n.toString(8).padStart(taille - 1, '0')}\0`;
}

function entete(chemin, taille, mode, mtime) {
  const h = Buffer.alloc(512);
  let nom = chemin; let prefixe = '';
  if (Buffer.byteLength(nom) > 100) {
    const i = chemin.lastIndexOf('/', 155);
    prefixe = chemin.slice(0, i); nom = chemin.slice(i + 1);
    if (Buffer.byteLength(nom) > 100 || Buffer.byteLength(prefixe) > 155) throw new Error(`chemin trop long pour tar : ${chemin}`);
  }
  h.write(nom, 0, 100, 'utf8');
  h.write(champOctal(mode, 8), 100, 8, 'ascii');
  h.write(champOctal(0, 8), 108, 8, 'ascii'); // uid
  h.write(champOctal(0, 8), 116, 8, 'ascii'); // gid
  h.write(champOctal(taille, 12), 124, 12, 'ascii');
  h.write(champOctal(mtime, 12), 136, 12, 'ascii');
  h.fill(' ', 148, 156); // somme de contrôle : des espaces pendant le calcul
  h.write('0', 156, 1, 'ascii'); // fichier ordinaire
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefixe, 345, 155, 'utf8');
  let somme = 0;
  for (const o of h) somme += o;
  h.write(`${somme.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function tarGz(entrees) {
  const mtime = Math.floor(Date.now() / 1000);
  const morceaux = [];
  for (const e of entrees) {
    morceaux.push(entete(e.chemin, e.octets.length, e.mode, mtime), e.octets);
    const reste = e.octets.length % 512;
    if (reste) morceaux.push(Buffer.alloc(512 - reste));
  }
  morceaux.push(Buffer.alloc(1024)); // fin d'archive : deux blocs nuls
  return gzipSync(Buffer.concat(morceaux), { level: 9 });
}

let cache = null; // { version, octets }

/** La version du code que ce central remet à ses box (son commit). */
export const versionDuPaquet = () => localCommit() || 'dev';

/** Le paquet de la box à la version du central, fabriqué une fois par version. */
export function paquetBox() {
  const version = versionDuPaquet();
  if (cache && cache.version === version && version !== 'dev') return cache;
  const entrees = fichiers();
  // La box affichera cette version sur sa page locale et pourra la comparer au central.
  entrees.push({ chemin: VERSION_BOX, octets: Buffer.from(`${version}\n`), mode: 0o644 });
  cache = { version, octets: tarGz(entrees), fichiers: entrees.length };
  return cache;
}

/** Pour les tests : la liste des chemins que contiendrait le paquet. */
export const cheminsDuPaquet = () => fichiers().map((f) => f.chemin).concat(VERSION_BOX);
