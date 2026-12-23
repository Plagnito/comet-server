// Chiffrement de bout en bout — WebCrypto, 100 % côté navigateur.
// RSA-OAEP par utilisateur (clé publique en clair, clé privée enveloppée par le mot de passe).
// Chaque message : AES-GCM aléatoire, dont la clé est enveloppée pour chaque lecteur via sa clé publique RSA.
import { DOMAINE_NOUVEAUX } from './domaines.js';
import { ml_kem768_x25519 as XWING } from '@noble/post-quantum/hybrid.js';
import { tr } from './i18n.js';
const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

const b64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};
const ub64 = (str) => {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

export function normalizeEmail(raw) {
  let e = String(raw || '').trim().toLowerCase();
  if (!e) return '';
  if (!e.includes('@')) e = `${e}@${DOMAINE_NOUVEAUX}`; // nom nu → domaine maison (le serveur retrouve aussi les @comet.mail)
  return e;
}

export async function generateKeyPair() {
  return subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
}

export const exportPublicKey = async (kp) => b64(await subtle.exportKey('spki', kp.publicKey));
/**
 * Cette clé publique (SPKI base64, telle que le serveur la donne) est-elle celle de CETTE clé
 * privée ? Comparaison du module et de l'exposant, pas des octets : une clé écrite par un
 * autre client (retours à la ligne dans le base64, par exemple) reste reconnue.
 */
export async function memeCleRsa(privateKey, spkiB64) {
  try {
    const { n, e } = await subtle.exportKey('jwk', privateKey);
    const pub = await subtle.importKey('spki', ub64(String(spkiB64).replace(/\s+/g, '')), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
    const j = await subtle.exportKey('jwk', pub);
    return j.n === n && j.e === e;
  } catch { return false; }
}
/** La clé publique RSA (SPKI base64) recalculée depuis la clé privée : sans croire le serveur. */
export async function clePubliqueDe(privateKey) {
  const { n, e } = await subtle.exportKey('jwk', privateKey);
  const pub = await subtle.importKey('jwk', { kty: 'RSA', n, e, alg: 'RSA-OAEP-256', ext: true }, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);
  return b64(await subtle.exportKey('spki', pub));
}

async function deriveWrapKey(password, salt) {
  const base = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Enveloppe la clé privée avec une clé dérivée du mot de passe → stockée côté serveur sous forme illisible.
export async function wrapPrivateKey(kp, password) {
  const pkcs8 = await subtle.exportKey('pkcs8', kp.privateKey);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wk = await deriveWrapKey(password, salt);
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, wk, pkcs8);
  return JSON.stringify({ salt: b64(salt), iv: b64(iv), data: b64(data) });
}

export async function unwrapPrivateKey(encJson, password) {
  const { salt, iv, data } = JSON.parse(encJson);
  const wk = await deriveWrapKey(password, ub64(salt));
  const pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(iv) }, wk, ub64(data));
  return subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
}

// ── Connexion protégée (KDF v2) ──────────────────────────────────────────────
// Le mot de passe ne quitte plus l'appareil. Il est étiré une fois (PBKDF2), puis HKDF en
// tire DEUX clés indépendantes : l'une est envoyée au serveur pour s'authentifier,
// l'autre scelle la clé privée et ne sort jamais d'ici. Connaître la première ne donne
// pas la seconde. Spécification et limites : server/src/util/kdf.js. Les mêmes calculs
// existent en Kotlin (comet-mail-android) ; les vecteurs croisés les gardent alignés.
export const KDF_V2 = { v: 2, alg: 'PBKDF2-SHA256', iterMin: 600000, iterMax: 10000000 };
const HKDF_SEL = te.encode('comet-kdf-v2');
const AAD_ENVELOPPE_V2 = te.encode('comet-privkey-v2');

/** Nouveaux paramètres pour un compte (création, changement de mot de passe, migration). */
export function nouveauKdf() {
  return { v: 2, alg: KDF_V2.alg, iter: KDF_V2.iterMin, salt: b64(crypto.getRandomValues(new Uint8Array(16))) };
}

/**
 * Contrôle des paramètres REÇUS du serveur. Un serveur ne doit pas pouvoir affaiblir la
 * dérivation (itérations au rabais, sel vide) : on refuse plutôt que de dériver mal.
 */
export function kdfAcceptable(kdf) {
  if (!kdf || kdf.v !== 2 || kdf.alg !== KDF_V2.alg) return false;
  if (!Number.isInteger(kdf.iter) || kdf.iter < KDF_V2.iterMin || kdf.iter > KDF_V2.iterMax) return false;
  try { const n = ub64(kdf.salt).length; return n >= 16 && n <= 64; } catch { return false; }
}

/**
 * Dérive { authKey (base64, part au serveur), wrapKey (CryptoKey AES-GCM, reste ici) }.
 * Lève si les paramètres ne sont pas acceptables.
 */
