// Partager un fichier depuis sa box maison.
//
// Le fichier est chiffré ICI (AES-GCM 256, une clé tirée pour lui), découpé en morceaux de
// 1 Mio, et chaque morceau part chiffré vers la box du propriétaire, à travers le central qui
// ne garde rien. Le lien porte la clé dans son fragment (`#…`) : un navigateur ne l'envoie
// jamais, ni au central ni à la box. Le nom et le type du fichier sont chiffrés avec lui.
//
// Chaque morceau est lié à sa place (numéro, nombre total) par les données associées
// d'AES-GCM : une box ou un central qui intervertirait, retirerait ou remplacerait un morceau
// fait échouer le déchiffrement, et la taille finale est vérifiée contre l'en-tête chiffré.
import { getToken } from './api.js';
import { tr, trServeur } from './i18n.js';

export const MORCEAU = 1024 * 1024;
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const deB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (u8) => b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deB64url = (s) => deB64(String(s).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(s).length % 4)) % 4));
const aadMorceau = (id, n, morceaux) => enc.encode(`crymios-fichier:${id}:${n}:${morceaux}`);
const AAD_ENTETE = enc.encode('crymios-fichier:entete');

async function appel(base, jeton, methode, chemin, corps, brut = false) {
  const headers = {};
  if (jeton) headers.Authorization = `Bearer ${jeton}`;
  if (corps !== undefined) headers['Content-Type'] = brut ? 'application/octet-stream' : 'application/json';
  const r = await fetch(`${base}/api/box/fichiers${chemin}`, { method: methode, headers, body: corps === undefined ? undefined : (brut ? corps : JSON.stringify(corps)) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(trServeur(d.error) || tr("Erreur {status}", { status: r.status })), { status: r.status });
  return d;
}

/**
 * Envoie `fichier` (un File ou un Blob nommé) à la box du compte et rend le lien à partager.
 * `surProgres(envoyes, total)` est appelé après chaque morceau.
 */
export async function partagerParLaBox(fichier, { expireJours = 7, surProgres, base = '', jeton = getToken(), origine = globalThis.location?.origin || '' } = {}) {
  const taille = fichier.size;
  if (!taille) throw new Error(tr("Ce fichier est vide."));
  const cle = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const ivE = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const entete = { nom: fichier.name || 'fichier', type: fichier.type || 'application/octet-stream', taille };
  const ctE = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: ivE, additionalData: AAD_ENTETE }, cle, enc.encode(JSON.stringify(entete))));
  const { id, relais, morceaux } = await appel(base, jeton, 'POST', '', { taille, expireJours, entete: { ct: b64(ctE), iv: b64(ivE) } });
  try {
    for (let n = 0; n < morceaux; n++) {
      const clair = new Uint8Array(await fichier.slice(n * MORCEAU, Math.min(taille, (n + 1) * MORCEAU)).arrayBuffer());
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aadMorceau(id, n, morceaux) }, cle, clair));
      const corps = new Uint8Array(12 + ct.length);
      corps.set(iv); corps.set(ct, 12);
      await appel(base, jeton, 'PUT', `/${id}/morceaux/${n}`, corps, true);
      surProgres?.(n + 1, morceaux);
    }
    await appel(base, jeton, 'POST', `/${id}/fin`, {});
  } catch (e) {
    await appel(base, jeton, 'DELETE', `/${id}`).catch(() => {});
    throw e;
  }
  const brute = new Uint8Array(await subtle.exportKey('raw', cle));
  return { id, lien: `${origine}/f/${relais}/${id}#${b64url(brute)}`, nom: entete.nom, taille };
}

/** Les fichiers que la box sert en ce moment (sans leurs noms : ils sont chiffrés). */
export const fichiersDeMaBox = ({ base = '', jeton = getToken() } = {}) => appel(base, jeton, 'GET', '');
export const retirerFichier = (id, { base = '', jeton = getToken() } = {}) => appel(base, jeton, 'DELETE', `/${id}`);

/** Découpe un lien `/f/<relais>/<id>#<clé>`. */
export function lireLien(adresse) {
  const u = new URL(adresse, 'http://x');
  const m = u.pathname.match(/^\/f\/([0-9a-f]{32})\/([0-9a-f]{32})\/?$/);
  const cle = u.hash.slice(1);
  if (!m || !/^[A-Za-z0-9_-]{43}$/.test(cle)) return null;
  return { relais: m[1], id: m[2], cle };
}

const importer = (cle) => subtle.importKey('raw', deB64url(cle), 'AES-GCM', false, ['decrypt']);

/** Ce que dit le lien : nom, type, taille, échéance. Échoue si la clé n'est pas la bonne. */
export async function ouvrirLien({ relais, id, cle }, { base = '' } = {}) {
  const r = await fetch(`${base}/api/box/fichiers/publics/${relais}/${id}`);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(trServeur(d.error) || tr("Erreur {status}", { status: r.status })), { status: r.status });
  const k = await importer(cle);
  let entete;
  try {
    entete = JSON.parse(dec.decode(await subtle.decrypt({ name: 'AES-GCM', iv: deB64(d.entete.iv), additionalData: AAD_ENTETE }, k, deB64(d.entete.ct))));
  } catch { throw new Error(tr("Ce lien est incomplet ou sa clé ne correspond pas au fichier.")); }
  return { ...entete, morceaux: d.morceaux, expireLe: d.expireLe };
}

/** Télécharge et déchiffre le fichier ; rend un Blob du bon type. */
export async function telechargerLien({ relais, id, cle }, { base = '', surProgres } = {}) {
  const info = await ouvrirLien({ relais, id, cle }, { base });
  const k = await importer(cle);
  const parts = [];
  let total = 0;
  for (let n = 0; n < info.morceaux; n++) {
    const r = await fetch(`${base}/api/box/fichiers/publics/${relais}/${id}/${n}`);
    if (!r.ok) throw new Error(r.status === 503 ? tr("La box qui sert ce fichier est éteinte : réessayez plus tard.") : tr("Le fichier n’est plus disponible."));
    const brut = new Uint8Array(await r.arrayBuffer());
    let clair;
    try {
      clair = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: brut.subarray(0, 12), additionalData: aadMorceau(id, n, info.morceaux) }, k, brut.subarray(12)));
    } catch { throw new Error(tr("Un morceau du fichier a été altéré : téléchargement interrompu.")); }
    parts.push(clair);
    total += clair.length;
    surProgres?.(n + 1, info.morceaux);
  }
  if (total !== info.taille) throw new Error(tr("Le fichier reçu est incomplet."));
  return { nom: info.nom, type: info.type, blob: new Blob(parts, { type: info.type }) };
}
