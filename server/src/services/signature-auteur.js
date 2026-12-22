// Signature de l'auteur — implémentation de référence (docs/signature-auteur.md).
//
// Le serveur ne signe ni ne vérifie aucun message : c'est le travail des appareils, et
// c'est tout l'intérêt (un serveur qui pourrait signer pourrait aussi forger). Ce module
// sert à trois choses : contrôler la FORME de ce qu'un client publie, donner aux tests
// une seconde implémentation indépendante de WebCrypto, et produire le vecteur commun que
// les applications Android et Entreprise doivent retrouver à l'octet près.
import { createPrivateKey, createPublicKey, hkdfSync, sign, verify, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const PREFIXE_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
export const PREFIXE_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SEL = Buffer.from('comet-signature-v1', 'utf8');
const INFO = Buffer.from('comet/v1/sceau-cle-signature', 'utf8');
const AAD = Buffer.from('comet-cle-signature-v1', 'utf8');
export const ENTETE = 'comet-signature-v1';

const b64 = (b) => Buffer.from(b).toString('base64');
const deB64 = (s) => Buffer.from(String(s), 'base64');
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

// ── Contrôles de forme (côté serveur) ───────────────────────────────────────
export function cleSignatureValide(spkiB64) {
  if (typeof spkiB64 !== 'string' || spkiB64.length > 100 || !B64.test(spkiB64)) return false;
  const o = deB64(spkiB64);
  return o.length === 44 && o.subarray(0, 12).equals(PREFIXE_SPKI);
}

export function enveloppeSignatureValide(json) {
  if (typeof json !== 'string' || json.length > 400) return false;
  try {
    const e = JSON.parse(json);
    return e && e.v === 1 && typeof e.iv === 'string' && typeof e.data === 'string'
      && B64.test(e.iv) && B64.test(e.data) && deB64(e.iv).length === 12 && deB64(e.data).length === 48;
  } catch { return false; }
}

// ── Clés ────────────────────────────────────────────────────────────────────
// Matériau secret de la clé RSA : max(p,q) ‖ min(p,q), chacun gros-boutiste sans zéro de
// tête. PAS l'exposant privé d, qui n'est pas unique (φ ou λ) et que .NET recalcule.
const sansZeros = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); };
const comparer = (a, b) => (a.length !== b.length ? a.length - b.length : Buffer.compare(a, b));
export function materielPrive(rsaPrivateKey) {
  const j = rsaPrivateKey.export({ format: 'jwk' });
  const p = sansZeros(Buffer.from(j.p, 'base64url'));
  const q = sansZeros(Buffer.from(j.q, 'base64url'));
  return comparer(p, q) >= 0 ? Buffer.concat([p, q]) : Buffer.concat([q, p]);
}

export const cleSceau = (m) => Buffer.from(hkdfSync('sha256', m, SEL, INFO, 32));

export function paireDepuisGraine(graine) {
  const privee = createPrivateKey({ key: Buffer.concat([PREFIXE_PKCS8, Buffer.from(graine)]), format: 'der', type: 'pkcs8' });
  const publique = b64(createPublicKey(privee).export({ format: 'der', type: 'spki' }));
  return { privee, publique };
}

export function scellerGraine(graine, m, iv = randomBytes(12)) {
  const c = createCipheriv('aes-256-gcm', cleSceau(m), iv);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(Buffer.from(graine)), c.final(), c.getAuthTag()]);
  return JSON.stringify({ v: 1, iv: b64(iv), data: b64(data) });
}

export function ouvrirGraine(enveloppe, m) {
  const e = JSON.parse(enveloppe);
  const brut = deB64(e.data);
  const dc = createDecipheriv('aes-256-gcm', cleSceau(m), deB64(e.iv));
  dc.setAAD(AAD);
  dc.setAuthTag(brut.subarray(brut.length - 16));
  return Buffer.concat([dc.update(brut.subarray(0, brut.length - 16)), dc.final()]);
}

