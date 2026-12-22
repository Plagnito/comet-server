// Relais de courrier personnel (docs/domaine-personnel.md) : le côté de l'application.
//
// Le relais tourne dans le compte Cloudflare de la personne et chiffre le courrier de son
// domaine avec sa clé publique. Ici : fabriquer le code d'installation, signer les requêtes
// avec l'identité du compte, et ouvrir ce que le relais a scellé. Aucun serveur Crymios
// n'intervient : l'application parle directement au relais.
//
// L'autre moitié du format est dans relais-courrier/src/format.js.
import { certifierCle, unwrapKey } from './crypto.js';

const { subtle } = globalThis.crypto;
const te = new TextEncoder();
const td = new TextDecoder();
const VERSION = 'crymios-relais-v1';

const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (octets) => btoa(Array.from(new Uint8Array(octets), (o) => String.fromCharCode(o)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (octets) => Array.from(new Uint8Array(octets), (o) => o.toString(16).padStart(2, '0')).join('');

/**
 * Le code à coller dans Cloudflare. Il ne contient que des clés PUBLIQUES : le montrer ne
 * donne accès à rien. Le certificat permet au relais de refuser un code abîmé.
 */
export async function codeInstallation(cleRsaB64, identite) {
  const code = { rsa: cleRsaB64, sign: identite.publicKey, cert: await certifierCle(identite, cleRsaB64) };
  return `crymios1.${b64url(te.encode(JSON.stringify(code)))}`;
}

/** Ouvre un message relevé. Rend { de, vers, brut } (brut : le courriel complet, en octets). */
export async function ouvrirMessageRelais(message, octets, clePrivee) {
  const cle = await subtle.importKey('raw', ub64(await unwrapKey(message.cle, clePrivee)), 'AES-GCM', false, ['decrypt']);
  const ouvrir = (iv, partie, chiffre) => subtle.decrypt(
    { name: 'AES-GCM', iv: ub64(iv), additionalData: te.encode(`${VERSION}\n${message.id}\n${partie}`) }, cle, chiffre,
  );
  const enveloppe = JSON.parse(td.decode(await ouvrir(message.ivEnveloppe, 'enveloppe', ub64(message.enveloppe))));
  return { de: enveloppe.de, vers: enveloppe.vers, brut: new Uint8Array(await ouvrir(message.iv, 'message', octets)) };
}

export class ErreurRelais extends Error {
  constructor(statut, raison) { super(`Relais : ${raison}`); this.statut = statut; this.raison = raison; }
}

/** Un relais, vu par cet appareil. `identite` : { publicKey, privee } du compte. */
export function relaisCourrier({ url, identite, appareil, fetch: aller = globalThis.fetch.bind(globalThis) }) {
  const base = new URL(url);
  // Le courrier est scellé, mais qui le relève et quand ne regarde personne : jamais en clair.
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('Le relais doit être en https.');

  let ecart = 0; // horloge du relais moins celle de l'appareil, apprise au premier refus
  async function demander(methode, chemin, corps, reessai = false) {
    const u = new URL(chemin, base);
    const octets = corps === undefined ? new Uint8Array() : te.encode(JSON.stringify(corps));
    const instant = String(Date.now() + ecart);
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    const texte = [VERSION, methode, u.host, u.pathname + u.search, hex(await subtle.digest('SHA-256', octets)), instant, nonce].join('\n');
    const signature = await subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texte));
    const r = await aller(u, {
      method: methode,
      headers: { Authorization: `Crymios ${b64url(ub64(identite.publicKey))}.${instant}.${nonce}.${b64url(signature)}`, ...(corps === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: corps === undefined ? undefined : octets,
    });
    if (r.ok) return r;
    const e = await r.json().catch(() => ({}));
    // Un PC dont l'heure est fausse ne doit pas perdre son courrier pour autant.
    if (e.erreur === 'horloge' && !reessai && Number.isFinite(e.heure)) { ecart = e.heure - Date.now(); return demander(methode, chemin, corps, true); }
    throw new ErreurRelais(r.status, e.erreur || `http_${r.status}`);
  }
  // Un site quelconque qui répond « 200 » avec une page web n'est pas un relais.
  const lire = async (...a) => { const r = await demander(...a); try { return await r.json(); } catch { throw new ErreurRelais(404, 'http_404'); } };
  const segment = encodeURIComponent;

  return {
    etat: () => lire('GET', '/v1/etat'),
    inscrireAppareil: (nom) => lire('PUT', `/v1/appareils/${appareil}`, { nom }),
    oublierAppareil: (id) => lire('DELETE', `/v1/appareils/${segment(id)}`),
    lister: ({ apres = 0, limite = 50 } = {}) => lire('GET', `/v1/messages?appareil=${appareil}&apres=${apres}&limite=${limite}`),
    telecharger: async (id) => (await demander('GET', `/v1/messages/${segment(id)}`)).arrayBuffer(),
    /** Seulement une fois le message écrit ET relu sur l'appareil : le relais peut l'effacer aussitôt. */
    accuser: (ids) => lire('POST', '/v1/accuses', { appareil, ids }),
    ajouterCompte: (code, nom) => lire('POST', '/v1/comptes', { code, nom }),
    retirerCompte: (id) => lire('DELETE', `/v1/comptes/${segment(id)}`),
    donnerAdresse: (adresse, compte) => lire('PUT', `/v1/adresses/${segment(adresse)}`, { compte }),
    retirerAdresse: (adresse) => lire('DELETE', `/v1/adresses/${segment(adresse)}`),
  };
}
