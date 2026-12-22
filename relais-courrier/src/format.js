// Formats du relais : code d'installation, scellement, requêtes signées.
//
// L'autre moitié (ouvrir un message, signer une requête, fabriquer le code) est dans
// client/src/relais-courrier.js. Le relais ne partage pas ce fichier : il s'installe seul,
// dans le compte de la personne. test/relais.test.js fait passer du courrier d'un bout à
// l'autre avec les DEUX : un format qui dérive d'un côté y rougit.
//
// Ce relais ne connaît que des clés publiques. Il chiffre et ne sait pas relire.
const { subtle } = crypto;
const te = new TextEncoder();
const td = new TextDecoder();

export const VERSION = 'crymios-relais-v1';
export const PREFIXE_CODE = 'crymios1.';
export const ECART_HORLOGE = 5 * 60_000;

export function b64(octets) {
  const o = new Uint8Array(octets);
  let s = '';
  for (let i = 0; i < o.length; i += 0x8000) s += String.fromCharCode(...o.subarray(i, i + 0x8000));
  return btoa(s);
}
export const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const ub64url = (s) => ub64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
export const hex = (octets) => [...new Uint8Array(octets)].map((o) => o.toString(16).padStart(2, '0')).join('');
export const sha256 = async (octets) => hex(await subtle.digest('SHA-256', octets));

const importerRsa = (spkiB64) => subtle.importKey('spki', ub64(spkiB64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);

async function verifierSignature(signB64, texte, signature) {
  const cle = await subtle.importKey('spki', ub64(signB64), { name: 'Ed25519' }, false, ['verify']);
  return subtle.verify({ name: 'Ed25519' }, cle, signature, te.encode(texte));
}

/**
 * Le code d'installation : la clé de chiffrement du compte, son identité, et le certificat
 * qui les lie. Le certificat sert aussi de contrôle : un code tronqué au copier-coller est
 * refusé ici, avant qu'un seul message ne soit chiffré pour une clé que personne n'a.
 * Rend { rsa, sign } ou null.
 */
export async function lireCode(code) {
  const propre = String(code || '').replace(/\s+/g, '');
  if (!propre.startsWith(PREFIXE_CODE)) return null;
  try {
    const c = JSON.parse(td.decode(ub64url(propre.slice(PREFIXE_CODE.length))));
    if (typeof c.rsa !== 'string' || typeof c.sign !== 'string' || typeof c.cert !== 'string') return null;
    if (!(await verifierSignature(c.sign, `comet-cle-chiffrement-v1\n${c.rsa}`, ub64(c.cert)))) return null;
    await importerRsa(c.rsa);
    return { rsa: c.rsa, sign: c.sign };
  } catch { return null; }
}

const aad = (id, partie) => te.encode(`${VERSION}\n${id}\n${partie}`);

/** Chiffre le message brut et son enveloppe SMTP pour la clé publique du compte. */
export async function sceller(id, brut, enveloppe, rsa) {
  const brute = crypto.getRandomValues(new Uint8Array(32));
  const cle = await subtle.importKey('raw', brute, 'AES-GCM', false, ['encrypt']);
  // Deux chiffrés sous la même clé : deux vecteurs d'initialisation distincts, tirés au hasard.
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ivEnveloppe = crypto.getRandomValues(new Uint8Array(12));
  return {
    id,
    cle: b64(await subtle.encrypt({ name: 'RSA-OAEP' }, await importerRsa(rsa), brute)),
    iv: b64(iv),
    octets: await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(id, 'message') }, cle, brut),
    ivEnveloppe: b64(ivEnveloppe),
    enveloppe: b64(await subtle.encrypt({ name: 'AES-GCM', iv: ivEnveloppe, additionalData: aad(id, 'enveloppe') }, cle, te.encode(JSON.stringify(enveloppe)))),
  };
}

/**
 * Qui parle ? Authorization: Crymios <identité>.<instant>.<nonce>.<signature>, la signature
 * couvrant la méthode, l'hôte, le chemin complet et l'empreinte du corps. Dit seulement que la
 * requête vient bien de CETTE identité ; c'est la boîte qui sait si elle a des droits.
 */
export async function verifierRequete(requete, corps, maintenant = Date.now()) {
  const m = /^Crymios ([\w-]{40,120})\.(\d{13})\.([0-9a-f]{32})\.([\w-]{86})$/.exec(requete.headers.get('Authorization') || '');
  if (!m) return { ok: false, raison: 'signature_absente' };
  const [, cle, instant, nonce, signature] = m;
  if (Math.abs(maintenant - Number(instant)) > ECART_HORLOGE) return { ok: false, raison: 'horloge' };
  const u = new URL(requete.url);
  const texte = [VERSION, requete.method, u.host, u.pathname + u.search, await sha256(corps), instant, nonce].join('\n');
  try {
    const sign = b64(ub64url(cle));
    if (await verifierSignature(sign, texte, ub64url(signature))) return { ok: true, sign, nonce };
  } catch { /* clé ou signature mal formée */ }
  return { ok: false, raison: 'signature_invalide' };
}
