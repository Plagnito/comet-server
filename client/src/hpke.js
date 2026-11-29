// HPKE — RFC 9180, mode de base, suite DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM.
//
// Pourquoi ce fichier existe : à l'étape 3 de la box maison (docs/box-maison.md), un
// expéditeur dépose son message dans une boîte à numéro opaque, chez un ou deux relais
// (la box elle-même, le central en secours). L'ENVELOPPE de ce dépôt — qui écrit, à qui, la
// clé de message — ne doit être lisible que par la box du destinataire : un relais ne voit
// que des octets. On la scelle donc pour la clé X25519 de la box (celle du canal Noise,
// certifiée par l'identité du propriétaire).
//
// On n'invente pas de construction : c'est HPKE tel que la RFC 9180 le définit, avec la
// suite de son annexe A.1, et server/test/hpke.test.js le vérifie contre ce vecteur
// officiel. Comme noise.js, aucun module externe : la même implémentation sert à
// l'appareil (navigateur) et à la box (Node).

import { concat, importerPaire, genererPaire } from './noise.js';

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();

const KEM = 0x0020; // DHKEM(X25519, HKDF-SHA256)
const KDF = 0x0001; // HKDF-SHA256
const AEAD = 0x0001; // AES-128-GCM
const NK = 16; const NN = 12; const NH = 32;

const i2osp = (n, l) => { const o = new Uint8Array(l); for (let i = l - 1; i >= 0; i--) { o[i] = n & 0xff; n >>>= 8; } return o; };
const SUITE_KEM = concat(te.encode('KEM'), i2osp(KEM, 2));
const SUITE_HPKE = concat(te.encode('HPKE'), i2osp(KEM, 2), i2osp(KDF, 2), i2osp(AEAD, 2));
const V1 = te.encode('HPKE-v1');

async function hmac(cle, data) {
  // HMAC avec une clé vide = HMAC avec une clé de zéros (la clé est complétée par des zéros) ;
  // WebCrypto refuse une clé vide, d'où la substitution, sans effet sur le résultat.
  const k = await subtle.importKey('raw', cle.length ? cle : new Uint8Array(NH), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}
const extraire = (sel, ikm) => hmac(sel, ikm);
async function etendre(prk, info, l) {
  let t = new Uint8Array(0); let out = new Uint8Array(0);
  for (let i = 1; out.length < l; i++) { t = await hmac(prk, concat(t, info, Uint8Array.of(i))); out = concat(out, t); }
  return out.slice(0, l);
}
const extraireEtiq = (suite, sel, etiquette, ikm) => extraire(sel, concat(V1, suite, te.encode(etiquette), ikm));
const etendreEtiq = (suite, prk, etiquette, info, l) => etendre(prk, concat(i2osp(l, 2), V1, suite, te.encode(etiquette), info), l);

async function dh(privee, publiqueBrute) {
  const pub = await subtle.importKey('raw', publiqueBrute, { name: 'X25519' }, true, []);
  return new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: pub }, privee, 256));
}

/** DeriveKeyPair (§7.1.3) : paire X25519 déterministe à partir de `ikm` (vecteurs de test). */
export async function deriverPaire(ikm) {
  const prk = await extraireEtiq(SUITE_KEM, new Uint8Array(0), 'dkp_prk', ikm);
  return importerPaire(await etendreEtiq(SUITE_KEM, prk, 'sk', new Uint8Array(0), 32));
}

async function secretPartage(dhBrut, enc, pkR) {
  const prk = await extraireEtiq(SUITE_KEM, new Uint8Array(0), 'eae_prk', dhBrut);
  return etendreEtiq(SUITE_KEM, prk, 'shared_secret', concat(enc, pkR), 32);
}

/** KeySchedule (§5.1), mode de base : clé AEAD et nonce de base. */
export async function programmeCles(secret, info) {
  const vide = new Uint8Array(0);
  const pskIdHash = await extraireEtiq(SUITE_HPKE, vide, 'psk_id_hash', vide);
  const infoHash = await extraireEtiq(SUITE_HPKE, vide, 'info_hash', info);
  const ctx = concat(Uint8Array.of(0), pskIdHash, infoHash);
  const s = await extraireEtiq(SUITE_HPKE, secret, 'secret', vide);
  return {
    cle: await etendreEtiq(SUITE_HPKE, s, 'key', ctx, NK),
    nonce: await etendreEtiq(SUITE_HPKE, s, 'base_nonce', ctx, NN),
  };
}

async function aead(sens, cle, nonce, aad, data) {
  const k = await subtle.importKey('raw', cle, { name: 'AES-GCM' }, false, [sens]);
  const f = sens === 'encrypt' ? subtle.encrypt : subtle.decrypt;
  return new Uint8Array(await f.call(subtle, { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, k, data));
}

/**
 * Scelle UN message pour la clé publique `pkR` (32 octets). Rend `{ enc, ct }`.
 * Un seul message par contexte (numéro de séquence 0) : chaque dépôt a sa clé éphémère.
 * `paireEphemere` ne sert qu'aux vecteurs de test.
 */
export async function sceller(pkR, info, aad, clair, paireEphemere = null) {
  const e = paireEphemere || await genererPaire();
  const secret = await secretPartage(await dh(e.privee, pkR), e.publique, pkR);
  const { cle, nonce } = await programmeCles(secret, info);
  return { enc: e.publique, ct: await aead('encrypt', cle, nonce, aad, clair) };
}

/** Ouvre ce que `sceller` a produit, avec la paire du destinataire. Lève une erreur si altéré. */
export async function ouvrir(paireR, enc, info, aad, ct) {
  const secret = await secretPartage(await dh(paireR.privee, enc), enc, paireR.publique);
  const { cle, nonce } = await programmeCles(secret, info);
  return aead('decrypt', cle, nonce, aad, ct);
}