export async function deriverCles(password, kdf) {
  if (!kdfAcceptable(kdf)) throw new Error(tr("Paramètres de connexion refusés : ils affaibliraient la protection de votre mot de passe."));
  const base = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  const maitre = await subtle.deriveBits({ name: 'PBKDF2', salt: ub64(kdf.salt), iterations: kdf.iter, hash: 'SHA-256' }, base, 256);
  const hk = await subtle.importKey('raw', maitre, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const auth = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SEL, info: te.encode('comet/v2/auth') }, hk, 256);
  const wrapKey = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SEL, info: te.encode('comet/v2/wrap') },
    hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { authKey: b64(auth), wrapKey };
}

/** Enveloppe v2 : `{v:2, iv, data}`, scellée par wrapKey avec une étiquette de contexte. */
export async function envelopperClePriveeV2(privateKey, wrapKey) {
  const pkcs8 = await subtle.exportKey('pkcs8', privateKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_ENVELOPPE_V2 }, wrapKey, pkcs8);
  const env = { v: 2, iv: b64(iv), data: b64(data) };
  // La graine X-Wing voyage dans la MÊME enveloppe, scellée par la même clé du mot de passe
  // (symétrique : un ordinateur quantique n'y change rien). Un champ en plus : un appareil
  // ancien l'ignore et ouvre toujours la clé RSA.
  const pq = pqDe.get(privateKey);
  if (pq) {
    const ivPq = crypto.getRandomValues(new Uint8Array(12));
    env.pq = { iv: b64(ivPq), data: b64(await subtle.encrypt({ name: 'AES-GCM', iv: ivPq, additionalData: AAD_GRAINE_PQ }, wrapKey, pq.graine)) };
  }
  return JSON.stringify(env);
}

export async function deballerClePriveeV2(encJson, wrapKey) {
  const e = JSON.parse(encJson);
  if (e.v !== 2) throw new Error(tr("Enveloppe de clé privée inattendue"));
  const pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(e.iv), additionalData: AAD_ENVELOPPE_V2 }, wrapKey, ub64(e.data));
  const cle = await subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
  if (e.pq) {
    const graine = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ub64(e.pq.iv), additionalData: AAD_GRAINE_PQ }, wrapKey, ub64(e.pq.data)));
    attacherClePQ(cle, graine);
  }
  return cle;
}

// ── Clé post-quantique (X-Wing = X25519 + ML-KEM-768, docs/post-quantique.md) ──────────
// Chaque compte garde sa clé RSA et reçoit en plus une clé X-Wing. Quand un destinataire en
// a une, certifiée par son identité, la clé AES d'un contenu est enveloppée pour elle et
// non plus pour RSA : un ordinateur quantique futur qui casserait RSA n'ouvrirait pas ce qui
// est enregistré aujourd'hui. X-Wing reste sûr tant que l'UNE de ses deux moitiés tient.
//
// La graine X-Wing (32 octets) est rattachée en mémoire à la clé privée RSA du compte : les
// fonctions existantes (unwrapKey, decryptMessage) la retrouvent sans changer d'interface.
const AAD_GRAINE_PQ = te.encode('crymios-graine-xwing-v1');
const AAD_ENVELOPPE_XWING = te.encode('crymios-xwing-v1');
const PREFIXE_XWING = 'xw1:';
const pqDe = new WeakMap(); // clé privée RSA (CryptoKey) → { graine, secrete, publique }
const pqDesDestinataires = new Map(); // clé publique RSA (base64) → clé publique X-Wing (base64)

function attacherClePQ(privateKey, graine) {
  const { secretKey, publicKey } = XWING.keygen(graine);
  const pq = { graine, secrete: secretKey, publique: b64(publicKey) };
  pqDe.set(privateKey, pq);
  return pq;
}

/** La clé publique X-Wing attachée à cette clé privée, ou null. */
export const clePubliquePQ = (privateKey) => (privateKey && pqDe.get(privateKey)?.publique) || null;

/**
 * Rattache à `privateKey` la graine X-Wing scellée dans une enveloppe v2 (celle qu'un autre
 * appareil vient de publier, par exemple). Rend la clé publique X-Wing, ou null sans graine.
 */
export async function ouvrirGrainePQ(encJson, wrapKey, privateKey) {
  let e;
  try { e = JSON.parse(encJson); } catch { return null; }
  if (!e?.pq) return null;
  const graine = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ub64(e.pq.iv), additionalData: AAD_GRAINE_PQ }, wrapKey, ub64(e.pq.data)));
  return attacherClePQ(privateKey, graine).publique;
}

/** Tire une clé X-Wing neuve pour ce compte (à sceller ensuite avec envelopperClePriveeV2). */
export function creerClePQ(privateKey) {
  return attacherClePQ(privateKey, crypto.getRandomValues(new Uint8Array(32))).publique;
}

const texteCertificatPQ = (cleRsaB64, clePqB64) => `crymios-cle-pq-v1\n${cleRsaB64}\n${clePqB64}`;

/** L'identité Ed25519 atteste que cette clé X-Wing va avec cette clé RSA. */
export async function certifierClePQ(identite, cleRsaB64, clePqB64) {
  return b64(await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteCertificatPQ(cleRsaB64, clePqB64))));
}

const clePqValide = (c) => { try { return typeof c === 'string' && ub64(c).length === XWING.lengths.publicKey; } catch { return false; } };

