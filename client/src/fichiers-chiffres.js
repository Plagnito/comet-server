// Espace de fichiers chiffré de bout en bout (docs/stockage-et-fichiers.md, lot 2).
//
// Chaque dossier et chaque fichier a sa clé AES-256, tirée ICI. Elle est enveloppée :
//   - à la racine, pour la clé publique de son propriétaire (RSA-OAEP ou X-Wing) ;
//   - dans un dossier, par la clé de ce dossier (AES-GCM, préfixe « d1: ») ;
//   - pour un partage, pour la clé publique du membre.
// Ouvrir un dossier donne donc tout ce qu'il contient, et partager un dossier, c'est donner
// sa clé. Le nom et le type sont scellés sous la clé du nœud ; le contenu, sous une clé
// dérivée pour CHAQUE version (HKDF, sel tiré à chaque envoi), par tranches de 4 Mo
// authentifiées une à une : une tranche retirée, ajoutée, déplacée ou coupée est refusée.
import { api, getToken } from './api.js';
import { wrapKeyFor, unwrapKey, noterClesPQ, verifierCertificat } from './crypto.js';
import { verifierDestinatairesFederes } from './federation.js';
import { retenirMienne, verifierMiennes } from './cles-retenues.js';
import { signerPartage } from './partages-signes.js'; // import croisé : seulement appelé, jamais au chargement
import { apercuValide, familleDe, fabriquerMiniature, metaAvecApercu } from './fichiers-apercu.js';
import { tr, trServeur } from './i18n.js';

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();
const b64 = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const ub64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));

export const TRANCHE = 4 * 1024 * 1024;
const TAG = 16;
const PREFIXE_DOSSIER = 'd1:';
const AAD_CLE = te.encode('crymios-fichiers-cle-v1');
const AAD_META = te.encode('crymios-fichiers-meta-v1');
const INFO_CONTENU = te.encode('crymios-fichiers-contenu-v1');

export const nouvelleCle = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
const aes = (cle, usages) => subtle.importKey('raw', cle, 'AES-GCM', false, usages);

// ── Clés ─────────────────────────────────────────────────────────────────────

/** Enveloppe la clé d'un nœud sous celle de son dossier. */
export async function envelopperSousDossier(cle, cleDossier) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_CLE }, await aes(cleDossier, ['encrypt']), cle));
  const tout = new Uint8Array(12 + ct.length); tout.set(iv); tout.set(ct, 12);
  return PREFIXE_DOSSIER + b64(tout);
}

/** Enveloppe la clé d'un nœud pour un compte (soi à la racine, un membre pour un partage). */
export const envelopperPourCompte = (cle, publicKey) => wrapKeyFor(b64(cle), publicKey);

/** Ouvre une clé de nœud : sous la clé de son dossier, ou avec la clé privée du compte. */
export async function ouvrirCle(enveloppe, { cleDossier = null, privateKey = null } = {}) {
  if (typeof enveloppe === 'string' && enveloppe.startsWith(PREFIXE_DOSSIER)) {
    if (!cleDossier) throw new Error(tr("Clé du dossier absente"));
    const tout = ub64(enveloppe.slice(PREFIXE_DOSSIER.length));
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: tout.subarray(0, 12), additionalData: AAD_CLE },
      await aes(cleDossier, ['decrypt']), tout.subarray(12)));
  }
  if (!privateKey) throw new Error(tr("Clé privée absente : reconnectez-vous"));
  return ub64(await unwrapKey(enveloppe, privateKey));
}

// ── Nom et type ──────────────────────────────────────────────────────────────

export async function scellerMeta(meta, cle) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_META }, await aes(cle, ['encrypt']), te.encode(JSON.stringify(meta)));
  return { meta: b64(ct), metaIv: b64(iv) };
}

export async function ouvrirMeta({ meta, metaIv }, cle) {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(metaIv), additionalData: AAD_META }, await aes(cle, ['decrypt']), ub64(meta));
  return JSON.parse(td.decode(pt));
}

// ── Contenu ──────────────────────────────────────────────────────────────────

async function cleContenu(cle, sel, usages) {
  const base = await subtle.importKey('raw', cle, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: sel, info: INFO_CONTENU }, base, { name: 'AES-GCM', length: 256 }, false, usages);
}
// Une clé par version : un compteur suffit comme vecteur d'initialisation.
function ivTranche(i) { const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(8, i); return iv; }
const aadTranche = (i, finale) => te.encode(`crymios-fichier-v1|${i}|${finale ? 1 : 0}`);

const TRANCHE_MAX = 16 * 1024 * 1024;
/**
 * Les paramètres de chiffrement gardés avec une version, tels qu'un serveur les rend : vérifiés
 * avant tout usage. Une taille de tranche absurde ferait lire un fichier comme vide, ou garder
 * sans fin ce qui arrive.
 */
function parametres(c) {
  if (c?.v !== 1) throw new Error(tr("Format de fichier chiffré inconnu"));
  let sel = null;
  try { sel = typeof c.sel === 'string' ? ub64(c.sel) : null; } catch {}
  if (sel?.length !== 16 || !Number.isSafeInteger(c.tranche) || c.tranche < 1 || c.tranche > TRANCHE_MAX) {
    throw Object.assign(new Error(tr("Fichier altéré ou incomplet : il ne peut pas être ouvert")), { fatale: true });
  }
  return { sel, tranche: c.tranche, pleine: c.tranche + TAG };
}

/** Taille du contenu chiffré d'un fichier de `octets` octets (une tranche au moins, même vide). */
export const tailleChiffree = (octets, tranche = TRANCHE) => Math.max(1, Math.ceil(octets / tranche)) * TAG + octets;

