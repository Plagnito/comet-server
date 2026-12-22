// Mises à jour signées de la box maison : ce qui est signé, et comment la box le vérifie.
//
// Le central sert le code de la box (GET /api/box/paquet), mais la box ne lui fait pas
// confiance pour autant : elle n'installe une version que si la construction automatique du
// dépôt l'a signée avec la clé de publication (la même que celle de l'application de bureau,
// voir docs/mises-a-jour-signees.md). La clé publique est posée sur la box à l'installation ;
// un central compromis ne peut donc ni modifier un fichier, ni en ajouter un, ni ramener la
// box vers une version plus ancienne.
//
// Ce qui est signé : un « manifeste », la liste des fichiers de la box avec l'empreinte SHA-256
// de chacun, la version (le commit) et un numéro de série croissant (l'heure du commit). On
// signe la liste et non l'archive : le central fabrique son archive lui-même, à la volée, et
// deux archives du même code ne sont jamais identiques à l'octet (dates).
//
// Ce module n'utilise que Node : il tourne sur la box, avant que quoi que ce soit d'autre
// ait été vérifié.
import { createHash, createPublicKey, createPrivateKey, sign, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export const ENTETE = 'comet-box-maj-v1';
export const FORMAT = 1;

// Ce que le paquet peut contenir : les mêmes racines que services/contenu-box.js.
const RACINES = ['server/', 'client/src/', 'desktop/'];
const VERSION_SURE = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const empreinte = (octets) => createHash('sha256').update(octets).digest('hex');

/**
 * Un chemin que la box peut écrire sans sortir de son dossier : relatif, en « / », sans
 * segment vide, « . » ou « .. », sans antislash ni caractère de contrôle, sous une racine
 * attendue. Tout le reste est refusé, même signé.
 */
export function cheminSur(chemin) {
  if (typeof chemin !== 'string' || !chemin || chemin.length > 255) return false;
  if (/[\\\0-\x1f\x7f]/.test(chemin) || chemin.startsWith('/')) return false;
  if (chemin.split('/').some((s) => s === '' || s === '.' || s === '..')) return false;
  return RACINES.some((r) => chemin.startsWith(r));
}

/** Le texte exact que la signature couvre. Une ligne par fichier, dans l'ordre du manifeste. */
export function texteSigne({ version, serie, fichiers }) {
  const lignes = [ENTETE, `version ${version}`, `serie ${serie}`];
  for (const [chemin, sha] of fichiers) lignes.push(`${sha}  ${chemin}`);
  return Buffer.from(`${lignes.join('\n')}\n`, 'utf8');
}

const ordre = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** Pour la construction : signe la liste [chemin, sha256] (triée ici). */
export function signerManifeste({ version, serie, fichiers }, clePriveePem) {
  const tries = [...fichiers].sort(ordre);
  const m = { format: FORMAT, version, serie, fichiers: tries };
  const forme = verifierForme(m);
  if (!forme.ok) throw new Error(`manifeste invalide : ${forme.raison}`);
  const signature = sign(null, texteSigne(m), createPrivateKey(clePriveePem)).toString('base64');
  return { ...m, signature };
}

function verifierForme(m) {
  if (!m || typeof m !== 'object') return { ok: false, raison: 'manifeste absent' };
  if (m.format !== FORMAT) return { ok: false, raison: `format inconnu (${m.format})` };
  if (typeof m.version !== 'string' || !VERSION_SURE.test(m.version)) return { ok: false, raison: 'version invalide' };
  if (!Number.isSafeInteger(m.serie) || m.serie <= 0) return { ok: false, raison: 'numéro de série invalide' };
  if (!Array.isArray(m.fichiers) || !m.fichiers.length) return { ok: false, raison: 'liste de fichiers vide' };
  let precedent = null;
  for (const f of m.fichiers) {
    if (!Array.isArray(f) || f.length !== 2) return { ok: false, raison: 'entrée de fichier mal formée' };
    const [chemin, sha] = f;
    if (!cheminSur(chemin)) return { ok: false, raison: `chemin refusé : ${String(chemin).slice(0, 80)}` };
    if (typeof sha !== 'string' || !SHA256.test(sha)) return { ok: false, raison: `empreinte invalide pour ${chemin}` };
    // Strictement croissant : pas de doublon, et un seul texte possible pour une liste donnée.
    if (precedent !== null && !(precedent < chemin)) return { ok: false, raison: 'liste non triée ou doublon' };
    precedent = chemin;
  }
  return { ok: true };
}

/**
 * Le manifeste est-il authentique ? Forme, puis signature Ed25519 contre la clé publique
 * posée sur la box. Ne dit rien de la série : c'est à l'appelant de refuser un retour arrière.
 */
export function verifierManifeste(m, clePubliquePem) {
  const forme = verifierForme(m);
  if (!forme.ok) return forme;
  if (typeof m.signature !== 'string' || !m.signature) return { ok: false, raison: 'signature absente' };
  let valide = false;
  try {
    valide = verify(null, texteSigne(m), createPublicKey(clePubliquePem), Buffer.from(m.signature, 'base64'));
  } catch { valide = false; }
  return valide ? { ok: true } : { ok: false, raison: 'signature invalide pour la clé de la box' };
}

/**
 * Lit l'archive du central (tar.gz, format ustar) : chemin → contenu. Seuls les fichiers
 * ordinaires sont rendus ; liens, dossiers et entrées exotiques sont ignorés (la box n'écrit
 * de toute façon que ce que le manifeste nomme). Une archive tronquée ou corrompue lève.
 */
export function lireTarGz(gz, { max = 512 * 1024 * 1024 } = {}) {
  const octets = gunzipSync(gz, { maxOutputLength: max });
  const out = new Map();
  let i = 0;
  while (i + 512 <= octets.length) {
    const h = octets.subarray(i, i + 512);
    if (h.every((b) => b === 0)) break;
    const champ = (a, n) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    let somme = 0;
    for (let k = 0; k < 512; k++) somme += k >= 148 && k < 156 ? 32 : h[k];
    if (Number.parseInt(champ(148, 8).trim(), 8) !== somme) throw new Error('archive corrompue (somme de contrôle)');
    const taille = Number.parseInt(champ(124, 12).trim(), 8);
    if (!Number.isSafeInteger(taille) || taille < 0) throw new Error('archive corrompue (taille)');
    const debut = i + 512;
    if (debut + taille > octets.length) throw new Error('archive tronquée');
    const type = String.fromCharCode(h[156]);
    if (type === '0' || h[156] === 0) {
      const nom = champ(0, 100); const prefixe = champ(345, 155);
      const chemin = prefixe ? `${prefixe}/${nom}` : nom;
      if (out.has(chemin)) throw new Error(`archive ambiguë : ${chemin} y figure deux fois`);
      out.set(chemin, octets.subarray(debut, debut + taille));
    }
    i = debut + Math.ceil(taille / 512) * 512;
  }
  return out;
}

/**
 * Le contenu de l'archive correspond-il au manifeste ? Chaque fichier nommé doit y être, à
 * l'octet près. Ce que l'archive contient en plus (un fichier non suivi par git sur le
 * central, le VERSION qu'il ajoute) n'est pas une erreur : ce n'est simplement jamais écrit.
 */
export function verifierContenu(entrees, m) {
  const fichiers = [];
  for (const [chemin, sha] of m.fichiers) {
    const octets = entrees.get(chemin);
    if (!octets) return { ok: false, raison: `fichier manquant dans le paquet : ${chemin}` };
    if (empreinte(octets) !== sha) return { ok: false, raison: `fichier modifié dans le paquet : ${chemin}` };
    fichiers.push([chemin, octets]);
  }
  return { ok: true, fichiers };
}