/**
 * Retient les clés X-Wing de destinataires, SEULEMENT si leur identité les a certifiées.
 * Sans certificat valable, on reste sur RSA : le serveur pourrait sinon glisser sa propre
 * clé X-Wing et lire. Entrées : { publicKey, pqPublicKey, certPq, signPublicKey }.
 */
export async function noterClesPQ(destinataires) {
  let n = 0;
  for (const d of destinataires || []) {
    if (!d?.publicKey || !clePqValide(d.pqPublicKey) || !d.certPq || !cleEd25519Valide(d.signPublicKey)) continue;
    if (await verifierEd25519(d.signPublicKey, texteCertificatPQ(d.publicKey, d.pqPublicKey), d.certPq)) {
      pqDesDestinataires.set(d.publicKey, d.pqPublicKey);
      n += 1;
    }
  }
  return n;
}

/** Sa propre clé : connue sans certificat (elle vient de l'enveloppe ouverte ici). */
export function noterMaClePQ(cleRsaB64, privateKey) {
  const pq = privateKey && pqDe.get(privateKey);
  if (cleRsaB64 && pq) pqDesDestinataires.set(cleRsaB64, pq.publique);
}

/** Le message partirait-il en X-Wing pour cette clé RSA ? (clé X-Wing certifiée retenue) */
export const clePQConnue = (cleRsaB64) => pqDesDestinataires.has(cleRsaB64);

/** Oublie les clés retenues (déconnexion). */
export const oublierClesPQ = () => pqDesDestinataires.clear();

/** Enveloppe une clé brute pour un destinataire : X-Wing s'il en a une, RSA sinon. */
async function envelopper(raw, publicKeyB64) {
  const pq = pqDesDestinataires.get(publicKeyB64);
  if (pq) {
    const { cipherText, sharedSecret } = XWING.encapsulate(ub64(pq));
    const k = await subtle.importKey('raw', sharedSecret, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_ENVELOPPE_XWING }, k, raw));
    const tout = new Uint8Array(cipherText.length + 12 + ct.length);
    tout.set(cipherText); tout.set(iv, cipherText.length); tout.set(ct, cipherText.length + 12);
    return PREFIXE_XWING + b64(tout);
  }
  return b64(await subtle.encrypt({ name: 'RSA-OAEP' }, await importPublicKey(publicKeyB64), raw));
}

/** Ouvre une clé enveloppée, quel que soit son format (X-Wing ou RSA). Rend les octets bruts. */
async function desenvelopper(enveloppe, privateKey) {
  if (typeof enveloppe === 'string' && enveloppe.startsWith(PREFIXE_XWING)) {
    const pq = pqDe.get(privateKey);
    if (!pq) throw new Error(tr("Ce contenu est protégé par une clé post-quantique que cet appareil n’a pas."));
    const tout = ub64(enveloppe.slice(PREFIXE_XWING.length));
    const n = XWING.lengths.cipherText;
    const secret = XWING.decapsulate(tout.subarray(0, n), pq.secrete);
    const k = await subtle.importKey('raw', secret, 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: tout.subarray(n, n + 12), additionalData: AAD_ENVELOPPE_XWING }, k, tout.subarray(n + 12)));
  }
  return new Uint8Array(await subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, ub64(enveloppe)));
}

const importPublicKey = (b) => subtle.importKey('spki', ub64(b), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['encrypt']);

// Cache de la clé privée déverrouillée (JWK) pour la session, sur l'appareil.
export const exportPrivateJwk = async (priv) => JSON.stringify(await subtle.exportKey('jwk', priv));
export const importPrivateJwk = (jwk) => subtle.importKey('jwk', JSON.parse(jwk), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);

/**
 * Chiffre { subject, body } et enveloppe la clé AES pour chaque lecteur.
 * @param {object} obj  { subject, body }
 * @param {Object<string,string>} pubKeysByEmail  email → clé publique base64
 * @returns {{ ciphertext, iv, keys: Object<string,string> }}
 */
export async function encryptMessage(obj, pubKeysByEmail) {
  const aes = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, te.encode(JSON.stringify(obj)));
  const raw = await subtle.exportKey('raw', aes);
  const keys = {};
  for (const [email, pub] of Object.entries(pubKeysByEmail)) {
    if (!pub) continue;
    keys[email] = await envelopper(raw, pub);
  }
  return { ciphertext: b64(ct), iv: b64(iv), keys };
}

// ── Clé de canal (chat d'équipe) ─────────────────────────────────────────────
// Une clé AES symétrique par canal, distribuée à chaque membre (enveloppée par sa clé
// publique RSA). Les messages sont chiffrés avec la clé de canal (rapide, symétrique).
export const randomChannelKey = () => b64(crypto.getRandomValues(new Uint8Array(32)));