/** Chiffre les tranches [debut, fin) d'un fichier ; rend un Blob du chiffré. */
async function chiffrerTranches(blob, k, tranche, debut, fin) {
  const n = Math.max(1, Math.ceil(blob.size / tranche));
  const morceaux = [];
  for (let i = debut; i < Math.min(fin, n); i++) {
    const clair = await blob.slice(i * tranche, Math.min(blob.size, (i + 1) * tranche)).arrayBuffer();
    morceaux.push(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: ivTranche(i), additionalData: aadTranche(i, i === n - 1) }, k, clair)));
  }
  return new Blob(morceaux, { type: 'application/octet-stream' });
}

/**
 * Chiffre un fichier (Blob, File ou ArrayBuffer) tranche par tranche.
 * Rend le corps à envoyer et les paramètres que le serveur garde avec la version.
 */
export async function chiffrerContenu(source, cle, { tranche = TRANCHE } = {}) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  const sel = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const k = await cleContenu(cle, sel, ['encrypt']);
  return { corps: await chiffrerTranches(blob, k, tranche, 0, Infinity), chiffrement: { v: 1, sel: b64(sel), tranche } };
}

/**
 * Déchiffre un contenu reçu (flux, Blob ou ArrayBuffer) au fil de l'eau. Rend un Blob du
 * clair. Lève si une tranche manque, est en trop, déplacée ou modifiée.
 */
export async function dechiffrerContenu(source, cle, chiffrement, { type = 'application/octet-stream' } = {}) {
  const { sel, pleine } = parametres(chiffrement);
  const k = await cleContenu(cle, sel, ['decrypt']);
  const flux = source instanceof ReadableStream ? source : (source instanceof Blob ? source : new Blob([source])).stream();
  const lecteur = flux.getReader();
  let tampon = new Uint8Array(0);
  let i = 0;
  const parts = [];
  const ouvrir = async (octets, finale) => {
    try {
      parts.push(new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ivTranche(i), additionalData: aadTranche(i, finale) }, k, octets)));
    } catch { throw new Error(tr("Fichier altéré ou incomplet : il ne peut pas être ouvert")); }
    i += 1;
  };
  for (;;) {
    const { value, done } = await lecteur.read();
    if (value?.length) { const t = new Uint8Array(tampon.length + value.length); t.set(tampon); t.set(value, tampon.length); tampon = t; }
    // Une tranche n'est « non finale » que si quelque chose la suit.
    while (tampon.length > pleine) { await ouvrir(tampon.subarray(0, pleine), false); tampon = tampon.slice(pleine); }
    if (done) break;
  }
  if (tampon.length < TAG) throw new Error(tr("Fichier altéré ou incomplet : il ne peut pas être ouvert"));
  await ouvrir(tampon, true);
  return new Blob(parts, { type });
}

// ── Nœuds ────────────────────────────────────────────────────────────────────

/**
 * Ouvre une liste de nœuds rendue par le serveur. `cleDossier` pour ceux d'un dossier ouvert,
 * `privateKey` pour ceux de sa racine (dont la clé est comparée à celle retenue ici) ; `partages` pour
 * ceux des autres, que vérifie `ouvrirPartages` (partages-signes.js). Ajoute { cleBrute, nom, mime } ; un nœud
 * qu'on ne sait pas ouvrir est rendu avec `illisible: true`.
 */
export async function ouvrirNoeuds(noeuds, { cleDossier = null, privateKey = null, partages = false } = {}) {
  const ouverts = await Promise.all((noeuds || []).map(async (n) => {
    let cleBrute;
    try {
      // Dans un dossier, seule sa clé ouvre : une clé enveloppée pour mon compte y serait celle d'un serveur.
      cleBrute = await ouvrirCle(n.cle, { cleDossier, privateKey: cleDossier ? null : privateKey });
      const m = await ouvrirMeta(n, cleBrute);
      return { ...n, cleBrute, nom: String(m.nom || tr("Sans nom")), mime: String(m.mime || ''), apercu: apercuValide(m.apercu) ? m.apercu : null };
    } catch {
      // La clé s'ouvre, pas le nom (abîmé par qui pouvait renommer) : le contenu est intact, et un
      // nouveau nom répare.
      if (cleBrute) return { ...n, cleBrute, nom: tr("Nom illisible"), nomIllisible: true, mime: '', apercu: null };
      return { ...n, cleBrute: null, nom: tr("Élément illisible"), mime: '', illisible: true };
    }
  }));
  return cleDossier || partages ? ouverts : verifierMiennes(ouverts);
}

/** Ouvre la clé d'un nœud de la corbeille en descendant la chaîne de ses dossiers. */
export async function ouvrirDepuisChaine(n, privateKey) {
  let cle = null;
  for (const d of [...(n.chaine || []), n]) cle = await ouvrirCle(d.cle, { cleDossier: cle, privateKey });
  return cle;
}

// La clé à poser sur un nouveau nœud : sous son dossier, ou pour soi à la racine.
const envelopperPour = (cle, { dossier, moi }) => (dossier ? envelopperSousDossier(cle, dossier.cleBrute) : envelopperPourCompte(cle, moi.publicKey));

/**
 * Un autre serveur nous demande de ralentir (beaucoup de fichiers d'un coup) : attendre et
 * recommencer, au lieu de laisser tomber un fichier au milieu du lot.
 */
async function patiemment(faire, patience = 120_000) {
  const debut = Date.now();
  for (let pause = 2000; ; pause = Math.min(pause * 2, 15_000)) {
    try { return await faire(); } catch (e) {
      if ((e.data?.code || e.code) !== 'debit' || Date.now() - debut + pause > patience) throw e;
      await attendre(pause);
    }
  }
}

/** Crée un dossier (`dossier` : le dossier ouvert, avec sa cleBrute ; null à la racine). */
export async function creerDossier(nom, { dossier = null, moi }) {
  const cle = nouvelleCle();
  const corps = { type: 'dossier', parent: dossier?.id || null, cle: await envelopperPour(cle, { dossier, moi }), ...(await scellerMeta({ nom }, cle)) };
  const { noeud } = await patiemment(() => api.post(`${racineDe(dossier)}/noeuds`, corps));
  if (!dossier) await retenirMienne(noeud.id, cle);
  return { ...noeud, cleBrute: cle, nom, mime: '' };
}

