// Box maison, étape 4 : l'APPAREIL d'un invité (docs/box-maison.md, « Étape 4 »).
//
// Un proche qui n'a pas de box reçoit un code d'invitation de quelqu'un qui en a une. Avec lui,
// son appareil ouvre SES boîtes opaques chez cette box (une par correspondant, comme une box le
// fait pour son propriétaire), plus une boîte de secours au central. Il donne à chaque
// correspondant, dans un message chiffré et signé, un descripteur qui pointe vers ces boîtes et
// porte SA clé HPKE : l'expéditeur scelle pour l'appareil de l'invité, pas pour la box. La box
// garde des octets qu'elle ne peut pas lire.
//
// Puis l'appareil RELÈVE : il lit ses boîtes à travers le relais, ouvre chaque objet, vérifie
// l'enveloppe comme une box le fait (le droit de dépôt dit qui écrit), la GARDE chez lui, et
// seulement ensuite l'efface chez la box. Effacer avant d'avoir gardé perdrait un message.
//
// Ce module ne touche ni au stockage ni à l'interface : le carnet (clé, code, droits) et le
// rangement des messages sont passés par l'appelant (invite-app.js dans le navigateur, les
// tests sous Node). Il ne garde rien lui-même.
//
// Le carnet :
//   { v: 1, moi, relais, code, cle: { publique (b64), secret (hex) }, accepteLe,
//     correspondants: { <adresse>: { locale: { boite, secrets }, centrale: { boite, secrets },
//                                    creeLe, descripteur? } },
//     sauvegarde?: { boite, secrets, cle (hex, 32 octets), ouverteLe } }
//
// La SAUVEGARDE (décision du 22/11 : « qui n'a qu'un téléphone garde sa sauvegarde chez un
// proche ») : une boîte de plus chez la box du proche, ouverte avec `garde: true`, dont les objets
// n'expirent pas. L'appareil y dépose une copie de chaque message gardé, chiffrée par la clé de
// sauvegarde du carnet. Le carnet lui-même est scellé pour la clé du COMPTE et confié au central
// (scellerCarnet) : un nouvel appareil, connecté au compte, le rouvre, relit la sauvegarde et
// reprend la réception. Ni la box ni le central ne lisent quoi que ce soit.

import { decoderInvitation } from './invitation.js';
import { genererPaire, importerPaire, exporterSecret, hex, deHex, b64 } from './noise.js';
import { ouvrir } from './hpke.js';
import { nouvelleBoite, INFO_OBJET, aadObjet } from './depot.js';
import { randomChannelKey, encryptWithKeyB64, decryptWithKeyB64, wrapKeyFor, unwrapKey } from './crypto.js';
import { tr } from './i18n.js';

const td = new TextDecoder();
const min = (x) => String(x || '').trim().toLowerCase();
const chaine = (x, n) => typeof x === 'string' && x.length > 0 && x.length <= n;
const deB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Une box relaie au plus 10 objets par lecture (la réponse traverse le tunnel). */
export const LECTURE_RELAIS = 10;
export const LECTURE_CENTRAL = 100;
/** Garde-fou : une relève ne tourne pas sans fin sur une boîte qui se remplit pendant qu'on lit. */
const TOURS_MAX = 50;

/** Une erreur qui dit ce qui s'est passé, avec le statut HTTP pour qui veut trancher. */
export class ErreurInvite extends Error {
  constructor(statut, message) { super(message); this.statut = statut; }
}