export async function wrapKeyFor(keyB64, publicKeyB64) {
  return envelopper(ub64(keyB64), publicKeyB64);
}
export async function unwrapKey(wrappedB64, privateKey) {
  return b64(await desenvelopper(wrappedB64, privateKey));
}
export async function encryptWithKeyB64(obj, keyB64) {
  const key = await subtle.importKey('raw', ub64(keyB64), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return { ciphertext: b64(ct), iv: b64(iv) };
}
export async function decryptWithKeyB64(ciphertext, ivB64, keyB64) {
  const key = await subtle.importKey('raw', ub64(keyB64), 'AES-GCM', false, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(ivB64) }, key, ub64(ciphertext));
  return JSON.parse(td.decode(pt));
}

// ── Identité de boîte partagée ───────────────────────────────────────────────
// Une boîte partagée a sa propre paire RSA (elle reçoit du courrier comme un compte).
// Sa clé privée est chiffrée (AES-GCM) sous une « clé de boîte » symétrique, elle-même
// distribuée à chaque membre enveloppée par SA clé publique RSA (cf. wrapKeyFor/unwrapKey).
// Ainsi : (1) le serveur ne voit que du chiffré ; (2) un nouveau membre reçoit la clé de
// boîte et peut lire TOUT l'historique ; (3) retirer un membre fait tourner les clés
// (preparerRotationBoite) : couper son accès au serveur ne suffirait pas, il connaît la clé.
export async function generateBoxIdentity() {
  const kp = await generateKeyPair();
  const publicKey = await exportPublicKey(kp);
  const boxKey = randomChannelKey(); // AES-256 (base64)
  const wrappedPrivateKey = await wrapPrivateKeyAES(kp.privateKey, boxKey);
  return { publicKey, boxKey, wrappedPrivateKey };
}

export async function wrapPrivateKeyAES(privateKey, keyB64) {
  const pkcs8 = await subtle.exportKey('pkcs8', privateKey);
  const key = await subtle.importKey('raw', ub64(keyB64), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, pkcs8);
  return JSON.stringify({ iv: b64(iv), data: b64(data) });
}
export async function unwrapPrivateKeyAES(json, keyB64) {
  const { iv, data } = JSON.parse(json);
  const key = await subtle.importKey('raw', ub64(keyB64), 'AES-GCM', false, ['decrypt']);
  const pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(iv) }, key, ub64(data));
  return subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
}

// Rotation des clés d'une boîte partagée, au retrait d'un membre. Tout se prépare ici,
// sur l'appareil du propriétaire : nouvelle paire de clés et nouvelle clé de boîte ; la
// clé privée actuelle et les plus anciennes, rechiffrées sous la nouvelle clé de boîte
// (la plus récente d'abord) pour garder l'historique lisible ; et la nouvelle clé de boîte
// enveloppée pour chaque membre RESTANT ({ idMembre: cléPubliqueB64 }). L'ex-membre garde
// ce qu'il a déjà lu, mais ne peut rien ouvrir de ce qui arrive après.
export async function preparerRotationBoite({ boxPrivateKey, oldPrivateKeys = [], clesMembres }) {
  const { publicKey, boxKey, wrappedPrivateKey } = await generateBoxIdentity();
  const anciennes = [];
  for (const cle of [boxPrivateKey, ...oldPrivateKeys]) anciennes.push(await wrapPrivateKeyAES(cle, boxKey));
  const members = {};
  for (const [id, pub] of Object.entries(clesMembres)) members[id] = await wrapKeyFor(boxKey, pub);
  return { publicKey, wrappedPrivateKey, oldPrivateKeys: anciennes, members };
}

// Déchiffre avec la première clé qui convient : la clé actuelle d'une boîte, puis ses
// anciennes clés (un message reçu avant une rotation reste chiffré pour l'ancienne).
export async function decryptMessageAvecCles(ciphertext, iv, encKey, cles) {
  for (const cle of cles) {
    if (!cle) continue;
    try { return await decryptMessage(ciphertext, iv, encKey, cle); } catch { /* clé suivante */ }
  }
  throw new Error(tr("Aucune clé de cette boîte ne déchiffre ce message"));
}

// Empreinte de sécurité d'une clé publique (à comparer entre correspondants pour
// détecter une substitution de clé / MITM). Déterministe, sous forme de « safety number ».
export async function keyFingerprint(publicKeyB64) {
  if (!publicKeyB64) return '—';
  const hash = new Uint8Array(await subtle.digest('SHA-256', ub64(publicKeyB64)));
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(String(((hash[i] << 8) | hash[i + 1]) % 10000).padStart(4, '0'));
  return groups.join(' ');
}

export async function decryptMessage(ciphertext, iv, encKey, privateKey) {
  const raw = await desenvelopper(encKey, privateKey);
  const aes = await subtle.importKey('raw', raw, 'AES-GCM', true, ['decrypt']);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(iv) }, aes, ub64(ciphertext));
  return JSON.parse(td.decode(pt));
}

// ── Signature de l'auteur (docs/signature-auteur.md) ─────────────────────────
// Un message chiffré dit qui peut le lire ; signé, il dit aussi qui l'a écrit. La clé
// d'identité Ed25519 est tirée ici, sa graine scellée sous une clé dérivée de la clé
// privée RSA (le serveur garde l'enveloppe sans pouvoir l'ouvrir ni en forger une), et
// chaque message porte, À L'INTÉRIEUR du chiffré, le texte exact qui a été signé.
const PREFIXE_SPKI_ED = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const PREFIXE_PKCS8_ED = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const ENTETE_SIGNATURE = 'comet-signature-v1';
const AAD_CLE_SIGNATURE = te.encode('comet-cle-signature-v1');
const b64url = (s) => ub64(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));