// ── Envoyer : par paquets, et reprendre ──────────────────────────────────────
// Le contenu part en paquets de quelques tranches, chiffrés au fur et à mesure (le fichier
// n'est jamais tenu entier en mémoire). Le serveur confirme la position atteinte ; après une
// coupure, l'appareil repart de là. Le chiffré est le même à chaque essai (même clé, même
// sel, même compteur) : reprendre, c'est rechiffrer les tranches qui manquent.
//
// Pour qu'un fichier redéposé après un rechargement retrouve son envoi, l'envoi porte une
// EMPREINTE (nom, taille, date de modification) scellée sous la clé du fichier : le serveur la
// garde sans pouvoir la lire.

/** Tranches par paquet : ~16 Mo, assez pour aller vite, assez peu pour reprendre sans perte. */
export const TRANCHES_PAR_PAQUET = 4;
/** Sans progrès pendant ce délai, l'envoi s'arrête (il reste repris en redéposant le fichier). */
const PATIENCE_MS = 10 * 60_000;
const AAD_EMPREINTE = te.encode('crymios-fichiers-envoi-v1');
const attendre = (ms) => new Promise((ok) => setTimeout(ok, ms));
const empreinteDe = (f) => ({ nom: String(f?.name || ''), taille: Number(f?.size || 0), modifie: Number(f?.lastModified || 0) });

/**
 * L'empreinte porte aussi le sel et la taille de tranche. Ce sont EUX qui servent à la reprise,
 * jamais ceux que le serveur rend : le sel d'une ancienne version, avec la même clé et le même
 * compteur, lui ferait retrouver le nouveau contenu à partir de l'ancien.
 */
async function scellerEmpreinte(fichier, cle, { sel, tranche }) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD_EMPREINTE }, await aes(cle, ['encrypt']), te.encode(JSON.stringify({ ...empreinteDe(fichier), sel, tranche })));
  return { empreinte: b64(ct), empreinteIv: b64(iv) };
}
async function ouvrirEmpreinte(envoi, cle) {
  if (!envoi?.empreinte || !envoi?.empreinteIv) return null;
  try {
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: ub64(envoi.empreinteIv), additionalData: AAD_EMPREINTE }, await aes(cle, ['decrypt']), ub64(envoi.empreinte));
    return JSON.parse(td.decode(pt));
  } catch { return null; }
}
// Sans sel scellé (envoi ouvert par une version antérieure), on ne reprend pas : on recommence.
const memeFichier = (e, f) => !!e?.sel && e.nom === f.nom && e.taille === f.taille && e.modifie === f.modifie;

const erreurHttp = (json, status) => Object.assign(new Error(trServeur(json?.error) || tr("Erreur {status}", { status })), {
  status, code: json?.code, recu: json?.recu, versionActuelle: json?.versionActuelle, par: json?.par || null,
});
// Ce qui vaut la peine d'un nouvel essai : réseau coupé, serveur qui redémarre, délai.
// Un échange suspendu entre les deux serveurs (clé changée, blocage) attend un administrateur.
const SUSPENDU = ['cle_changee', 'bloque'];
const passagere = (e) => !SUSPENDU.includes(e.code) && (!e.status || e.code === 'occupe' || [400, 408, 429, 500, 502, 503, 504].includes(e.status) && e.code !== 'position');

// Un élément d'un autre serveur passe par le nôtre, qui le relaie (docs/stockage-et-fichiers.md, L8 et L9).
const racineDe = (noeud) => (noeud?.distant ? `/fichiers/distants/${encodeURIComponent(noeud.distant.domaine)}` : '/fichiers');
/** Le chemin d'API d'un nœud, d'ici ou d'un autre serveur. */
export const cheminNoeud = (noeud) => `${racineDe(noeud)}/noeuds/${encodeURIComponent(noeud.id)}`;
const cheminEnvoi = (noeud, id) => `${racineDe(noeud)}/envois/${encodeURIComponent(id)}`;

async function appelEnvoi(chemin, { method = 'GET', headers = {}, body } = {}) {
  const r = await fetch(`/api${chemin}`, { method, headers: { Authorization: `Bearer ${getToken()}`, ...headers }, body, cache: 'no-store' });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw erreurHttp(json, r.status);
  return { status: r.status, json };
}

/**
 * Envoie le contenu chiffré d'un fichier : une nouvelle version. `reprise` : un envoi inachevé
 * de CE fichier (rendu par listerEnvois), à poursuivre au lieu d'en ouvrir un nouveau.
 * `surProgres(octetsChiffresConfirmes, total)`.
 * `versionBase` : la version qu'on remplace (0 : aucune). Si une autre l'a remplacée entre-temps,
 * lève une erreur `code: 'conflit'` ({ versionActuelle, par, reprise }) sans rien recouvrir ; avec
 * `reprise`, dit au serveur que la nouvelle version a été vue et qu'on envoie quand même.
 */