/** Ce que chaque refus veut dire pour l'invité. La box répond 404 à tout ce qu'elle ne doit pas expliquer. */
export function messageRefus(statut) {
  if (statut === 0) return tr("Le serveur est injoignable. Vérifiez la connexion et réessayez.");
  if (statut === 404) return tr("Invitation refusée : le code est inconnu, retiré ou échu, ou la box de votre proche n’accueille plus d’invités.");
  if (statut === 410) return tr("Cette box n’existe plus : votre proche l’a retirée ou remplacée.");
  if (statut === 503) return tr("La box de votre proche est hors ligne. Réessayez quand elle sera rallumée.");
  if (statut === 429) return tr("Trop de demandes, ou toutes les boîtes permises par l’invitation sont ouvertes. Réessayez plus tard.");
  if (statut === 507) return tr("L’espace prêté par votre proche est plein.");
  if (statut === 409) return tr("Une sauvegarde est déjà ouverte chez votre proche pour cette invitation.");
  return tr("Refus inattendu ({statut}).", { statut });
}

async function appel(fetchImpl, methode, url, autorisation, corps) {
  try {
    const r = await fetchImpl(url, {
      method: methode,
      headers: { 'Content-Type': 'application/json', ...(autorisation ? { Authorization: autorisation } : {}) },
      body: corps ? JSON.stringify(corps) : undefined,
    });
    return { ok: r.ok, statut: r.status, corps: await r.json().catch(() => null) };
  } catch {
    return { ok: false, statut: 0, corps: null };
  }
}

// ── Accepter ─────────────────────────────────────────────────────────────────
/**
 * Un carnet neuf à partir du texte d'invitation : la clé HPKE de cet appareil est tirée ICI,
 * elle ne le quitte pas. Lève une erreur lisible si le texte n'est pas une invitation.
 */
export async function nouveauCarnet({ texte, moi, maintenant = new Date() }) {
  const { relais, code } = decoderInvitation(texte);
  if (!min(moi).includes('@')) throw new Error(tr("Adresse du compte inconnue."));
  const p = await genererPaire();
  return {
    v: 1, moi: min(moi), relais, code,
    cle: { publique: b64(p.publique), secret: hex(await exporterSecret(p)) },
    accepteLe: maintenant.toISOString(),
    correspondants: {},
  };
}

/**
 * Essaie l'invitation AVANT de la garder : ouvre une boîte chez la box et la referme aussitôt.
 * Prouve que le code vaut, que la box est allumée et ouverte aux invités. Lève une ErreurInvite.
 */
export async function essayerInvitation(carnet, { fetchImpl = globalThis.fetch } = {}) {
  const b = await nouvelleBoite();
  const r = await appel(fetchImpl, 'POST', `${carnet.relais}/boites`, tr("Invitation {code}", { code: carnet.code }), { boite: b.boite, empreintes: b.empreintes });
  if (!r.ok) throw new ErreurInvite(r.statut, messageRefus(r.statut));
  await appel(fetchImpl, 'DELETE', `${carnet.relais}/boites/${b.boite}`, tr("Gestion {gestion}", { gestion: b.secrets.gestion }));
}

// ── Donner un droit de dépôt ─────────────────────────────────────────────────
/**
 * Les boîtes d'un correspondant, ouvertes la première fois qu'on lui écrit : une chez la box
 * du proche, une au central en secours. Rend `{ carnet, descripteur }` où `descripteur` est ce
 * que l'appareil signera ({ pour, cle, depots }) ; le carnet rendu est à garder par l'appelant.
 *
 * `creerAuCentral({ boite, empreintes })` ouvre la boîte de secours (une session est exigée là,
 * anti-abus : le central relie le compte à la boîte au moment de la création, limite déjà dite
 * pour l'étape 3). Si elle échoue, la boîte ouverte chez la box est refermée : rien à moitié.
 */