// ── Messages ────────────────────────────────────────────────────────────────
export function lecteursCanoniques(adresses) {
  const l = [...new Set(adresses.map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
  if (l.some((a) => a.includes(',') || a.includes('\n'))) throw new Error('adresse de lecteur invalide');
  return l.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const texteASigner = ({ lecteurs, date, contenu }) =>
  `${ENTETE}\n${lecteurs.join(',')}\n${date}\n${contenu}`;

// Rend le texte clair à chiffrer : l'objet d'origine au premier niveau (lu par les
// anciennes applications) et `signe`, qui porte le texte signé.
export function signerContenu(objet, { lecteurs, date, graine }) {
  const contenu = JSON.stringify(objet);
  const l = lecteursCanoniques(lecteurs);
  const { privee, publique } = paireDepuisGraine(graine);
  const sig = sign(null, Buffer.from(texteASigner({ lecteurs: l, date, contenu }), 'utf8'), privee);
  return JSON.stringify({ ...objet, signe: { v: 1, lecteurs: l, date, cle: publique, contenu, sig: b64(sig) } });
}

// Vérifie la signature seule (pas la confiance dans la clé : c'est l'affaire de l'appareil).
export function verifierSignature(signe) {
  try {
    if (!signe || signe.v !== 1 || !Array.isArray(signe.lecteurs) || typeof signe.date !== 'string'
      || typeof signe.contenu !== 'string' || !cleSignatureValide(signe.cle) || typeof signe.sig !== 'string') return false;
    const l = signe.lecteurs;
    if (l.some((a) => typeof a !== 'string' || a.includes(',') || a.includes('\n'))) return false;
    const cle = createPublicKey({ key: deB64(signe.cle), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(texteASigner({ lecteurs: l, date: signe.date, contenu: signe.contenu }), 'utf8'), cle, deB64(signe.sig));
  } catch { return false; }
}

// ── Certificat de la clé de chiffrement (docs/confidentialite-persistante.md §2) ──
// L'identité signe la clé RSA publique du compte. Un appareil qui a retenu l'identité
// d'un correspondant refuse alors une clé de chiffrement qu'elle n'a pas signée : le
// serveur ne peut plus substituer la sienne. Le serveur vérifie aussi, pour refuser
// d'enregistrer un certificat faux (il ne gagne rien à le faire : il ne peut pas signer).
export const ENTETE_CERTIFICAT = 'comet-cle-chiffrement-v1';
export const texteCertificat = (cleRsaSpkiB64) => `${ENTETE_CERTIFICAT}\n${cleRsaSpkiB64}`;

export function certifierCle(cleRsaSpkiB64, graine) {
  const { privee } = paireDepuisGraine(graine);
  return b64(sign(null, Buffer.from(texteCertificat(cleRsaSpkiB64), 'utf8'), privee));
}

/** Taille d'une clé publique X-Wing (X25519 + ML-KEM-768), en octets. */
export const TAILLE_CLE_PQ = 1216;
export const clePqValide = (c) => typeof c === 'string' && c.length < 2000 && B64.test(c) && deB64(c).length === TAILLE_CLE_PQ;

/** Certificat de la clé X-Wing : l'identité atteste qu'elle va avec CETTE clé RSA. */
export function verifierCertificatPQ(cleSignatureB64, cleRsaSpkiB64, clePqB64, certificatB64) {
  try {
    if (!cleSignatureValide(cleSignatureB64) || typeof cleRsaSpkiB64 !== 'string' || !cleRsaSpkiB64 || !clePqValide(clePqB64)) return false;
    if (typeof certificatB64 !== 'string' || certificatB64.length > 100 || !B64.test(certificatB64)) return false;
    const sig = deB64(certificatB64);
    if (sig.length !== 64) return false;
    const cle = createPublicKey({ key: deB64(cleSignatureB64), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(`crymios-cle-pq-v1\n${cleRsaSpkiB64}\n${clePqB64}`, 'utf8'), cle, sig);
  } catch { return false; }
}

export function verifierCertificat(cleSignatureB64, cleRsaSpkiB64, certificatB64) {
  try {
    if (!cleSignatureValide(cleSignatureB64) || typeof cleRsaSpkiB64 !== 'string' || !cleRsaSpkiB64) return false;
    if (typeof certificatB64 !== 'string' || certificatB64.length > 100 || !B64.test(certificatB64)) return false;
    const sig = deB64(certificatB64);
    if (sig.length !== 64) return false;
    const cle = createPublicKey({ key: deB64(cleSignatureB64), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(texteCertificat(cleRsaSpkiB64), 'utf8'), cle, sig);
  } catch { return false; }
}