export async function envoyerContenu(noeud, source, { reprise = null, versionBase, surProgres = () => {}, tranche = TRANCHE, patience = PATIENCE_MS, pause: pauseMin = 1000 } = {}) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  let envoi = reprise;
  let chiffrement; // toujours celui que CET appareil a tiré (voir scellerEmpreinte)
  if (reprise) {
    const o = await ouvrirEmpreinte(reprise, noeud.cleBrute);
    if (!o?.sel) throw new Error(tr("Ce fichier ne correspond pas à l’envoi à reprendre."));
    chiffrement = { v: 1, sel: o.sel, tranche: o.tranche };
  } else {
    chiffrement = { v: 1, sel: b64(globalThis.crypto.getRandomValues(new Uint8Array(16))), tranche };
    const empreinte = await scellerEmpreinte(blob, noeud.cleBrute, chiffrement);
    const corps = { taille: tailleChiffree(blob.size, tranche), chiffrement, versionBase, ...empreinte };
    envoi = (await patiemment(() => api.post(`${cheminNoeud(noeud)}/envois`, corps)).catch((e) => {
      throw Object.assign(e, { code: e.data?.code, versionActuelle: e.data?.versionActuelle, par: e.data?.par || null });
    })).envoi;
    envoi = { ...envoi, ...empreinte };
  }
  const { sel, pleine } = parametres(chiffrement);
  const total = tailleChiffree(blob.size, chiffrement.tranche);
  if (envoi.taille !== total || envoi.chiffrement?.sel !== chiffrement.sel || envoi.chiffrement?.tranche !== chiffrement.tranche) {
    throw new Error(tr("Ce fichier ne correspond pas à l’envoi à reprendre."));
  }
  const k = await cleContenu(noeud.cleBrute, sel, ['encrypt']);
  let recu = envoi.recu;
  let loin = recu;         // le plus loin que le serveur soit allé : lui seul compte comme un progrès
  let calme = Date.now(); // dernier progrès
  let pause = pauseMin;
  surProgres(recu, envoi.taille);
  for (;;) {
    // Un numéro de tranche hors du fichier ferait reboucler le compteur du chiffrement.
    if (!Number.isSafeInteger(recu) || recu < 0 || recu >= total || recu % pleine !== 0) throw new Error(tr("Position d’envoi incohérente : recommencez l’envoi."));
    const i = recu / pleine;
    try {
      const corps = await chiffrerTranches(blob, k, chiffrement.tranche, i, i + TRANCHES_PAR_PAQUET);
      const { status, json } = await appelEnvoi(cheminEnvoi(noeud, envoi.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Debut': String(recu), ...(reprise && versionBase !== undefined ? { 'X-Version-Base': String(versionBase) } : {}) },
        body: corps,
      });
      if (status === 201) { surProgres(total, total); return { ...json, envoi: envoi.id }; }
      recu = json.recu;
      if (!(recu > loin)) throw Object.assign(new Error(tr("L’envoi n’avance plus : réessayez plus tard.")), { status: 503 });
      loin = recu; calme = Date.now(); pause = pauseMin;
      surProgres(recu, envoi.taille);
    } catch (e) {
      // Quelqu'un a envoyé une autre version : à la personne de décider, tout est gardé.
      if (e.code === 'conflit') throw Object.assign(e, { envoi: envoi.id, reprise: { ...envoi, recu }, reprenable: true });
      // Le serveur a une autre position (un paquet arrivé alors que la réponse s'est perdue) :
      // repartir de la sienne, sans attendre si elle avance.
      const position = e.status === 409 && e.code !== 'occupe' && Number.isSafeInteger(e.recu);
      if (position && e.recu > loin) { recu = e.recu; loin = recu; calme = Date.now(); continue; }
      if (!(passagere(e) || position) || Date.now() - calme >= patience) throw Object.assign(e, { envoi: envoi.id, reprenable: passagere(e) || position });
      await attendre(pause); pause = Math.min(pause * 2, 30_000);
      // Où en est le serveur ? (S'il ne répond pas, on réessaie au tour suivant.)
      try { recu = (await appelEnvoi(cheminEnvoi(noeud, envoi.id))).json.envoi.recu; } catch (e2) {
        if (e2.status === 404) throw Object.assign(e2, { envoi: envoi.id, reprenable: false });
      }
    }
  }
}

/** Mes envois inachevés dans `dossier` (ouvert, avec sa cleBrute ; null pour la racine), ouverts. */
export async function listerEnvois({ dossier = null, privateKey = null } = {}) {
  let r;
  try { r = await api.get(`${racineDe(dossier)}/envois${dossier ? `?dossier=${encodeURIComponent(dossier.id)}` : ''}`); } catch { return []; }
  const ouverts = await ouvrirNoeuds((r.envois || []).map((e) => e.noeud), { cleDossier: dossier?.cleBrute || null, privateKey });
  return Promise.all((r.envois || []).map(async (e, i) => {
    const noeud = ouverts[i];
    return { ...e, noeud, origine: noeud.cleBrute ? await ouvrirEmpreinte(e, noeud.cleBrute) : null };
  }));
}

/** Abandonne un envoi inachevé (place rendue). Le fichier resté sans contenu est retiré. */
export async function abandonnerEnvoi(envoi) {
  await api.del(cheminEnvoi(envoi.noeud, envoi.id));
  if (envoi.noeud && !envoi.noeud.versionId) await api.del(`${cheminNoeud(envoi.noeud)}/vide`).catch(() => {});
}

/**
 * Remplace le contenu d'un fichier (à soi, partagé ici, ou d'un autre serveur) : une version de
 * plus, sous le même nom. Un envoi interrompu du même fichier est repris. Si quelqu'un l'a modifié
 * depuis qu'on l'a sous les yeux, `confirmer({ par })` décide ; refuser n'envoie rien (rend null).
 */