export async function boitesPour(carnet, adresse, { central, creerAuCentral, fetchImpl = globalThis.fetch, maintenant = new Date() }) {
  const a = min(adresse);
  if (!a.includes('@') || a === carnet.moi) throw new Error(tr("Adresse invalide."));
  let c = carnet.correspondants?.[a];
  if (!c) {
    const L = await nouvelleBoite();
    const C = await nouvelleBoite();
    // La box d'abord : c'est elle qui dit si l'invitation vaut encore.
    const r = await appel(fetchImpl, 'POST', `${carnet.relais}/boites`, tr("Invitation {code}", { code: carnet.code }), { boite: L.boite, empreintes: L.empreintes });
    if (!r.ok) throw new ErreurInvite(r.statut, messageRefus(r.statut));
    try {
      await creerAuCentral({ boite: C.boite, empreintes: C.empreintes });
    } catch (e) {
      await appel(fetchImpl, 'DELETE', `${carnet.relais}/boites/${L.boite}`, tr("Gestion {gestion}", { gestion: L.secrets.gestion }));
      throw e;
    }
    c = { locale: { boite: L.boite, secrets: L.secrets }, centrale: { boite: C.boite, secrets: C.secrets }, creeLe: maintenant.toISOString() };
    carnet = { ...carnet, correspondants: { ...carnet.correspondants, [a]: c } };
  }
  return {
    carnet,
    descripteur: {
      pour: a,
      cle: carnet.cle.publique,
      depots: [
        { relais: carnet.relais, boite: c.locale.boite, depot: c.locale.secrets.depot },
        { relais: `${central}/api/depot/v1`, boite: c.centrale.boite, depot: c.centrale.secrets.depot },
      ],
    },
  };
}

// ── Relever ──────────────────────────────────────────────────────────────────
/**
 * L'enveloppe d'un dépôt, vérifiée comme la box le fait (server/box/index.js, `integrer`).
 * Rend la forme à garder, ou null : un objet qui ment est écarté (et effacé quand même, sinon il
 * reviendrait à chaque relève).
 */
export function enveloppeRecue(env, { adresse, moi }) {
  if (!env || env.v !== 1 || !chaine(env.id, 200) || !env.id.startsWith('comet:')) return null;
  const de = env.de || {};
  // Le DROIT de dépôt dit qui écrit : cette boîte n'a été donnée qu'à `adresse`.
  if (min(de.adresse) !== adresse) return null;
  const a = (Array.isArray(env.a) ? env.a : []).map(min);
  const cc = (Array.isArray(env.cc) ? env.cc : []).map(min);
  if (![...a, ...cc].includes(moi)) return null;
  const cleMessage = Object.entries(env.cles || {}).find(([k]) => min(k) === moi)?.[1];
  const ch = env.chiffre || {};
  if (!chaine(cleMessage, 2000) || !chaine(ch.ciphertext, 2 * 1024 * 1024) || !chaine(ch.iv, 64)) return null;
  const nom = chaine(de.nom, 80) ? de.nom.replace(/[\u0000-\u001f]/g, '').trim() : '';
  return {
    id: env.id,
    de: {
      adresse,
      nom: nom || adresse,
      ...(chaine(de.cle, 2000) ? { cle: de.cle } : {}),
      ...(chaine(de.cleSignature, 200) ? { cleSignature: de.cleSignature } : {}),
    },
    a, cc,
    envoyeLe: chaine(env.envoyeLe, 40) ? env.envoyeLe : null,
    chiffre: { ciphertext: ch.ciphertext, iv: ch.iv },
    cleMessage,
    ...(Number.isSafeInteger(env.parent) && env.parent > 0 ? { parent: env.parent } : {}),
    ...(chaine(env.enReponseA, 200) ? { enReponseA: env.enReponseA } : {}),
  };
}

async function ouvrirObjet(paire, boite, o) {
  try {
    const brut = deB64(String(o.chiffre || ''));
    if (brut.length <= 32) return null;
    const clair = await ouvrir(paire, brut.subarray(0, 32), INFO_OBJET, aadObjet(boite, o.objet), brut.subarray(32));
    return JSON.parse(td.decode(clair));
  } catch { return null; }
}

