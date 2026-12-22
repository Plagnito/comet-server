// =============================================================================
//  Journal de transparence des clés (chantier C2) — la partie commune
// -----------------------------------------------------------------------------
//  Le serveur annonce les clés publiques de ses comptes. Sans journal, il pouvait en
//  donner une FAUSSE à un correspondant (la sienne, pour lire le message) sans que
//  personne ne le voie. Avec le journal :
//
//   • chaque clé annoncée est une feuille d'un arbre de Merkle (RFC 9162) qui ne fait que
//     grandir ; le serveur signe sa tête (taille + racine) ;
//   • qui reçoit une clé exige la PREUVE qu'elle figure dans le journal ;
//   • chacun surveille ses PROPRES entrées : une clé qu'il n'a pas publiée apparaît ;
//   • tout le monde (appareils, témoins) vérifie que la tête suivante PROLONGE la précédente :
//     réécrire le passé ou montrer deux journaux différents se voit.
//
//  Ce fichier est importé tel quel par le serveur, le navigateur et le script de témoin :
//  il n'utilise que WebCrypto (`crypto.subtle`), présent partout.
// =============================================================================

const enc = new TextEncoder();
export const VERSION_FEUILLE = 1;

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const deHex = (s) => {
  if (typeof s !== 'string' || !/^[0-9a-f]*$/.test(s) || s.length % 2) throw new Error('hexadécimal attendu');
  const u = new Uint8Array(s.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return u;
};

async function sha256(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const tout = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { tout.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', tout));
}

export const empreinteTexte = async (texte) => hex(await sha256(enc.encode(String(texte))));

/** L'adresse n'est jamais écrite en clair dans le journal : un témoin n'apprend pas qui a un compte. */
export const empreinteAdresse = (adresse) => empreinteTexte(`crymios-transparence-adresse\n${String(adresse || '').trim().toLowerCase()}`);

/** Empreinte d'une clé publique telle que le serveur la sert (texte base64), ou null. */
export const empreinteCle = async (cle) => (cle ? empreinteTexte(String(cle)) : null);

/**
 * Le contenu canonique d'une feuille : un tableau JSON, dont l'ordre ne dépend d'aucune
 * implémentation. `adresse` est déjà l'empreinte de l'adresse.
 */
export function contenuFeuille({ adresse, rsa, sign = null, pq = null, le }) {
  return JSON.stringify([VERSION_FEUILLE, adresse, rsa, sign || null, pq || null, le]);
}
export function lireFeuille(contenu) {
  const t = JSON.parse(contenu);
  if (!Array.isArray(t) || t[0] !== VERSION_FEUILLE || t.length !== 6) throw new Error('feuille inconnue');
  return { adresse: t[1], rsa: t[2], sign: t[3], pq: t[4], le: t[5] };
}

// ── RFC 9162 §2.1 : hachage de l'arbre ──────────────────────────────────────
export const hacheFeuille = async (contenu) => hex(await sha256(Uint8Array.of(0), enc.encode(contenu)));
const noeud = async (g, d) => sha256(Uint8Array.of(1), g, d);

const puissanceInferieure = (n) => { let k = 1; while (k * 2 < n) k *= 2; return k; }; // plus grande 2^x < n

async function mth(f, lo, hi) {
  if (hi - lo === 1) return f[lo];
  const k = puissanceInferieure(hi - lo);
  return noeud(await mth(f, lo, lo + k), await mth(f, lo + k, hi));
}

/** Racine d'un arbre dont on donne les empreintes de feuilles (hexadécimal). */
export async function racine(feuilles) {
  if (!feuilles.length) return hex(await sha256());
  return hex(await mth(feuilles.map(deHex), 0, feuilles.length));
}

/** Preuve d'inclusion de la feuille `index` dans l'arbre des `feuilles` (RFC 9162 §2.1.3.1). */
export async function preuveInclusion(index, feuilles) {
  if (!(index >= 0 && index < feuilles.length)) throw new Error('index hors de l’arbre');
  const f = feuilles.map(deHex);
  const chemin = [];
  const descendre = async (m, lo, hi) => {
    if (hi - lo === 1) return;
    const k = puissanceInferieure(hi - lo);
    if (m < k) { await descendre(m, lo, lo + k); chemin.push(await mth(f, lo + k, hi)); }
    else { await descendre(m - k, lo + k, hi); chemin.push(await mth(f, lo, lo + k)); }
  };
  await descendre(index, 0, f.length);
  return chemin.map(hex);
}

/** RFC 9162 §2.1.3.2. */
export async function verifierInclusion({ index, taille, feuille, chemin, racine: attendue }) {
  if (!(Number.isInteger(index) && Number.isInteger(taille) && index >= 0 && index < taille)) return false;
  let fn = index, sn = taille - 1;
  let r = deHex(feuille);
  for (const p of chemin) {
    if (sn === 0) return false;
    const c = deHex(p);
    if ((fn & 1) || fn === sn) {
      r = await noeud(c, r);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else {
      r = await noeud(r, c);
    }
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && hex(r) === attendue;
}

/** Preuve que l'arbre de taille `m` est un préfixe de celui des `feuilles` (RFC 9162 §2.1.4.1). */
export async function preuveCoherence(m, feuilles) {
  const n = feuilles.length;
  if (!(m >= 0 && m <= n)) throw new Error('taille hors de l’arbre');
  if (m === 0 || m === n) return [];
  const f = feuilles.map(deHex);
  const preuve = [];
  const sous = async (m2, lo, hi, complet) => {
    if (m2 === hi - lo) { if (!complet) preuve.push(await mth(f, lo, hi)); return; }
    const k = puissanceInferieure(hi - lo);
    if (m2 <= k) { await sous(m2, lo, lo + k, complet); preuve.push(await mth(f, lo + k, hi)); }
    else { await sous(m2 - k, lo + k, hi, false); preuve.push(await mth(f, lo, lo + k)); }
  };
  await sous(m, 0, n, true);
  return preuve.map(hex);
}

/** RFC 9162 §2.1.4.2. */
export async function verifierCoherence({ ancienneTaille: m, nouvelleTaille: n, ancienneRacine, nouvelleRacine, preuve }) {
  if (!(Number.isInteger(m) && Number.isInteger(n) && m >= 0 && m <= n)) return false;
  if (m === 0) return preuve.length === 0;            // l'arbre vide est le préfixe de tout arbre
  if (m === n) return preuve.length === 0 && ancienneRacine === nouvelleRacine;
  let chemin = preuve.map(deHex);
  if ((m & (m - 1)) === 0) chemin = [deHex(ancienneRacine), ...chemin];
  if (!chemin.length) return false;
  let fn = m - 1, sn = n - 1;
  while (fn & 1) { fn >>= 1; sn >>= 1; }
  let fr = chemin[0], sr = chemin[0];
  for (const c of chemin.slice(1)) {
    if (sn === 0) return false;
    if ((fn & 1) || fn === sn) {
      fr = await noeud(c, fr); sr = await noeud(c, sr);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else {
      sr = await noeud(sr, c);
    }
    fn >>= 1; sn >>= 1;
  }
  return sn === 0 && hex(fr) === ancienneRacine && hex(sr) === nouvelleRacine;
}

/** Le texte que le serveur signe pour sa tête : rien d'ambigu, une valeur par ligne. */
export const texteTete = ({ taille, racine: r, le }) => `crymios-transparence-tete-v1\n${taille}\n${r}\n${le}`;