export async function remplacerContenu(noeud, fichier, { confirmer = () => false, surProgres, ...options } = {}) {
  const origine = empreinteDe(fichier);
  let reprise = null;
  for (const e of (await api.get(`${cheminNoeud(noeud)}/envois`)).envois || []) {
    if (memeFichier(await ouvrirEmpreinte(e, noeud.cleBrute), origine)) reprise = e;
  }
  const repris = !!reprise;
  // Un envoi repris garde la version d'où il était parti ; on n'en change qu'après un « oui ».
  let versionBase = reprise ? undefined : (noeud.versionId || 0);
  let r;
  for (;;) {
    try { r = await envoyerContenu(noeud, fichier, { ...options, reprise, versionBase, surProgres }); break; } catch (e) {
      if (e.code !== 'conflit') throw e;
      if (!(await confirmer({ par: e.par }))) {
        if (e.envoi) await api.del(cheminEnvoi(noeud, e.envoi)).catch(() => {});
        return null;
      }
      reprise = e.reprise || null; versionBase = e.versionActuelle;
    }
  }
  // Le type et la miniature suivent le nouveau contenu ; le nom reste. Au mieux : un renommage
  // simultané garde la main, le contenu est déjà en place.
  const mime = fichier.type || noeud.mime || '';
  const miniature = familleDe({ nom: noeud.nom, mime }) === 'image' && fichier.size <= 40e6 ? await fabriquerMiniature(fichier).catch(() => null) : null;
  if (mime !== (noeud.mime || '') || miniature || noeud.apercu) {
    const { scelle } = await metaAvecApercu({ nom: noeud.nom, mime }, miniature, (m) => scellerMeta(m, noeud.cleBrute));
    await api.patch(cheminNoeud(noeud), { ...scelle, base: noeud.metaIv }).catch(() => {});
  }
  return { versionId: r.versionId, taille: r.taille, repris };
}

/**
 * Crée un fichier et envoie son contenu. Si un envoi inachevé de ce même fichier (même nom,
 * taille et date) attend dans ce dossier, il est repris au lieu d'être recommencé.
 * Une coupure qui dure laisse l'envoi en attente (redéposer le fichier le reprend) ; un refus
 * net (quota, droits) retire le fichier vide. `enAttente` : la liste rendue par listerEnvois, si on
 * l'a déjà (un lot de fichiers ne la redemande pas pour chacun).
 */
export async function televerser(fichier, { dossier = null, moi, privateKey = null, surProgres, enAttente: connus = null, ...options } = {}) {
  const origine = empreinteDe(fichier);
  const enAttente = (connus || await listerEnvois({ dossier, privateKey })).find((e) => memeFichier(e.origine, origine) && e.noeud?.cleBrute
    && !e.noeud.versionId); // un remplacement interrompu vise un AUTRE fichier, qui a déjà un contenu
  if (enAttente) {
    const r = await envoyerContenu(enAttente.noeud, fichier, { ...options, reprise: enAttente, surProgres });
    return { ...enAttente.noeud, taille: r.taille, versionId: r.versionId, repris: true };
  }
  const cle = nouvelleCle();
  // Une image emporte sa miniature, scellée avec son nom : la grille la montre sans rien
  // télécharger. Elle ne part que si elle tient dans la limite du serveur.
  const base = { nom: fichier.name || 'fichier', mime: fichier.type || '' };
  const miniature = familleDe(base) === 'image' && fichier.size <= 40e6 ? await fabriquerMiniature(fichier).catch(() => null) : null;
  const { meta, scelle } = await metaAvecApercu(base, miniature, (m) => scellerMeta(m, cle));
  const corps = { type: 'fichier', parent: dossier?.id || null, cle: await envelopperPour(cle, { dossier, moi }), ...scelle };
  const { noeud } = await patiemment(() => api.post(`${racineDe(dossier)}/noeuds`, corps));
  if (!dossier) await retenirMienne(noeud.id, cle);
  const ouvert = { ...noeud, cleBrute: cle, nom: meta.nom, mime: meta.mime, apercu: meta.apercu || null };
  try {
    const r = await envoyerContenu(ouvert, fichier, { ...options, surProgres });
    return { ...ouvert, taille: r.taille, versionId: r.versionId };
  } catch (e) {
    if (e.reprenable) throw e; // l'envoi attend : le fichier le reprendra
    // Un fichier vide qui traîne serait trompeur : on le jette (le ménage du serveur le ferait demain).
    if (e.envoi) await api.del(cheminEnvoi(ouvert, e.envoi)).catch(() => {}); // peut avoir déjà disparu
    await api.del(`${cheminNoeud(ouvert)}/vide`).catch(() => {});
    throw e;
  }
}

// ── Lire : en flux, et reprendre ─────────────────────────────────────────────
// Le contenu est déchiffré tranche par tranche et passé à un « écrivain » au fil de l'eau :
// écrit sur le disque, il n'est jamais tenu entier en mémoire. Une coupure reprend à la
// tranche où l'on s'était arrêté (requête par plage). La dernière tranche est reconnue à la
// taille totale : si un serveur mentait sur cette taille, la tranche ne s'ouvrirait pas.

/**
 * Lit et déchiffre en flux. `ouvrir(debut)` rend une réponse fetch à la requête par plage
 * `bytes=<debut>-` (206 attendu ; un 200 n'est admis que depuis 0) ; `ecrire(octets)` reçoit le
 * clair, tranche par tranche, dans l'ordre.
 */