// Matériau secret de la clé RSA : max(p,q) ‖ min(p,q), chacun gros-boutiste sans zéro de
// tête. PAS l'exposant privé d : il n'est pas unique (φ ou λ), et .NET le recalcule.
async function materielPrive(rsaPrivateKey) {
  const j = await subtle.exportKey('jwk', rsaPrivateKey);
  const net = (s) => { const b = b64url(s); let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); };
  const p = net(j.p); const q = net(j.q);
  const premiere = p.findIndex((v, i) => v !== q[i]); // à longueur égale : premier octet qui diffère
  const pPlusGrand = p.length !== q.length ? p.length > q.length : premiere < 0 || p[premiere] > q[premiere];
  return pPlusGrand ? new Uint8Array([...p, ...q]) : new Uint8Array([...q, ...p]);
}

async function cleSceauSignature(rsaPrivateKey) {
  const ikm = await subtle.importKey('raw', await materielPrive(rsaPrivateKey), 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode('comet-signature-v1'), info: te.encode('comet/v1/sceau-cle-signature') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function paireDepuisGraine(graine) {
  const privee = await subtle.importKey('pkcs8', new Uint8Array([...PREFIXE_PKCS8_ED, ...graine]), { name: 'Ed25519' }, true, ['sign']);
  const x = b64url((await subtle.exportKey('jwk', privee)).x);
  return { privee, publicKey: b64(new Uint8Array([...PREFIXE_SPKI_ED, ...x])) };
}

export async function scellerGraineSignature(graine, rsaPrivateKey, iv = crypto.getRandomValues(new Uint8Array(12))) {
  const data = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_CLE_SIGNATURE }, await cleSceauSignature(rsaPrivateKey), graine);
  return JSON.stringify({ v: 1, iv: b64(iv), data: b64(data) });
}

/** Nouvelle identité : { publicKey, enveloppe, privee } — publicKey et enveloppe vont au serveur. */
export async function creerIdentiteSignature(rsaPrivateKey) {
  const graine = crypto.getRandomValues(new Uint8Array(32));
  const { privee, publicKey } = await paireDepuisGraine(graine);
  return { publicKey, enveloppe: await scellerGraineSignature(graine, rsaPrivateKey), privee };
}

/**
 * Ouvre l'identité rangée sur le serveur. Refuse une enveloppe qui ne s'ouvre pas avec
 * NOTRE clé RSA, ou dont la clé publique ne correspond pas à celle qui est publiée.
 */
export async function ouvrirIdentiteSignature(enveloppe, rsaPrivateKey, publicKeyPubliee) {
  const e = JSON.parse(enveloppe);
  if (!e || e.v !== 1) throw new Error(tr("Enveloppe de signature inconnue."));
  const graine = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ub64(e.iv), additionalData: AAD_CLE_SIGNATURE }, await cleSceauSignature(rsaPrivateKey), ub64(e.data)));
  const paire = await paireDepuisGraine(graine);
  if (publicKeyPubliee && paire.publicKey !== publicKeyPubliee) throw new Error(tr("La clé de signature publiée ne correspond pas à celle de ce compte."));
  return { publicKey: paire.publicKey, privee: paire.privee };
}

