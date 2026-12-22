// Aperçus des fichiers chiffrés (carnet #61). Tout se passe sur l'appareil, là où vit la clé
// (loi E2EE-COMPUTE) : le serveur ne reçoit ni l'image ni sa miniature en clair.
//
// Deux mécanismes :
//  • une MINIATURE, fabriquée à l'envoi d'une image et rangée dans les métadonnées chiffrées
//    du fichier, à côté de son nom. La grille l'affiche sans rien télécharger d'autre. Elle doit
//    tenir dans la limite que le serveur impose aux métadonnées (8 192 caractères une fois
//    chiffrées) : on essaie des tailles et des qualités décroissantes, et on renonce plutôt que
//    de faire refuser l'envoi.
//  • l'APERÇU complet, à la demande : le fichier est déchiffré en mémoire et montré dans la page
//    (image, vidéo, son, PDF, texte), sans passer par le disque ni par une autre application.

/** Limite du serveur pour `meta` (routes/fichiers.js, metaValide) — avec une marge. */
export const LIMITE_META = 8000;

const EXT = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif', 'ico'],
  video: ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'ogv'],
  audio: ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'weba'],
  pdf: ['pdf'],
  texte: ['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'log', 'ini', 'yml', 'yaml', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'css', 'html', 'htm', 'py', 'sh', 'ps1', 'bat', 'c', 'h', 'cpp', 'cs', 'java', 'kt', 'go', 'rs', 'sql', 'toml', 'srt', 'vtt'],
  archive: ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz'],
  document: ['doc', 'docx', 'odt', 'rtf', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp', 'epub'],
};

const extension = (nom) => {
  const m = /\.([a-z0-9]{1,6})$/i.exec(String(nom || ''));
  return m ? m[1].toLowerCase() : '';
};

/**
 * La famille d'un fichier, d'après son type MIME puis son extension (un fichier envoyé depuis
 * Android ou une vieille version n'a pas toujours de type MIME).
 * Rend 'dossier' | 'image' | 'video' | 'audio' | 'pdf' | 'texte' | 'archive' | 'document' | 'autre'.
 */
export function familleDe(n) {
  if (n?.type === 'dossier') return 'dossier';
  const mime = String(n?.mime || '').toLowerCase();
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') return 'texte';
  const ext = extension(n?.nom);
  for (const [famille, liste] of Object.entries(EXT)) if (liste.includes(ext)) return famille;
  if (/zip|compressed|x-tar|x-7z|x-rar/.test(mime)) return 'archive';
  return 'autre';
}

/** Libellé court affiché sur une carte sans miniature. */
export function etiquetteDe(n) {
  const ext = extension(n?.nom);
  return ext ? ext.toUpperCase() : '';
}

/**
 * Ce que le navigateur sait montrer, et jusqu'à quelle taille : l'aperçu déchiffre le fichier
 * entier en mémoire. Au-delà, on propose de le télécharger.
 */
export const PLAFONDS = { image: 60e6, video: 400e6, audio: 200e6, pdf: 80e6, texte: 2e6 };
// Images que le navigateur ne décode pas (HEIC sur Windows, par exemple) : pas d'aperçu promis.
const IMAGES_NON_LUES = ['heic', 'heif'];

export function apercuPossible(n) {
  const famille = familleDe(n);
  const plafond = PLAFONDS[famille];
  if (!plafond || n?.type !== 'fichier' || !n?.versionId) return { possible: false, famille };
  if (famille === 'image' && IMAGES_NON_LUES.includes(extension(n.nom))) return { possible: false, famille, raison: 'format' };
  if (Number(n.taille) > plafond) return { possible: false, famille, raison: 'taille', plafond };
  return { possible: true, famille };
}

/**
 * Une miniature venue des métadonnées n'est acceptée que si c'est bien une image encodée en
 * base64 dans un format inoffensif. Un fichier partagé par quelqu'un d'autre porte SES
 * métadonnées : on ne met pas n'importe quelle adresse dans un `src`.
 */
export function apercuValide(s) {
  return typeof s === 'string' && s.length <= LIMITE_META
    && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/.test(s);
}

/**
 * Ajoute `apercu` à des métadonnées si, une fois scellées, elles tiennent encore dans la limite
 * du serveur ; sinon rend les métadonnées sans miniature. `sceller(meta)` rend { meta, metaIv }.
 */
export async function metaAvecApercu(meta, apercu, sceller) {
  if (apercuValide(apercu)) {
    const avec = { ...meta, apercu };
    const scelle = await sceller(avec);
    if (scelle.meta.length <= LIMITE_META) return { meta: avec, scelle };
  }
  const sans = { ...meta };
  delete sans.apercu;
  return { meta: sans, scelle: await sceller(sans) };
}

// Tailles (côté le plus long, en pixels) et qualités essayées, de la plus belle à la plus légère.
const ESSAIS = [[160, 0.72], [128, 0.7], [112, 0.62], [96, 0.6], [80, 0.55], [64, 0.5]];
// Une miniature gardée en mémoire seulement n'a pas de limite de serveur : on la veut nette.
const ESSAIS_MEMOIRE = [[320, 0.8], [240, 0.75]];

/**
 * Fabrique une miniature d'image (navigateur seulement). `budget` : la longueur maximale de
 * l'adresse `data:` rendue. Rend null si l'image ne se décode pas ou ne tient pas.
 */
export async function fabriquerMiniature(blob, { budget = 4200, essais = ESSAIS } = {}) {
  if (typeof createImageBitmap !== 'function' || !blob) return null;
  let bitmap;
  try { bitmap = await createImageBitmap(blob); } catch { return null; }
  try {
    for (const [cote, qualite] of essais) {
      const echelle = Math.min(1, cote / Math.max(bitmap.width, bitmap.height));
      const l = Math.max(1, Math.round(bitmap.width * echelle));
      const h = Math.max(1, Math.round(bitmap.height * echelle));
      const toile = document.createElement('canvas');
      toile.width = l; toile.height = h;
      const ctx = toile.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, l, h);
      for (const format of ['image/webp', 'image/jpeg']) {
        const url = toile.toDataURL(format, qualite);
        // Un navigateur qui ne sait pas faire du WebP rend du PNG : on passe au JPEG.
        if (!url.startsWith(`data:${format};`)) continue;
        if (url.length <= budget && /^data:image\/(webp|jpeg);base64,/.test(url)) return url;
        break; // ce format est trop lourd à cette taille : réduire la taille
      }
    }
    return null;
  } finally { bitmap.close?.(); }
}