export async function lireEnFlux({ ouvrir, cle, ecrire, surProgres = () => {}, essais = 6, pause = 1000 }) {
  const alteree = () => Object.assign(new Error(tr("Fichier altéré ou incomplet : il ne peut pas être ouvert")), { fatale: true });
  const premiere = await ouvrir(0);
  let chiffrement = null;
  try { chiffrement = JSON.parse(premiere.headers.get('X-Chiffrement') || 'null'); } catch {}
  const { sel, pleine } = parametres(chiffrement);
  // La taille totale dit où est la dernière tranche : celle de Content-Range (206), sinon la
  // longueur d'une réponse entière.
  const plage = /^bytes 0-\d+\/(\d+)$/.exec(premiere.headers.get('Content-Range') || '');
  const total = Number(plage ? plage[1] : premiere.headers.get('Content-Length'));
  const k = await cleContenu(cle, sel, ['decrypt']);
  if (!Number.isSafeInteger(total) || total < TAG || (total % pleine && total % pleine < TAG)) throw alteree();
  const n = Math.ceil(total / pleine);
  let i = 0; let reponse = premiere; let restants = essais;
  surProgres(0, total);
  while (i < n) {
    const lecteur = reponse.body.getReader();
    const morceaux = []; let enMain = 0;
    try {
      for (;;) {
        const { value, done } = await lecteur.read();
        if (value?.length) { morceaux.push(value); enMain += value.length; }
        // Ouvrir chaque tranche complète ; la dernière à sa taille exacte.
        while (i < n) {
          const attendu = i === n - 1 ? total - i * pleine : pleine;
          if (enMain < attendu) break;
          const bloc = new Uint8Array(enMain);
          let o = 0; for (const m of morceaux) { bloc.set(m, o); o += m.length; }
          morceaux.length = 0;
          let clair;
          try {
            clair = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: ivTranche(i), additionalData: aadTranche(i, i === n - 1) }, k, bloc.subarray(0, attendu)));
          } catch { throw alteree(); }
          await ecrire(clair);
          if (enMain > attendu) morceaux.push(bloc.subarray(attendu));
          enMain -= attendu; i += 1; restants = essais;
          surProgres(Math.min(total, i * pleine), total);
        }
        if (done || i >= n) break; // tout est ouvert : ne pas garder ce qui suivrait
      }
      if (i < n) throw new Error(tr("Téléchargement interrompu"));
      if (enMain) throw alteree();
      lecteur.cancel().catch(() => {});
    } catch (e) {
      lecteur.cancel().catch(() => {}); // un flux en erreur rejette aussi son annulation
      if (e.fatale || restants <= 0) throw e;
      restants -= 1;
      await attendre(pause * 2 ** (essais - restants - 1));
      // Reprendre à la tranche en cours, sur la MÊME version.
      try {
        reponse = await ouvrir(i * pleine);
        const debut = Number((/^bytes (\d+)-\d+\/(\d+)$/.exec(reponse.headers.get('Content-Range') || '') || [])[1]);
        if (reponse.status !== 206 || debut !== i * pleine || reponse.headers.get('X-Chiffrement') !== premiere.headers.get('X-Chiffrement')) {
          throw Object.assign(new Error(tr("Le fichier a changé pendant le téléchargement : recommencez.")), { fatale: true });
        }
      } catch (e2) {
        if (e2.fatale || (e2.status && ![408, 429, 500, 502, 503, 504].includes(e2.status))) throw e2;
        reponse = { body: new ReadableStream({ start(c) { c.error(e2); } }) };
      }
    }
  }
}

async function reponseOk(r) {
  if (r.ok) return r;
  const json = await r.json().catch(() => ({}));
  throw erreurHttp(json, r.status);
}

/** Lit en flux une version (la courante par défaut), épinglée pour toute la lecture. */
export async function lireContenuEnFlux(noeud, { version = null, ecrire, surProgres, ...options } = {}) {
  let epinglee = version;
  const ouvrir = async (debut) => {
    const q = epinglee ? `?version=${encodeURIComponent(epinglee)}` : '';
    const chemin = noeud.distant
      ? `/api/fichiers/distants/${encodeURIComponent(noeud.distant.domaine)}/contenu/${encodeURIComponent(noeud.id)}`
      : `/api/fichiers/noeuds/${encodeURIComponent(noeud.id)}/contenu`;
    const r = await patiemment(async () => reponseOk(await fetch(`${chemin}${q}`, {
      headers: { Authorization: `Bearer ${getToken()}`, Range: `bytes=${debut}-` }, cache: 'no-store',
    })));
    epinglee = epinglee || r.headers.get('X-Version');
    return r;
  };
  return lireEnFlux({ ...options, ouvrir, cle: noeud.cleBrute, ecrire, surProgres });
}

/** Télécharge et déchiffre une version (la courante par défaut). Rend un Blob. */
export async function lireContenu(noeud, { version = null, ...options } = {}) {
  const parts = [];
  await lireContenuEnFlux(noeud, { ...options, version, ecrire: (o) => { parts.push(o); } });
  return new Blob(parts, { type: noeud.mime || 'application/octet-stream' });
}

/** Renomme. Si quelqu'un a renommé depuis, le serveur le dit (`conflit_nom`) au lieu de recouvrir. */
export async function renommer(noeud, nom) {
  // La miniature reste avec le fichier (si le nouveau nom, plus long, la fait déborder, elle tombe).
  const base = noeud.type === 'fichier' ? { nom, mime: noeud.mime || '' } : { nom };
  const { meta, scelle } = await metaAvecApercu(base, noeud.type === 'fichier' ? noeud.apercu : null, (m) => scellerMeta(m, noeud.cleBrute));
  const { noeud: n } = await api.patch(cheminNoeud(noeud), { ...scelle, base: noeud.metaIv });
  return { ...n, cleBrute: noeud.cleBrute, nom, mime: noeud.mime, apercu: meta.apercu || null };
}

/**
 * Met un élément à la corbeille de son propriétaire. Un fichier modifié depuis qu'on l'a sous les
 * yeux n'est pas jeté : le serveur répond « conflit ».
 */
export async function jeterNoeud(noeud) {
  const corps = noeud.type === 'fichier' ? { versionBase: noeud.versionId || 0 } : {};
  return patiemment(() => api.post(`${cheminNoeud(noeud)}/corbeille`, corps));
}

/** Déplace un nœud dans `destination` (un dossier ouvert, ou null pour la racine). */
export async function deplacer(noeud, destination, moi) {
  const cle = await envelopperPour(noeud.cleBrute, { dossier: destination, moi });
  if (!destination) await retenirMienne(noeud.id, noeud.cleBrute);
  return api.patch(`/fichiers/noeuds/${noeud.id}`, { parent: destination?.id || null, cle });
}

/**
 * Partage un nœud avec un membre de ce serveur, ou d'un autre serveur Crymios. Refuse si le
 * serveur présente une clé que l'identité du membre n'a pas signée (il pourrait sinon glisser
 * la sienne et lire). Pour un autre serveur, la clé doit en plus être attestée par CE
 * serveur-là, dont la clé est retenue sur cet appareil, comme pour lui écrire.
 * `confirmer(texte)` : appelée pour un avertissement (clé changée, rotation) ; false annule.
 */