export function lecteursCanoniques(adresses) {
  const l = [...new Set(adresses.map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
  if (l.some((a) => a.includes(',') || a.includes('\n'))) throw new Error(tr("Adresse de lecteur invalide."));
  return l.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
const texteASigner = (lecteurs, date, contenu) => `${ENTETE_SIGNATURE}\n${lecteurs.join(',')}\n${date}\n${contenu}`;

/** L'objet à chiffrer : l'original (lu par les anciennes applications) + `signe`. */
export async function signerContenu(objet, { lecteurs, identite, date = new Date().toISOString() }) {
  const contenu = JSON.stringify(objet);
  const l = lecteursCanoniques(lecteurs);
  const sig = await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteASigner(l, date, contenu)));
  return { ...objet, signe: { v: 1, lecteurs: l, date, cle: identite.publicKey, contenu, sig: b64(sig) } };
}

const cleEd25519Valide = (s) => {
  try { const o = ub64(s); return o.length === 44 && PREFIXE_SPKI_ED.every((v, i) => o[i] === v); } catch { return false; }
};

/**
 * État cryptographique d'un message déchiffré — la CONFIANCE dans la clé se décide à part
 * (etatSignature). Rend { statut: 'absente' | 'invalide' | 'valide', cle?, lecteurs?, date?, objet }.
 * Un message valide s'affiche depuis `objet`, c'est-à-dire depuis le texte SIGNÉ, jamais
 * depuis les copies du premier niveau.
 */
export async function verifierContenu(dechiffre) {
  const { signe, ...reste } = dechiffre || {};
  if (signe === undefined) return { statut: 'absente', objet: reste };
  try {
    if (!signe || signe.v !== 1 || !Array.isArray(signe.lecteurs) || typeof signe.date !== 'string'
      || typeof signe.contenu !== 'string' || typeof signe.sig !== 'string' || !cleEd25519Valide(signe.cle)
      || signe.lecteurs.some((a) => typeof a !== 'string' || a.includes(',') || a.includes('\n'))) {
      return { statut: 'invalide', objet: reste };
    }
    const cle = await subtle.importKey('spki', ub64(signe.cle), { name: 'Ed25519' }, false, ['verify']);
    const ok = await subtle.verify({ name: 'Ed25519' }, cle, ub64(signe.sig), te.encode(texteASigner(signe.lecteurs, signe.date, signe.contenu)));
    if (!ok) return { statut: 'invalide', objet: reste };
    const objet = JSON.parse(signe.contenu);
    if (!objet || typeof objet !== 'object' || Array.isArray(objet)) return { statut: 'invalide', objet: reste };
    return { statut: 'valide', cle: signe.cle, lecteurs: signe.lecteurs, date: signe.date, objet };
  } catch {
    return { statut: 'invalide', objet: reste };
  }
}

/**
 * Ce que l'appareil doit afficher (docs/signature-auteur.md §4).
 * @param v            résultat de verifierContenu
 * @param cleAnnuaire  clé de signature de l'expéditeur selon le serveur (from.signPublicKey)
 * @param cleRetenue   clé que CET appareil a retenue pour l'expéditeur (ou null)
 * @param mesAdresses  adresses sous lesquelles ce lecteur reçoit
 * @param estExpediteur vrai pour sa propre copie « Envoyés »
 * @returns {{ niveau: 'signe'|'transfere'|'non-confirme'|'non-signe'|'non-signe-attendu'|'cle-changee'|'invalide', retenir?: string }}
 *   invalide         : signature fausse, mal formée, ou clé différente de celle de l'annuaire
 *   cle-changee      : signature juste, clé de l'annuaire, mais pas celle que l'appareil a retenue
 *   non-confirme     : signature juste, mais aucune clé connue pour comparer (serveur ancien)
 *   non-signe-attendu: pas de signature alors que l'appareil connaît une clé pour l'expéditeur
 *   `retenir`        : la clé à mémoriser pour cet expéditeur (premier message valide)
 */
export function etatSignature(v, { cleAnnuaire = null, cleRetenue = null, mesAdresses = [], estExpediteur = false } = {}) {
  if (v.statut === 'invalide') return { niveau: 'invalide' };
  if (v.statut === 'absente') return { niveau: cleRetenue ? 'non-signe-attendu' : 'non-signe' };
  if (cleAnnuaire && v.cle !== cleAnnuaire) return { niveau: 'invalide' };
  if (cleRetenue && v.cle !== cleRetenue) return { niveau: 'cle-changee' };
  if (!cleAnnuaire && !cleRetenue) return { niveau: 'non-confirme' };
  const moi = mesAdresses.map((a) => String(a).toLowerCase());
  const destinataire = estExpediteur || v.lecteurs.some((a) => moi.includes(a));
  return { niveau: destinataire ? 'signe' : 'transfere', ...(cleRetenue ? {} : { retenir: v.cle }) };
}

// ── Fédération entre serveurs Comet ──────────────────────────────────────────
// La clé d'un correspondant d'un AUTRE serveur arrive avec une attestation signée (Ed25519)
// par SON serveur. On la vérifie ici, sur l'appareil : notre propre serveur la relaie mais
// ne peut pas la remplacer sans forger cette signature.
const texteCle = ({ adresse, cle, date }) => ['comet-cle-v1', String(adresse).toLowerCase(), cle, date].join('\n');
const texteRotation = ({ domaine, nouvelle, date }) => ['comet-rotation-v1', String(domaine).toLowerCase(), nouvelle, date].join('\n');

export async function verifierEd25519(cleB64, texte, signatureB64) {
  try {
    const cle = await subtle.importKey('spki', ub64(cleB64), { name: 'Ed25519' }, false, ['verify']);
    return await subtle.verify({ name: 'Ed25519' }, cle, ub64(signatureB64), te.encode(texte));
  } catch {
    return false;
  }
}

export const verifierEnregistrementCle = (enr, cleServeurB64) =>
  verifierEd25519(cleServeurB64, texteCle(enr), enr.signature);
// v2 : la même attestation couvre aussi la clé de signature de l'auteur (vide s'il n'en a
// pas). C'est ce qui permet à l'appareil de croire la clé de signature d'un correspondant
// distant sans croire son propre serveur.
const texteCle2 = ({ adresse, cle, cleSignature, date }) => ['comet-cle-v2', String(adresse).toLowerCase(), cle, cleSignature || '', date].join('\n');
export const verifierEnregistrementCleV2 = (enr, cleServeurB64) =>
  typeof enr?.signature2 === 'string' && typeof enr?.cleSignature === 'string'
    ? verifierEd25519(cleServeurB64, texteCle2(enr), enr.signature2)
    : Promise.resolve(false);

export const verifierRotationServeur = (domaine, ancienne, nouvelle, rotation) =>
  !!rotation && rotation.ancienne === ancienne && typeof rotation.date === 'string'
    ? verifierEd25519(ancienne, texteRotation({ domaine, nouvelle, date: rotation.date }), rotation.signature)
    : Promise.resolve(false);

// Chaîne de rotations d'un serveur : de la clé que cet appareil a retenue (`depuis`) à la
// clé présentée (`jusqua`), chaque étape { ancienne, nouvelle, date, signature } signée par
// son ancienne clé. Rend le nombre d'étapes du chemin, ou -1 s'il n'y en a pas. Même règle,
// à l'identique, que server/src/federation/signature.js (suivreRotations).
export const ROTATIONS_MAX = 50;
export async function suivreRotationsServeur(domaine, depuis, jusqua, etapes) {
  if (!depuis || !jusqua) return -1;
  if (depuis === jusqua) return 0;
  const valides = (Array.isArray(etapes) ? etapes : []).slice(0, ROTATIONS_MAX * 4).filter((e) => e
    && typeof e.ancienne === 'string' && typeof e.nouvelle === 'string' && typeof e.date === 'string'
    && typeof e.signature === 'string' && e.ancienne !== e.nouvelle);
  const vues = new Set();
  const chercher = async (cle, profondeur) => {
    if (cle === jusqua) return 0;
    if (profondeur >= ROTATIONS_MAX || vues.has(cle)) return -1;
    vues.add(cle);
    for (const e of valides) {
      if (e.ancienne !== cle) continue;
      if (!(await verifierEd25519(e.ancienne, texteRotation({ domaine, nouvelle: e.nouvelle, date: e.date }), e.signature))) continue;
      const suite = await chercher(e.nouvelle, profondeur + 1);
      if (suite >= 0) return suite + 1;
    }
    return -1;
  };
  return chercher(depuis, 0);
}

// Numéro de sécurité de deux correspondants (60 chiffres, 12 groupes de 5). Chacun apporte
// 30 chiffres tirés de SA clé et de SON adresse (SHA-512 itéré, à la manière de Signal) ;
// les deux moitiés sont rangées dans un ordre fixe, si bien que les deux personnes voient
// EXACTEMENT le même numéro et peuvent le comparer de vive voix.
async function moitie(adresse, cleB64, signB64 = null) {
  // v2 (docs/signature-auteur.md §5) : version 1 et clé = RSA ‖ Ed25519.
  const ver = new Uint8Array([0, signB64 ? 1 : 0]);
  const cle = signB64 ? new Uint8Array([...ub64(cleB64), ...ub64(signB64)]) : ub64(cleB64);
  const id = te.encode(String(adresse).toLowerCase());
  let h = new Uint8Array([...ver, ...cle, ...id]);
  for (let i = 0; i < 5200; i++) h = new Uint8Array(await subtle.digest('SHA-512', new Uint8Array([...h, ...cle])));
  let s = '';
  for (let i = 0; i < 30; i += 5) {
    const n = ((h[i] * 2 ** 32) + ((h[i + 1] << 24) >>> 0) + (h[i + 2] << 16) + (h[i + 3] << 8) + h[i + 4]) % 100000;
    s += String(n).padStart(5, '0');
  }
  return s;
}

// Avec les deux clés de signature, la v2 couvre aussi l'identité qui signe ; sinon la v1.
export async function numeroDeSecurite(adresseA, cleA, adresseB, cleB, signA = null, signB = null) {
  if (!cleA || !cleB) return null;
  const v2 = !!(signA && signB);
  const [a, b] = await Promise.all([moitie(adresseA, cleA, v2 ? signA : null), moitie(adresseB, cleB, v2 ? signB : null)]);
  return (a < b ? a + b : b + a).match(/.{5}/g).join(' ');
}

// ── Certificat de la clé de chiffrement (docs/confidentialite-persistante.md §2) ──
// L'identité signe « comet-cle-chiffrement-v1\n<clé RSA publique> ». Un appareil qui a
// retenu l'identité d'un correspondant n'accepte plus de lui chiffrer un message avec une
// clé qu'elle n'a pas signée : le serveur ne peut plus glisser la sienne.
const texteCertificat = (cleRsaB64) => `comet-cle-chiffrement-v1\n${cleRsaB64}`;

/**
 * Signe la redirection d'un déménagement (docs/demenagement.md) : « ce compte part de `de`
 * vers `vers` ». Le texte est construit ICI, depuis l'adresse que la personne a tapée : le
 * serveur ne peut pas faire signer un autre départ que celui qu'elle voit. Même format que
 * texteRedirection côté serveur.
 */
export async function signerRedirection(identite, { id, de, vers }) {
  const texte = ['comet-demenagement-v1', id, String(de).toLowerCase(), String(vers).toLowerCase()].join('\n');
  return b64(await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texte)));
}

