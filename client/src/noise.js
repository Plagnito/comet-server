// Protocole Noise — motif XX, suite Noise_XX_25519_AESGCM_SHA256 (spécification Noise,
// révision 34, https://noiseprotocol.org/noise.html).
//
// Pourquoi ce fichier existe : le canal entre un appareil et sa box maison
// (docs/box-maison.md, étape 2) doit être chiffré de bout en bout ET authentifié, alors
// qu'il passe par le serveur central. On n'invente pas de protocole : on implémente Noise
// tel qu'il est spécifié, et on le vérifie contre le vecteur officiel du projet cacophony
// (server/test/noise.test.js). Ce fichier n'a aucune dépendance : il tourne tel quel dans
// le navigateur et dans Node (WebCrypto), donc LA MÊME implémentation sert à l'appareil et
// à la box.
//
// Choix de la suite : X25519, AES-GCM et SHA-256 sont les trois primitives que WebCrypto
// offre partout (ChaCha20 n'y est pas), et qu'Android et .NET offrent aussi.

const subtle = globalThis.crypto.subtle;
const NOM = 'Noise_XX_25519_AESGCM_SHA256';
const DHLEN = 32;
const TAG = 16;
/** Taille maximale d'un message Noise (spécification §3). */
export const MESSAGE_MAX = 65535;

const te = new TextEncoder();
export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
export const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
export const deHex = (s) => new Uint8Array(s.match(/../g)?.map((x) => parseInt(x, 16)) || []);
// Par tranches : étaler plus de ~120 000 octets en arguments fait déborder la pile (vu sur la
// sauvegarde chez un proche, qui chiffre des messages entiers). Les clés, elles, sont courtes.
export const b64 = (u8) => { let t = ''; for (let i = 0; i < u8.length; i += 0x8000) t += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(t); };
export const deB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const sha256 = async (data) => new Uint8Array(await subtle.digest('SHA-256', data));
async function hmac(cle, data) {
  const k = await subtle.importKey('raw', cle, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}
/** HKDF de Noise (§4.3) : deux ou trois sorties de 32 octets. */
async function hkdf(ck, ikm, n) {
  const temp = await hmac(ck, ikm);
  const o1 = await hmac(temp, Uint8Array.of(1));
  const o2 = await hmac(temp, concat(o1, Uint8Array.of(2)));
  if (n === 2) return [o1, o2];
  return [o1, o2, await hmac(temp, concat(o2, Uint8Array.of(3)))];
}

// ── X25519 ────────────────────────────────────────────────────────────────
// WebCrypto ne sait pas importer une clé privée X25519 « brute » : on passe par PKCS#8
// (préfixe fixe de la RFC 8410), et on obtient la clé publique en calculant X25519(k, 9),
// 9 étant le point de base de la courbe.
const PREFIXE_PKCS8 = deHex('302e020100300506032b656e04220420');
const BASE = (() => { const u = new Uint8Array(32); u[0] = 9; return u; })();

const importerPublique = (brut) => subtle.importKey('raw', brut, { name: 'X25519' }, true, []);
async function dh(privee, publiqueBrute) {
  return new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: await importerPublique(publiqueBrute) }, privee, 256));
}

/** Paire X25519 à partir de 32 octets secrets (clé statique conservée, vecteurs de test). */
export async function importerPaire(secret32) {
  const privee = await subtle.importKey('pkcs8', concat(PREFIXE_PKCS8, secret32), { name: 'X25519' }, true, ['deriveBits']);
  return { privee, publique: await dh(privee, BASE) };
}

/** Nouvelle paire X25519. */
export async function genererPaire() {
  const k = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  return { privee: k.privateKey, publique: new Uint8Array(await subtle.exportKey('raw', k.publicKey)) };
}

/** Les 32 octets secrets d'une paire, pour la conserver (et la réimporter avec importerPaire). */
export async function exporterSecret(paire) {
  const p = new Uint8Array(await subtle.exportKey('pkcs8', paire.privee));
  return p.slice(p.length - 32);
}

// ── CipherState (§5.1) ─────────────────────────────────────────────────────
export class EtatChiffrement {
  constructor() { this.cle = null; this.n = 0n; }

  async poserCle(brut) {
    this.cle = brut ? await subtle.importKey('raw', brut, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']) : null;
    this.n = 0n;
  }

  // Nonce AES-GCM de Noise : 32 bits à zéro puis le compteur sur 64 bits, gros-boutiste.
  nonce() {
    if (this.n >= 0xffffffffffffffffn) throw new Error('noise : nonces épuisés');
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, this.n);
    return iv;
  }