export async function partager(noeud, email, droit, { confirmer = () => true, identite = null } = {}) {
  const adresse = String(email || '').trim().toLowerCase();
  // Ramener à la lecture n'attend personne : ni la clé du membre, ni son serveur.
  if (droit === 'lecture') {
    try { return await api.patch(`/fichiers/noeuds/${noeud.id}/partages`, { email: adresse, droit }); } catch (e) { if (e.status !== 404) throw e; }
  }
  const r = await api.get(`/users/recipients?emails=${encodeURIComponent(adresse)}`);
  const erreurFed = (r.federationErrors || []).find((x) => String(x.adresse).toLowerCase() === adresse);
  if (erreurFed) throw new Error(erreurFed.raison);
  const d = (r.recipients || []).find((x) => String(x.email).toLowerCase() === adresse)
    // Un compte d'ici peut répondre sous un autre de ses noms ; l'attestation d'un autre serveur ne vaut que pour l'adresse qu'elle nomme.
    || (r.recipients || []).slice(0, 1).find((x) => !x.federe);
  if (!d?.publicKey) throw new Error(tr("Aucun membre Crymios à cette adresse."));
  if (d.federe) {
    if (d.federe.injoignable) throw new Error(tr("Le serveur {domaine} ne répond pas pour l’instant : réessayez plus tard.", { domaine: d.federe.domaine }));
    const verif = await verifierDestinatairesFederes([d]);
    if (verif.erreurs.length) throw new Error(verif.erreurs.join(' '));
    const enr = d.federe.enregistrement;
    if (enr.certificat && enr.cleSignature && !(await verifierCertificat(enr.cleSignature, d.publicKey, enr.certificat))) {
      throw new Error(tr("La clé de ce membre n’est pas signée par son identité. Partage bloqué."));
    }
    // Le destinataire est nommé avant que rien ne parte : son serveur, et ce qu'il en saura.
    const nom = noeud.type === 'dossier' ? tr("Ce dossier") : tr("Ce fichier");
    const texte = [...verif.avertissements,
      droit === 'ecriture'
        ? tr("{nom} reste sur votre serveur. Le serveur {domaine} le relaiera à {adresse}, qui pourra aussi le renommer et en remplacer le contenu. Chaque version porte son nom et prend de la place chez vous ; les précédentes restent récupérables. Ce serveur saura que vous lui partagez quelque chose, sa taille et qui le modifie, sans pouvoir en lire le nom ni le contenu.", { nom, domaine: d.federe.domaine, adresse })
        : tr("{nom} reste sur votre serveur. Le serveur {domaine} le relaiera à {adresse}, en lecture seule : il saura que vous lui partagez quelque chose, sa taille et qui le modifie, sans pouvoir en lire le nom ni le contenu.", { nom, domaine: d.federe.domaine, adresse }),
    ].join('\n\n');
    if (!(await confirmer(texte))) return null;
  } else if (d.certificat && d.signPublicKey && !(await verifierCertificat(d.signPublicKey, d.publicKey, d.certificat))) {
    throw new Error(tr("La clé fournie par le serveur pour ce membre n’est pas signée par son identité. Partage bloqué."));
  }
  await noterClesPQ([d]);
  const cle = await envelopperPourCompte(noeud.cleBrute, d.publicKey);
  const signature = await signerPartage(noeud, identite);
  return api.put(`/fichiers/noeuds/${noeud.id}/partages`, { email: adresse, droit, cle, ...(signature ? { signature } : {}) });
}

// ── Liens de partage (docs/stockage-et-fichiers.md, lot 3) ───────────────────
// Un lien `<origine>/partage/<id>#<clé du lien>` donne à qui le reçoit l'élément et tout ce
// qu'il contient, avec ou sans compte, sur ce serveur ou ailleurs. Le serveur garde la clé de
// l'élément enveloppée sous la clé du lien ; la clé du lien n'existe que dans le fragment, que
// le navigateur n'envoie jamais.
const b64url = (u8) => b64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deB64url = (s) => ub64(String(s).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(s).length % 4)) % 4));
const MOTIF_LIEN = /^\/partage\/([A-Za-z0-9_-]{22})\/?$/;
const MOTIF_LIENS_TEXTE = /https?:\/\/[^\s<>"'()]+\/partage\/[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}/g;

// ── Mot de passe d'un lien ───────────────────────────────────────────────────
// Facultatif. Il entre dans la clé : l'élément est enveloppé sous HKDF(clé du lien ‖ P), où
// P = PBKDF2(mot de passe, sel). Le lien seul n'ouvre donc rien, même pour le serveur. Pour
// qu'on ne puisse pas essayer des mots de passe hors ligne avec le lien, le serveur ne rend
// rien sans une PREUVE, tirée elle aussi de P (il n'en garde que l'empreinte et compte les
// erreurs). Qui a le lien doit donc deviner EN LIGNE, au rythme que le serveur autorise.
export const ITERATIONS_MDP = 600000;
const INFO_PREUVE = te.encode('crymios-lien-preuve-v1');
const INFO_CLE_MDP = te.encode('crymios-lien-cle-mdp-v1');

async function hkdf(ikm, info) {
  const k = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, k, 256));
}

/** Ce que le mot de passe donne : la preuve pour le serveur, la clé d'ouverture pour l'appareil. */
export async function deriverMotDePasseLien(motDePasse, cleLien, sel, iterations) {
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 5000000) {
    throw new Error(tr("Paramètres du mot de passe refusés."));
  }
  const base = await subtle.importKey('raw', te.encode(String(motDePasse).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const p = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: sel, iterations }, base, 256));
  const tout = new Uint8Array(cleLien.length + p.length); tout.set(cleLien); tout.set(p, cleLien.length);
  return { preuve: b64(await hkdf(p, INFO_PREUVE)), cle: await hkdf(tout, INFO_CLE_MDP) };
}