/**
 * Relève toutes les boîtes du carnet. `garder(message)` range un message reçu et rend true s'il
 * est NOUVEAU (les deux copies d'un même message, box et secours, portent le même `id`) ; s'il
 * lève, la relève s'arrête SANS rien effacer. Rend `{ nouveaux, ecartes, erreurs }` où
 * `erreurs` liste les boîtes qu'on n'a pas pu lire ({ adresse, ou: 'box' | 'central', statut }).
 */
export async function relever(carnet, { central, garder, fetchImpl = globalThis.fetch }) {
  const paire = await importerPaire(deHex(carnet.cle.secret));
  let nouveaux = 0; let ecartes = 0;
  const erreurs = [];
  for (const [adresse, c] of Object.entries(carnet.correspondants || {})) {
    const sources = [
      { ou: 'box', x: c.locale, base: carnet.relais, limite: LECTURE_RELAIS },
      { ou: 'central', x: c.centrale, base: `${central}/api/depot/v1`, limite: LECTURE_CENTRAL },
    ];
    for (const { ou, x, base, limite } of sources) {
      let apres = '';
      for (let tour = 0; tour < TOURS_MAX; tour++) {
        const r = await appel(fetchImpl, 'GET', `${base}/boites/${x.boite}/objets?limite=${limite}${apres ? `&apres=${encodeURIComponent(apres)}` : ''}`, tr("Lecture {lecture}", { lecture: x.secrets.lecture }));
        if (!r.ok) { erreurs.push({ adresse, ou, statut: r.statut }); break; }
        const objets = Array.isArray(r.corps?.objets) ? r.corps.objets : [];
        for (const o of objets) {
          const env = await ouvrirObjet(paire, x.boite, o);
          const m = env && enveloppeRecue(env, { adresse, moi: carnet.moi });
          if (m) {
            if (await garder({ ...m, recuLe: chaine(o.deposeA, 40) ? o.deposeA : null })) nouveaux++;
          } else ecartes++;
          // Gardé (ou écarté) : on peut effacer. Un échec ici n'est pas grave, l'objet reviendra
          // à la prochaine relève et `garder` le reconnaîtra.
          await appel(fetchImpl, 'DELETE', `${base}/boites/${x.boite}/objets/${o.objet}`, tr("Suppression {suppression}", { suppression: x.secrets.suppression }));
        }
        apres = r.corps?.curseur || apres;
        if (!r.corps?.encore || !objets.length) break;
      }
    }
  }
  return { nouveaux, ecartes, erreurs };
}

// ── Partir ───────────────────────────────────────────────────────────────────
/**
 * Ne plus recevoir chez ce proche : ferme chaque boîte (chez la box et au central). Les
 * correspondants qui déposent ensuite reçoivent « introuvable », oublient le descripteur, et
 * leurs messages repartent par le serveur — rien ne se perd. Relever AVANT : ce qui attend
 * encore dans une boîte fermée est effacé avec elle.
 */
export async function fermerTout(carnet, { central, fetchImpl = globalThis.fetch }) {
  let fermees = 0;
  for (const c of Object.values(carnet.correspondants || {})) {
    for (const [x, base] of [[c.locale, carnet.relais], [c.centrale, `${central}/api/depot/v1`]]) {
      const r = await appel(fetchImpl, 'DELETE', `${base}/boites/${x.boite}`, tr("Gestion {gestion}", { gestion: x.secrets.gestion }));
      if (r.ok) fermees++;
    }
  }
  // La sauvegarde part avec le reste : on ne laisse pas chez le proche une copie que plus aucun
  // carnet ne saura retrouver.
  if (carnet.sauvegarde) {
    const r = await appel(fetchImpl, 'DELETE', `${carnet.relais}/boites/${carnet.sauvegarde.boite}`, tr("Gestion {gestion}", { gestion: carnet.sauvegarde.secrets.gestion }));
    if (r.ok) fermees++;
  }
  return { fermees };
}