/** Signe un texte avec l'identité de ce compte. Au premier champ du texte de dire à quoi il sert. */
export const signerTexte = async (identite, texte) => b64(await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texte)));

export async function certifierCle(identite, cleRsaB64) {
  return b64(await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteCertificat(cleRsaB64))));
}

export async function verifierCertificat(cleSignatureB64, cleRsaB64, certificatB64) {
  if (!cleEd25519Valide(cleSignatureB64) || typeof cleRsaB64 !== 'string' || !cleRsaB64 || typeof certificatB64 !== 'string') return false;
  try {
    if (ub64(certificatB64).length !== 64) return false;
  } catch { return false; }
  return verifierEd25519(cleSignatureB64, texteCertificat(cleRsaB64), certificatB64);
}

/**
 * Avant de chiffrer : chaque clé de destinataire est-elle bien celle de la personne que
 * cet appareil connaît ? Fonction pure — `retenue(adresse)` rend l'identité retenue,
 * `certifie(adresse)` dit si l'on a déjà vu cette adresse présenter un certificat,
 * `pqVue(adresse)` (facultatif) si l'on a déjà chiffré pour elle avec une clé X-Wing certifiée.
 * @returns {{ erreurs: string[], confirmations: string[], aRetenir: {adresse, cle, remplacer}[], certifiees: string[], pqCertifiees: string[] }}
 *   erreurs       : bloquant (certificat faux : le serveur ment sur la clé)
 *   confirmations : à faire accepter (identité changée, certificat disparu)
 *   aRetenir      : identités à mémoriser (première rencontre, ou changement accepté)
 *   pqCertifiees  : adresses pour qui le message partira en X-Wing (à retenir comme « vues »)
 *
 * Perte de la clé post-quantique : un correspondant pour qui l'on chiffrait en X-Wing et dont
 * le serveur ne présente plus de clé X-Wing certifiée (retrait, ou serveur qui la cache pour
 * forcer RSA seul, ce qu'un ordinateur quantique futur pourrait ouvrir). Ce n'est pas bloquant
 * — un appareil ancien ou une clé RSA remplacée le provoquent aussi — mais cela se demande.
 */