/**
 * Miniatures fabriquées pendant la session pour les images envoyées AVANT cette fonction : elles
 * n'ont pas de miniature dans leurs métadonnées. On les déchiffre une à la fois, seulement les
 * petites, et on garde le résultat en mémoire : rien n'est écrit sur le disque, et le fichier
 * n'est pas modifié (sa date de modification ne bouge pas parce qu'on l'a regardé).
 */
export const PLAFOND_MINIATURE_TARDIVE = 12e6;
const enMemoire = new Map(); // `${id}:${versionId}` → data URL, ou '' si impossible
const enAttente = [];
let occupe = false;

export function miniatureConnue(n) {
  return enMemoire.get(`${n.id}:${n.versionId}`) || null;
}

/** Demande une miniature tardive ; `rendu(url)` est appelé une fois prête. */
/** Oublie les demandes pas encore servies (on a quitté le dossier). */
export function annulerMiniatures() { enAttente.length = 0; }

export function demanderMiniature(n, lire, rendu) {
  const cle = `${n.id}:${n.versionId}`;
  if (enMemoire.has(cle)) { const u = enMemoire.get(cle); if (u) rendu(u); return; }
  if (enAttente.some((x) => x.cle === cle)) return;
  enAttente.push({ cle, n, lire, rendu });
  pomper();
}

async function pomper() {
  if (occupe) return;
  occupe = true;
  try {
    while (enAttente.length) {
      const { cle, n, lire, rendu } = enAttente.shift();
      let url = '';
      try { url = (await fabriquerMiniature(await lire(n), { budget: 200_000, essais: ESSAIS_MEMOIRE })) || ''; } catch { url = ''; }
      enMemoire.set(cle, url);
      if (url) rendu(url);
    }
  } finally { occupe = false; }
}