// ── Sauvegarde chez le proche ────────────────────────────────────────────────
// Format (à reproduire à l'identique sur Android) :
//   clés     : HKDF-SHA256(clé de sauvegarde, sel vide, info), 32 octets, avec les infos
//              « comet-sauvegarde/1/objet », « comet-sauvegarde/1/iv », « comet-sauvegarde/1/chiffre »
//   clair    : JSON du message gardé (forme de `enveloppeRecue`, plus `recuLe`)
//   objet    : HMAC-SHA256(clé objet, id du message), 16 premiers octets, en hex — le même
//              message donne toujours le même numéro : un nouvel essai ne crée pas de doublon
//   iv       : HMAC-SHA256(clé iv, clair), 12 premiers octets (iv synthétique : deux clairs
//              différents n'ont jamais le même iv sous la même clé ; un même clair redonne le
//              même objet, que le dépôt idempotent accepte)
//   chiffre  : base64(iv ‖ AES-256-GCM(clé chiffre, iv, clair, AAD))
//   AAD      : « comet-sauvegarde/1 », saut de ligne, boîte, saut de ligne, objet
//              (un objet recopié dans une autre boîte ou sous un autre numéro ne s'ouvre pas)

const te = new TextEncoder();
/** Un objet de dépôt fait au plus 1 Mio (services/depot.js) ; un message plus gros n'est pas sauvegardé. */
export const SAUVEGARDE_OBJET_MAX = 1024 * 1024;
/** Dépôts au plus par passage : le débit d'une invitation est compté (120 demandes par minute). */
export const SAUVEGARDE_PAR_PASSAGE = 40;
const subtle = () => globalThis.crypto.subtle;
const hkdf = async (cle, info, usages, algo) => {
  const base = await subtle().importKey('raw', deHex(cle), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(info) }, base, algo, false, usages);
};
const clesSauvegarde = new Map(); // clé hex → { objet, iv, chiffre } (dériver coûte, la clé ne change pas)
async function cles(sauvegarde) {
  if (!clesSauvegarde.has(sauvegarde.cle)) {
    const hmac = { name: 'HMAC', hash: 'SHA-256', length: 256 };
    clesSauvegarde.set(sauvegarde.cle, {
      objet: await hkdf(sauvegarde.cle, 'comet-sauvegarde/1/objet', ['sign'], hmac),
      iv: await hkdf(sauvegarde.cle, 'comet-sauvegarde/1/iv', ['sign'], hmac),
      chiffre: await hkdf(sauvegarde.cle, 'comet-sauvegarde/1/chiffre', ['encrypt', 'decrypt'], { name: 'AES-GCM', length: 256 }),
    });
  }
  return clesSauvegarde.get(sauvegarde.cle);
}
const aadSauvegarde = (boite, objet) => te.encode(['comet-sauvegarde/1', boite, objet].join('\n'));
const hmac = async (k, octets) => new Uint8Array(await subtle().sign('HMAC', k, octets));

/** Le numéro d'objet d'un message dans la sauvegarde. */
export async function objetDeSauvegarde(sauvegarde, id) {
  return hex((await hmac((await cles(sauvegarde)).objet, te.encode(String(id)))).subarray(0, 16));
}

/** Ce que l'on garde d'un message : sa forme reçue, sans l'état de cet appareil (lu, rangement). */
export function formeSauvegardee(m) {
  const { cle: _cle, moi: _moi, lu: _lu, sauve: _sauve, ...reste } = m || {};
  return reste;
}

/** { objet, chiffre, taille } pour déposer `message` dans la sauvegarde. */
export async function scellerPourSauvegarde(sauvegarde, message) {
  const k = await cles(sauvegarde);
  const objet = await objetDeSauvegarde(sauvegarde, message.id);
  const clair = te.encode(JSON.stringify(formeSauvegardee(message)));
  const iv = (await hmac(k.iv, clair)).subarray(0, 12);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aadSauvegarde(sauvegarde.boite, objet) }, k.chiffre, clair));
  const tout = new Uint8Array(iv.length + ct.length); tout.set(iv); tout.set(ct, iv.length);
  return { objet, chiffre: b64(tout), taille: tout.length };
}