export async function verifierClesDestinataires(destinataires, { retenue, certifie, pqVue = () => false }) {
  const erreurs = [], confirmations = [], aRetenir = [], certifiees = [], pqCertifiees = [];
  const perduePQ = (email) => tr("{email} avait une clé post-quantique ; le serveur ne la présente plus (ou sans certificat valable). Ce message ne serait protégé que par RSA. Si cette personne n’a pas changé d’appareil, comparez votre numéro de sécurité.", { email });
  for (const brut of destinataires) {
    // Correspondant d'un autre serveur : l'attestation de son serveur (vérifiée avant, par
    // verifierDestinatairesFederes) fournit la clé d'identité ; le certificat voyage avec.
    // Même table ensuite : le serveur distant ne peut pas plus substituer la clé que le nôtre.
    const d = brut?.federe ? deFedere(brut) : brut;
    if (!d?.email || !d.publicKey) continue;
    const connue = retenue(d.email);
    if (d.certificat && d.signPublicKey) {
      if (!(await verifierCertificat(d.signPublicKey, d.publicKey, d.certificat))) {
        erreurs.push(tr("{email} : la clé de chiffrement fournie par le serveur n’est pas signée par son identité. Envoi bloqué.", { email: d.email }));
        continue;
      }
      certifiees.push(d.email);
      await noterClesPQ([d]);
      if (clePQConnue(d.publicKey)) pqCertifiees.push(d.email);
      else if (pqVue(d.email)) confirmations.push(perduePQ(d.email));
      if (connue && connue !== d.signPublicKey) {
        confirmations.push(tr("{email} a une nouvelle identité (nouvel appareil, mot de passe réinitialisé… ou substitution par le serveur). Comparez votre numéro de sécurité.", { email: d.email }));
        aRetenir.push({ adresse: d.email, cle: d.signPublicKey, remplacer: true });
      } else if (!connue) {
        aRetenir.push({ adresse: d.email, cle: d.signPublicKey, remplacer: false });
      }
    } else if (connue && certifie(d.email)) {
      // Cette adresse présentait un certificat : sa disparition est suspecte.
      confirmations.push(tr("{email} : le serveur ne présente plus le certificat de sa clé de chiffrement. Elle n’est pas confirmée par son identité.", { email: d.email }));
      if (pqVue(d.email) && !clePQConnue(d.publicKey)) confirmations.push(perduePQ(d.email));
    } else if (pqVue(d.email) && !clePQConnue(d.publicKey)) {
      confirmations.push(perduePQ(d.email));
    }
  }
  return { erreurs, confirmations, aRetenir, certifiees, pqCertifiees };
}

// Vue « destinataire de ce serveur » d'un correspondant fédéré. Sans attestation v2, rien
// n'est déduit : ni identité, ni certificat (serveur ancien).
function deFedere(r) {
  const e = r.federe?.enregistrement || {};
  const sign = typeof e.signature2 === 'string' && e.cleSignature ? e.cleSignature : null;
  return { email: r.email, publicKey: r.publicKey, signPublicKey: sign, certificat: sign && e.certificat ? e.certificat : null };
}