  async chiffrer(ad, clair) {
    if (!this.cle) return clair;
    // Le nonce est réservé AVANT le premier `await` : deux chiffrements lancés en même
    // temps prendraient sinon le même, et réutiliser un nonce AES-GCM avec la même clé
    // détruit la confidentialité et l'authenticité.
    const iv = this.nonce();
    this.n += 1n;
    return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ad, tagLength: 128 }, this.cle, clair));
  }

  async dechiffrer(ad, chiffre) {
    if (!this.cle) return chiffre;
    // Le compteur n'avance que sur un succès (§5.1) : un message falsifié ne désynchronise rien.
    const c = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: this.nonce(), additionalData: ad, tagLength: 128 }, this.cle, chiffre));
    this.n += 1n;
    return c;
  }
}

// ── Poignée de main XX (§5.2, §5.3, §7.5) ──────────────────────────────────
//   -> e
//   <- e, ee, s, es
//   -> s, se
const MOTIF = [['e'], ['e', 'ee', 's', 'es'], ['s', 'se']];

export class PoigneeXX {
  /**
   * @param {object} o
   * @param {boolean} o.initiateur   l'appareil est l'initiateur, la box le répondeur
   * @param {{privee, publique}} o.statique   notre paire statique
   * @param {Uint8Array} [o.prologue]  lié au hash : les deux côtés doivent avoir le même
   * @param {{privee, publique}} [o.ephemere]  imposée seulement par les vecteurs de test
   */
  constructor({ initiateur, statique, prologue = new Uint8Array(0), ephemere = null }) {
    this.initiateur = initiateur;
    this.s = statique;
    this.eImpose = ephemere;
    this.prologue = prologue;
    this.e = null; this.re = null; this.rs = null;
    this.etape = 0;
    this.cs = new EtatChiffrement();
  }

  async initialiser() {
    const nom = te.encode(NOM);
    if (nom.length <= 32) { this.h = new Uint8Array(32); this.h.set(nom); } else this.h = await sha256(nom);
    this.ck = this.h;
    await this.melangerHash(this.prologue);
    this.pret = true;
  }

  async melangerHash(data) { this.h = await sha256(concat(this.h, data)); }
  async melangerCle(ikm) {
    const [ck, k] = await hkdf(this.ck, ikm, 2);
    this.ck = ck;
    await this.cs.poserCle(k);
  }
  async chiffrerEtHacher(clair) {
    const c = await this.cs.chiffrer(this.h, clair);
    await this.melangerHash(c);
    return c;
  }
  async dechiffrerEtHacher(chiffre) {
    const c = await this.cs.dechiffrer(this.h, chiffre);
    await this.melangerHash(chiffre);
    return c;
  }

  get termine() { return this.etape >= MOTIF.length; }
  /** À qui est-ce d'écrire ? Messages pairs : l'initiateur. */
  get aMoiDEcrire() { return (this.etape % 2 === 0) === this.initiateur; }

  async dhJeton(jeton) {
    // es : DH(e de l'initiateur, s du répondeur) ; se : l'inverse.
    if (jeton === 'ee') return dh(this.e.privee, this.re);
    if (jeton === 'es') return this.initiateur ? dh(this.e.privee, this.rs) : dh(this.s.privee, this.re);
    return this.initiateur ? dh(this.s.privee, this.re) : dh(this.e.privee, this.rs); // se
  }

  /** Écrit le prochain message de la poignée de main, avec sa charge utile. */
  async ecrire(charge = new Uint8Array(0)) {
    if (!this.pret) await this.initialiser();
    if (this.termine || !this.aMoiDEcrire) throw new Error('noise : ce n\'est pas à nous d\'écrire');
    const morceaux = [];
    for (const jeton of MOTIF[this.etape]) {
      if (jeton === 'e') {
        this.e = this.eImpose || await genererPaire();
        morceaux.push(this.e.publique);
        await this.melangerHash(this.e.publique);
      } else if (jeton === 's') {
        morceaux.push(await this.chiffrerEtHacher(this.s.publique));
      } else {
        await this.melangerCle(await this.dhJeton(jeton));
      }
    }
    morceaux.push(await this.chiffrerEtHacher(charge));
    this.etape += 1;
    const msg = concat(...morceaux);
    if (msg.length > MESSAGE_MAX) throw new Error('noise : message trop long');
    return msg;
  }