/** Le message d'un objet de la sauvegarde, ou null s'il ne s'ouvre pas (ou ment sur son numéro). */
export async function ouvrirDeSauvegarde(sauvegarde, o) {
  try {
    const k = await cles(sauvegarde);
    const brut = deB64(String(o.chiffre || ''));
    if (brut.length <= 28) return null;
    const clair = await subtle().decrypt({ name: 'AES-GCM', iv: brut.subarray(0, 12), additionalData: aadSauvegarde(sauvegarde.boite, o.objet) }, k.chiffre, brut.subarray(12));
    const m = JSON.parse(td.decode(clair));
    if (!m || !chaine(m.id, 200) || (await objetDeSauvegarde(sauvegarde, m.id)) !== o.objet) return null;
    return m;
  } catch { return null; }
}

/**
 * Ouvre la boîte de sauvegarde chez la box du proche. Rend le carnet complété (à garder par
 * l'appelant). Une box qui ne répond pas `garde: true` ne connaît pas la sauvegarde : elle aurait
 * ouvert une boîte de transit, dont les objets disparaissent au bout de 30 jours. On la referme
 * et on le dit, plutôt que de laisser croire la sauvegarde à l'abri.
 */
export async function ouvrirSauvegarde(carnet, { fetchImpl = globalThis.fetch, maintenant = new Date() } = {}) {
  if (carnet.sauvegarde) return carnet;
  const b = await nouvelleBoite();
  const r = await appel(fetchImpl, 'POST', `${carnet.relais}/boites`, tr("Invitation {code}", { code: carnet.code }), { boite: b.boite, empreintes: b.empreintes, garde: true });
  if (!r.ok) throw new ErreurInvite(r.statut, messageRefus(r.statut));
  if (r.corps?.garde !== true) {
    await appel(fetchImpl, 'DELETE', `${carnet.relais}/boites/${b.boite}`, tr("Gestion {gestion}", { gestion: b.secrets.gestion }));
    throw new ErreurInvite(501, tr("La box de votre proche ne sait pas encore garder de sauvegarde : elle doit être mise à jour."));
  }
  const cle = hex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return { ...carnet, sauvegarde: { boite: b.boite, secrets: b.secrets, cle, ouverteLe: maintenant.toISOString() } };
}

/**
 * Dépose dans la sauvegarde les messages donnés (au plus SAUVEGARDE_PAR_PASSAGE). Rend
 * `{ sauves: [id], tropGros: [id], statut }` : `statut` est celui du refus qui a arrêté le passage
 * (507 plein, 404 sauvegarde fermée, 503 box éteinte, 429 débit…), ou null. Un 409 (ce numéro porte
 * déjà un autre contenu) compte comme sauvegardé : le message y est, sous une forme antérieure.
 */
export async function sauvegarder(carnet, messages, { fetchImpl = globalThis.fetch } = {}) {
  const sauves = []; const tropGros = [];
  const s = carnet.sauvegarde;
  if (!s) return { sauves, tropGros, statut: null };
  for (const m of messages.slice(0, SAUVEGARDE_PAR_PASSAGE)) {
    const { objet, chiffre, taille } = await scellerPourSauvegarde(s, m);
    if (taille > SAUVEGARDE_OBJET_MAX) { tropGros.push(m.id); continue; }
    const r = await appel(fetchImpl, 'POST', `${carnet.relais}/boites/${s.boite}/objets`, tr("Depot {depot}", { depot: s.secrets.depot }), { objet, chiffre });
    if (r.ok || r.statut === 409) { sauves.push(m.id); continue; }
    if (r.statut === 413) { tropGros.push(m.id); continue; }
    return { sauves, tropGros, statut: r.statut };
  }
  return { sauves, tropGros, statut: null };
}