/**
 * Crée un lien de partage pour un élément à soi. `expireJours` : null pour un lien sans fin.
 * `motDePasse` : facultatif ; il faudra le donner en plus du lien pour l'ouvrir.
 */
export async function creerLien(noeud, { expireJours = 30, motDePasse = '', origine = globalThis.location?.origin || '' } = {}) {
  const cleLien = nouvelleCle();
  let cleOuverture = cleLien;
  let mdp;
  if (motDePasse) {
    const sel = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const d = await deriverMotDePasseLien(motDePasse, cleLien, sel, ITERATIONS_MDP);
    cleOuverture = d.cle;
    mdp = { sel: b64(sel), iterations: ITERATIONS_MDP, preuve: d.preuve };
  }
  const cle = await envelopperSousDossier(noeud.cleBrute, cleOuverture);
  const { lien } = await api.post(`/fichiers/noeuds/${noeud.id}/liens`, { cle, expireJours, ...(mdp ? { motDePasse: mdp } : {}) });
  return { ...lien, adresse: `${origine}/partage/${lien.id}#${b64url(cleLien)}` };
}
export const listerLiens = (noeud) => api.get(`/fichiers/noeuds/${noeud.id}/liens`).then((r) => r.liens || []);
export const retirerLien = (id) => api.del(`/fichiers/liens/${encodeURIComponent(id)}`);

/** Découpe une adresse de lien de partage ; null si ce n'en est pas une. */
export function lireLienFichiers(adresse) {
  let u;
  try { u = new URL(String(adresse), globalThis.location?.origin || 'http://x'); } catch { return null; }
  const m = u.pathname.match(MOTIF_LIEN);
  const cle = u.hash.slice(1);
  if (!m || !/^[A-Za-z0-9_-]{43}$/.test(cle)) return null;
  return { origine: u.origin, id: m[1], cle, adresse: `${u.origin}/partage/${m[1]}#${cle}` };
}

/** Les liens de partage cités dans un texte (un courriel, un message), sans doublon. */
export function liensDansTexte(texte) {
  const vus = new Map();
  for (const brut of String(texte || '').match(MOTIF_LIENS_TEXTE) || []) {
    const l = lireLienFichiers(brut);
    if (l && !vus.has(l.adresse)) vus.set(l.adresse, l);
  }
  return [...vus.values()];
}

async function publique(base, chemin, preuve = null, entetes = {}) {
  const r = await fetch(`${base}/api/fichiers/publics/${chemin}`, {
    cache: 'no-store', referrerPolicy: 'no-referrer', headers: { ...(preuve ? { 'X-Lien-Preuve': preuve } : {}), ...entetes },
  });
  if (!r.ok) {
    const json = await r.json().catch(() => ({}));
    throw Object.assign(new Error(trServeur(json.error) || tr("Erreur {status}", { status: r.status })), {
      status: r.status, code: json.code, sel: json.sel, iterations: json.iterations,
    });
  }
  return r;
}

/**
 * Ouvre ce que donne le lien : l'élément partagé, nom et clé compris. Un lien protégé lève une
 * erreur `code: 'mot_de_passe'` (ou `mot_de_passe_faux`) tant que `motDePasse` manque ou est
 * faux. L'élément rendu porte `preuve`, à repasser (dans le lien) aux appels suivants.
 */
export async function ouvrirLienFichiers({ id, cle }, { base = '', motDePasse = '' } = {}) {
  const cleLien = deB64url(cle);
  let preuve = null;
  let cleOuverture = cleLien;
  if (motDePasse) {
    // Le sel vient de la première réponse (401) : on la redemande, elle ne coûte rien.
    const infos = await publique(base, encodeURIComponent(id)).then(() => null, (e) => e);
    if (infos && infos.code !== 'mot_de_passe') throw infos;
    if (infos) {
      const d = await deriverMotDePasseLien(motDePasse, cleLien, ub64(String(infos.sel || '')), infos.iterations);
      preuve = d.preuve; cleOuverture = d.cle;
    }
  }
  const d = await (await publique(base, encodeURIComponent(id), preuve)).json();
  const [n] = await ouvrirNoeuds([d.noeud], { cleDossier: cleOuverture });
  if (n.illisible) throw new Error(tr("Ce lien est incomplet ou sa clé ne correspond pas au partage."));
  return { ...n, expireLe: d.expireLe, preuve };
}

/** Le contenu d'un dossier atteint par le lien (le dossier ouvert, avec sa cleBrute). */
export async function listerDossierLien({ id, preuve = null }, dossier, { base = '' } = {}) {
  const d = await (await publique(base, `${encodeURIComponent(id)}/dossier/${encodeURIComponent(dossier.id)}`, preuve)).json();
  return ouvrirNoeuds(d.noeuds, { cleDossier: dossier.cleBrute });
}

/** Lit en flux un fichier atteint par le lien (voir lireEnFlux). */
export function lireContenuLienEnFlux({ id, preuve = null }, noeud, { base = '', ecrire, surProgres } = {}) {
  const chemin = `${encodeURIComponent(id)}/contenu/${encodeURIComponent(noeud.id)}`;
  return lireEnFlux({ ouvrir: (debut) => publique(base, chemin, preuve, { Range: `bytes=${debut}-` }), cle: noeud.cleBrute, ecrire, surProgres });
}

/** Télécharge et déchiffre un fichier atteint par le lien ; rend un Blob. */
export async function lireContenuLien(lien, noeud, { base = '' } = {}) {
  const parts = [];
  await lireContenuLienEnFlux(lien, noeud, { base, ecrire: (o) => { parts.push(o); } });
  return new Blob(parts, { type: noeud.mime || 'application/octet-stream' });
}