  /** Lit le prochain message de la poignée de main ; rend sa charge utile. */
  async lire(msg) {
    if (!this.pret) await this.initialiser();
    if (this.termine || this.aMoiDEcrire) throw new Error('noise : message inattendu');
    let i = 0;
    const prendre = (n) => {
      if (i + n > msg.length) throw new Error('noise : message tronqué');
      const p = msg.slice(i, i + n); i += n; return p;
    };
    for (const jeton of MOTIF[this.etape]) {
      if (jeton === 'e') {
        this.re = prendre(DHLEN);
        await this.melangerHash(this.re);
      } else if (jeton === 's') {
        this.rs = await this.dechiffrerEtHacher(prendre(this.cs.cle ? DHLEN + TAG : DHLEN));
      } else {
        await this.melangerCle(await this.dhJeton(jeton));
      }
    }
    const charge = await this.dechiffrerEtHacher(msg.slice(i));
    this.etape += 1;
    return charge;
  }

  /**
   * Fin de poignée de main (§5.2 Split) : deux états de chiffrement, un par sens.
   * `envoi` chiffre ce que NOUS envoyons, `reception` déchiffre ce que nous recevons.
   */
  async scinder() {
    if (!this.termine) throw new Error('noise : poignée de main inachevée');
    const [k1, k2] = await hkdf(this.ck, new Uint8Array(0), 2);
    const c1 = new EtatChiffrement(); await c1.poserCle(k1);
    const c2 = new EtatChiffrement(); await c2.poserCle(k2);
    return this.initiateur ? { envoi: c1, reception: c2 } : { envoi: c2, reception: c1 };
  }
}

// ── Canal applicatif au-dessus de Noise ─────────────────────────────────────
// Un message Noise est limité à 65 535 octets ; une liste de courrier dépasse vite.
// Chaque message applicatif est donc découpé en fragments, chacun chiffré à part, dont le
// premier octet en clair (DANS le chiffré) dit « la suite arrive » (0) ou « dernier » (1).
const FRAGMENT = MESSAGE_MAX - TAG - 1;

export class CanalNoise {
  constructor({ envoi, reception }) { this.envoi = envoi; this.reception = reception; this.morceaux = []; }

  /** Chiffre un message applicatif : rend la liste des trames à transmettre, dans l'ordre. */
  async sceller(octets) {
    const trames = [];
    let i = 0;
    do {
      const part = octets.slice(i, i + FRAGMENT);
      i += FRAGMENT;
      const dernier = i >= octets.length;
      trames.push(await this.envoi.chiffrer(new Uint8Array(0), concat(Uint8Array.of(dernier ? 1 : 0), part)));
    } while (i < octets.length);
    return trames;
  }

  /** Déchiffre une trame ; rend le message complet quand c'est le dernier fragment, sinon null. */
  async ouvrir(trame) {
    const clair = await this.reception.dechiffrer(new Uint8Array(0), trame);
    this.morceaux.push(clair.slice(1));
    if (clair[0] !== 1) {
      if (this.morceaux.length > 1024) throw new Error('noise : message applicatif trop long');
      return null;
    }
    const msg = concat(...this.morceaux);
    this.morceaux = [];
    return msg;
  }
}

// ── Ce qui lie le canal à l'identité du compte ─────────────────────────────
/** Prologue commun : deux implémentations qui ne parlent pas la même version échouent net. */
export const PROLOGUE = te.encode('comet-box/canal/1');

/**
 * Ce que l'appareil signe avec l'identité Ed25519 du compte pour prouver à la box qu'il
 * appartient à son propriétaire. Lié au hash de la poignée de main APRÈS le message 2 :
 * la signature ne vaut que pour CETTE session, et ne peut pas être rejouée ailleurs.
 */
export const texteAppareil = (h) => `comet-box/appareil/1\n${hex(h)}`;

/**
 * Ce que l'appareil signe pour certifier la clé d'une box, une fois que l'utilisateur a
 * vérifié le code affiché par la box. Le serveur conserve ce certificat sans pouvoir le
 * forger : les autres appareils du compte le vérifient avec la même identité.
 */
export const texteCertificatBox = (userId, cleBoxB64) => `comet-box/cle/1\n${userId}\n${cleBoxB64}`;

/**
 * Code de vérification affiché par la box ET par l'appareil. Il couvre la clé de la box et
 * la clé d'identité du propriétaire telles que CHACUN les voit : si le serveur a substitué
 * l'une ou l'autre, les deux codes diffèrent.
 */
export async function codeVerification(cleBoxBrute, cleIdentiteB64) {
  const d = await sha256(concat(te.encode('comet-box/code/1\n'), cleBoxBrute, te.encode(`\n${cleIdentiteB64}`)));
  const chiffres = [];
  for (let i = 0; i < 6; i++) chiffres.push(String(new DataView(d.buffer).getUint32(i * 4) % 100000).padStart(5, '0'));
  return chiffres.join(' ');
}