/** Retire des messages de la sauvegarde (effacés sur l'appareil). Rend `{ effaces: [id], statut }`. */
export async function effacerDeSauvegarde(carnet, ids, { fetchImpl = globalThis.fetch } = {}) {
  const effaces = [];
  const s = carnet.sauvegarde;
  if (!s) return { effaces: [...ids], statut: null };
  for (const id of ids.slice(0, SAUVEGARDE_PAR_PASSAGE)) {
    const objet = await objetDeSauvegarde(s, id);
    const r = await appel(fetchImpl, 'DELETE', `${carnet.relais}/boites/${s.boite}/objets/${objet}`, tr("Suppression {suppression}", { suppression: s.secrets.suppression }));
    if (!r.ok) return { effaces, statut: r.statut };
    effaces.push(id);
  }
  return { effaces, statut: null };
}

/**
 * Relit toute la sauvegarde (sans rien y effacer) et passe chaque message à `garder`. La box
 * limite le débit : sur un 429, on attend une minute (`attendre`) et on reprend où on en était.
 * `apres` reprend depuis un curseur rendu par un appel précédent (rattrapage incrémental).
 * `progres(n)` est appelé après chaque lecture. Rend `{ restaures, ecartes, statut, curseur }`.
 */
export async function restaurerSauvegarde(carnet, { garder, apres: depuis = '', fetchImpl = globalThis.fetch, attendre = (ms) => new Promise((r) => setTimeout(r, ms)), progres = () => {} }) {
  const s = carnet.sauvegarde;
  let restaures = 0; let ecartes = 0; let apres = depuis || ''; let essais429 = 0;
  if (!s) return { restaures, ecartes, statut: null, curseur: apres };
  for (let tour = 0; tour < 100_000; tour++) {
    const r = await appel(fetchImpl, 'GET', `${carnet.relais}/boites/${s.boite}/objets?limite=${LECTURE_RELAIS}${apres ? `&apres=${encodeURIComponent(apres)}` : ''}`, tr("Lecture {lecture}", { lecture: s.secrets.lecture }));
    if (r.statut === 429 && essais429++ < 10) { await attendre(60_000); continue; }
    if (!r.ok) return { restaures, ecartes, statut: r.statut, curseur: apres };
    essais429 = 0;
    const objets = Array.isArray(r.corps?.objets) ? r.corps.objets : [];
    for (const o of objets) {
      const m = await ouvrirDeSauvegarde(s, o);
      if (!m) ecartes++;
      else if (await garder(m)) restaures++;
    }
    progres(restaures);
    apres = r.corps?.curseur || apres;
    if (!r.corps?.encore || !objets.length) break;
  }
  return { restaures, ecartes, statut: null, curseur: apres };
}

// ── Le carnet confié au central, scellé pour le compte ───────────────────────
/** Scelle le carnet pour la clé publique RSA du compte (comme une entrée du coffre). */
export async function scellerCarnet(carnet, clePubliqueCompte) {
  const k = randomChannelKey();
  const { ciphertext, iv } = await encryptWithKeyB64({ type: 'comet-carnet-invite/1', carnet }, k);
  return { ciphertext, iv, encKey: await wrapKeyFor(k, clePubliqueCompte) };
}

/** Rouvre un carnet scellé avec la clé privée du compte. Lève s'il n'est pas à `moi`. */
export async function ouvrirCarnet(scelle, clePriveeCompte, moi) {
  const k = await unwrapKey(scelle.encKey, clePriveeCompte);
  const x = await decryptWithKeyB64(scelle.ciphertext, scelle.iv, k);
  const c = x?.carnet;
  if (x?.type !== 'comet-carnet-invite/1' || !c || c.v !== 1 || c.moi !== min(moi)) throw new Error(tr("Ce carnet n’est pas celui de ce compte."));
  return c;
}
