// Box maison, étape 4, dans l'application : recevoir son courrier CHEZ UN PROCHE.
//
// Le cœur (ouvrir les boîtes, relever, vérifier, sauvegarder) est dans invite.js ; ici, ce que
// le navigateur garde et quand il agit :
//   - le CARNET (clé HPKE de cet appareil, code d'invitation, droits de chaque boîte et de la
//     sauvegarde) dans localStorage, comme la clé privée déjà mise en cache par la connexion ;
//   - les MESSAGES relevés dans IndexedDB (`comet-invite`) : la box les efface dès qu'ils sont
//     gardés ici ;
//   - la SAUVEGARDE chez le proche (décision du 22/11) : après chaque relève, une copie chiffrée
//     de ce qui est nouveau part dans la boîte « à garder » de la box du proche ;
//   - le carnet SCELLÉ pour la clé du compte, confié au central : un autre appareil du compte
//     peut le rouvrir et REPRENDRE la réception (téléphone perdu ou remplacé).
//
// Un seul appareil reçoit à la fois. Celui qui reprend l'annonce au central (`reprendre`) ;
// l'ancien le découvre à sa relève suivante (le carnet du central porte un autre numéro
// d'appareil, ou sa propre écriture est refusée) et cesse de recevoir, sans rien fermer.

import { api } from './api.js';
import { signerDescripteur } from './depot.js';
import {
  nouveauCarnet, essayerInvitation, boitesPour, relever, fermerTout,
  ouvrirSauvegarde, sauvegarder, effacerDeSauvegarde, restaurerSauvegarde, scellerCarnet, ouvrirCarnet,
} from './invite.js';
import { tr } from './i18n.js';

const JOUR = 86_400_000;
/** Un descripteur déjà signé resservit tant qu'il lui reste au moins ce délai (comme depot-app.js). */
const MARGE_REEMISSION = 30 * JOUR;
const EVENEMENT = 'comet:invite';
const min = (x) => String(x || '').trim().toLowerCase();
const CLE_CARNET = (moi) => `comet.invite:${min(moi)}`;
const CLE_ETAT = (moi) => `comet.invite.releve:${min(moi)}`;
const CLE_SIGNAL = (moi) => `comet.invite.signal:${min(moi)}`;
const CLE_APPAREIL = (moi) => `comet.invite.appareil:${min(moi)}`;
/** { le, sauves, tropGros, statut, aEffacer: [id], essaiOuverture, publie, rattrapage?: { jusqua, curseur } } */
const CLE_SAUVEGARDE = (moi) => `comet.invite.sauvegarde:${min(moi)}`;
/** La date à laquelle un autre appareil a repris la réception (cet appareil a cessé de recevoir). */
const CLE_REMPLACE = (moi) => `comet.invite.remplace:${min(moi)}`;
/** L'appareil se signale au serveur au plus toutes les 6 heures (le serveur l'oublie après 7 jours). */
const SIGNAL_MS = 6 * 3_600_000;
/** Une box qui n'a pas pu ouvrir la sauvegarde est réessayée au plus toutes les 6 heures. */
const REESSAI_SAUVEGARDE_MS = 6 * 3_600_000;
/**
 * Après une reprise, l'ancien appareil peut encore relever une fois avant de s'apercevoir qu'il
 * est remplacé ; ce qu'il relève part dans la même sauvegarde. Pendant une heure, le nouvel
 * appareil relit donc aussi ce qui arrive dans la sauvegarde, pour ne rien laisser derrière.
 */
const RATTRAPAGE_MS = 3_600_000;
const central = () => window.location.origin;

const lireJson = (cle) => { try { return JSON.parse(localStorage.getItem(cle) || 'null'); } catch { return null; } };
const signaler = () => { try { window.dispatchEvent(new CustomEvent(EVENEMENT)); } catch { /* hors navigateur */ } };

/** Appelle `cb` à chaque changement (carnet, relève, message lu ou effacé). Rend de quoi se désabonner. */
export function suivreInvite(cb) {
  window.addEventListener(EVENEMENT, cb);
  return () => window.removeEventListener(EVENEMENT, cb);
}

// ── Disponibilité ────────────────────────────────────────────────────────────
// Le dépôt opaque n'existe sur le serveur que si son administrateur l'a activé ; sans lui, rien
// de tout ceci ne s'affiche. Une réponse positive est gardée, une négative relue au besoin.
let disponible = null;
export function depotDisponible() {
  if (!disponible) {
    disponible = fetch('/api/depot/v1/etat').then((r) => r.ok).catch(() => false)
      .then((ok) => { if (!ok) disponible = null; return ok; });
  }
  return disponible;
}

// ── Le compte : clé publique pour sceller le carnet ──────────────────────────
const clesPubliques = new Map(); // moi → clé publique RSA du compte (AppShell la donne)
const clePublique = (moi) => clesPubliques.get(min(moi)) || null;

/** Le numéro de cet appareil pour la réception chez un proche (tiré une fois, gardé ici). */
function appareil(moi) {
  let a = localStorage.getItem(CLE_APPAREIL(moi));
  if (!/^[0-9a-f]{32}$/.test(String(a))) {
    a = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(CLE_APPAREIL(moi), a);
  }
  return a;
}

// ── Carnet ───────────────────────────────────────────────────────────────────
export function carnetInvite(moi) {
  const c = lireJson(CLE_CARNET(moi));
  return c && c.v === 1 && c.moi === min(moi) ? c : null;
}
function garderCarnet(c) {
  localStorage.setItem(CLE_CARNET(c.moi), JSON.stringify(c));
  majSauvegarde(c.moi, { publie: false });
  signaler();
}

/** L'état de la sauvegarde sur cet appareil (voir CLE_SAUVEGARDE). */
export const etatSauvegarde = (moi) => lireJson(CLE_SAUVEGARDE(moi)) || {};
function majSauvegarde(moi, champs) {
  localStorage.setItem(CLE_SAUVEGARDE(moi), JSON.stringify({ ...etatSauvegarde(moi), ...champs }));
}
/** La date à laquelle un autre appareil a repris la réception, ou null. */
export const remplaceLe = (moi) => localStorage.getItem(CLE_REMPLACE(moi));

/**
 * Un autre appareil a repris la réception : celui-ci cesse de recevoir. On n'efface ni ne ferme
 * rien chez le proche (les boîtes sont désormais celles de l'autre appareil) ; les messages déjà
 * reçus restent ici.
 */
function remplace(moi) {
  localStorage.removeItem(CLE_CARNET(moi));
  localStorage.removeItem(CLE_ETAT(moi));
  localStorage.removeItem(CLE_SAUVEGARDE(moi));
  localStorage.removeItem(CLE_SIGNAL(moi));
  localStorage.setItem(CLE_REMPLACE(moi), new Date().toISOString());
  signaler();
}

/**
 * Confie le carnet, scellé pour le compte, au central. Sans clé publique (pas encore connue),
 * on réessaiera à la relève suivante. Rend false si un autre appareil a repris la réception.
 */
async function publierCarnet(moi, { reprendre = false } = {}) {
  const c = carnetInvite(moi);
  const pub = clePublique(moi);
  if (!c || !pub) return true;
  try {
    await api.put('/depot/v1/invite/carnet', { scelle: await scellerCarnet(c, pub), appareil: appareil(moi), reprendre });
    majSauvegarde(moi, { publie: true });
    return true;
  } catch (e) {
    if (e?.status === 409) { remplace(moi); return false; }
    return true; // réseau, serveur : on réessaiera
  }
}

/**
 * Dire au serveur que cet appareil relève (services/depot.js, `depot_invites`) : tant qu'il le
 * sait, il ne garde pas de seconde copie de ce que nos correspondants nous déposent. Muet plus de
 * 7 jours, il recommence à en garder une : rien ne se perd si cet appareil disparaît.
 */
async function signalerAuServeur(moi, actif, { force = false } = {}) {
  const dernier = Number(localStorage.getItem(CLE_SIGNAL(moi)) || 0);
  if (actif && !force && Date.now() - dernier < SIGNAL_MS) return;
  await api.post('/depot/v1/invite', { actif });
  if (actif) localStorage.setItem(CLE_SIGNAL(moi), String(Date.now()));
  else localStorage.removeItem(CLE_SIGNAL(moi));
}

/** Accepte une invitation (texte collé ou lu dans un QR code). Lève une erreur lisible. */
export async function accepterInvitation(texte, moi) {
  if (carnetInvite(moi)) throw new Error(tr("Cet appareil reçoit déjà chez un proche : arrêtez d’abord."));
  let c = await nouveauCarnet({ texte, moi });
  await essayerInvitation(c);
  // La sauvegarde tout de suite si la box la connaît ; sinon on réessaiera plus tard (la box se
  // met à jour seule) et l'interface le dit.
  try { c = await ouvrirSauvegarde(c); } catch (e) { majSauvegarde(moi, { essaiOuverture: Date.now(), statut: e.statut ?? 0 }); }
  localStorage.removeItem(CLE_REMPLACE(moi));
  garderCarnet(c);
  await publierCarnet(moi, { reprendre: true });
  await signalerAuServeur(moi, true, { force: true }).catch(() => {});
  relancer(moi);
  return c;
}

// ── Reprendre sur cet appareil ───────────────────────────────────────────────
/**
 * Le central garde-t-il un carnet pour ce compte ? Rend `{ appareil, majLe }` ou null. Sert à
 * proposer la reprise sur un appareil qui n'a pas de carnet.
 */
export async function carnetAuServeur() {
  try { return await api.get('/depot/v1/invite/carnet?entete=1'); } catch { return null; }
}

/**
 * Reprend la réception chez le proche sur CET appareil : rouvre le carnet scellé avec la clé
 * privée du compte, le réclame au central (l'autre appareil cessera de recevoir), puis relit la
 * sauvegarde. `progres(n)` suit la relecture. Rend `{ restaures, statut }`.
 */
export async function reprendreInvite(moi, clePrivee, { progres } = {}) {
  if (carnetInvite(moi)) throw new Error(tr("Cet appareil reçoit déjà chez un proche."));
  if (!clePrivee) throw new Error(tr("Déverrouillez d’abord votre compte sur cet appareil."));
  const { scelle } = await api.get('/depot/v1/invite/carnet');
  const c = await ouvrirCarnet(scelle, clePrivee, moi);
  localStorage.removeItem(CLE_REMPLACE(moi));
  localStorage.setItem(CLE_CARNET(c.moi), JSON.stringify(c));
  await api.put('/depot/v1/invite/carnet', { scelle, appareil: appareil(moi), reprendre: true });
  const r = await restaurerSauvegarde(c, { garder: (m) => garderMessage(moi, m, { lu: true, sauve: true }), progres });
  majSauvegarde(moi, { publie: true, le: new Date().toISOString(), statut: r.statut, rattrapage: { jusqua: Date.now() + RATTRAPAGE_MS, curseur: r.curseur } });
  await signalerAuServeur(moi, true, { force: true }).catch(() => {});
  signaler();
  relancer(moi);
  return { restaures: r.restaures, statut: r.statut };
}

// ── Donner un droit de dépôt ─────────────────────────────────────────────────
const ouvertures = new Map(); // adresse → promesse : une seule ouverture à la fois par correspondant
/**
 * Le descripteur à glisser dans un message écrit à `pour`, ou null (pas de carnet, box du proche
 * éteinte, invitation retirée…). Ne lève jamais : un envoi ne doit pas échouer pour ça.
 */
export async function descripteurInvite({ pour, identite, moi, maintenant = Date.now() }) {
  const carnet = carnetInvite(moi);
  const a = min(pour);
  if (!carnet || !identite?.privee || !a) return null;
  const deja = carnet.correspondants?.[a]?.descripteur;
  if (deja && Date.parse(deja.expire) - maintenant > MARGE_REEMISSION) return deja;
  const cle = `${carnet.moi}|${a}`;
  if (!ouvertures.has(cle)) {
    ouvertures.set(cle, (async () => {
      try {
        const r = await boitesPour(carnet, a, {
          central: central(),
          creerAuCentral: (corps) => api.post('/depot/v1/boites', corps),
        });
        const d = await signerDescripteur({ identite, ...r.descripteur, maintenant: new Date(maintenant) });
        // Relire le carnet : une autre ouverture (un autre correspondant) a pu l'écrire entre-temps.
        const actuel = carnetInvite(moi);
        if (!actuel || actuel.code !== carnet.code) return null; // parti ou changé de proche pendant ce temps
        garderCarnet({ ...actuel, correspondants: { ...actuel.correspondants, [a]: { ...r.carnet.correspondants[a], descripteur: d } } });
        publierCarnet(moi).catch(() => {});
        return d;
      } catch {
        return null;
      } finally {
        ouvertures.delete(cle);
      }
    })());
  }
  return ouvertures.get(cle);
}

// ── Messages gardés sur cet appareil ─────────────────────────────────────────
const BASE = 'comet-invite';
const MAGASIN = 'messages';
let base = null;
function ouvrirBase() {
  if (!base) {
    base = new Promise((ok, ko) => {
      const r = indexedDB.open(BASE, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(MAGASIN, { keyPath: 'cle' }).createIndex('moi', 'moi');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => { base = null; ko(r.error); };
    });
  }
  return base;
}
async function transaction(mode, fn) {
  const db = await ouvrirBase();
  return new Promise((ok, ko) => {
    const t = db.transaction(MAGASIN, mode);
    let resultat;
    Promise.resolve(fn(t.objectStore(MAGASIN), (v) => { resultat = v; })).catch(ko);
    t.oncomplete = () => ok(resultat);
    t.onerror = () => ko(t.error);
    t.onabort = () => ko(t.error || new Error(tr("Écriture annulée.")));
  });
}
const demande = (req) => new Promise((ok, ko) => { req.onsuccess = () => ok(req.result); req.onerror = () => ko(req.error); });

/**
 * Range un message relevé (ou relu dans la sauvegarde). Rend true s'il est nouveau (l'autre copie
 * d'un même message rend false). `sauve` : déjà dans la sauvegarde chez le proche.
 */
async function garderMessage(moi, m, { lu = false, sauve = false } = {}) {
  return transaction('readwrite', async (s, rendre) => {
    const cle = `${min(moi)}|${m.id}`;
    if (await demande(s.get(cle))) { rendre(false); return; }
    s.put({ ...m, cle, moi: min(moi), lu, sauve });
    rendre(true);
  });
}

const quand = (m) => Date.parse(m.envoyeLe || '') || Date.parse(String(m.recuLe || '').replace(' ', 'T') + 'Z') || 0;
export async function messagesInvite(moi) {
  if (typeof indexedDB === 'undefined') return [];
  const tous = await transaction('readonly', async (s, rendre) => rendre(await demande(s.index('moi').getAll(min(moi)))));
  return (tous || []).sort((x, y) => quand(y) - quand(x));
}
export async function marquerLuInvite(moi, id, lu = true) {
  await transaction('readwrite', async (s) => {
    const m = await demande(s.get(`${min(moi)}|${id}`));
    if (m && m.lu !== lu) s.put({ ...m, lu });
  });
  signaler();
}
/** Efface un message de cet appareil, puis (à la prochaine occasion) de la sauvegarde chez le proche. */
export async function supprimerMessageInvite(moi, id) {
  await transaction('readwrite', (s) => { s.delete(`${min(moi)}|${id}`); });
  const e = etatSauvegarde(moi);
  majSauvegarde(moi, { aEffacer: [...new Set([...(e.aEffacer || []), id])] });
  signaler();
  if (carnetInvite(moi)?.sauvegarde) passerSauvegarde(moi).catch(() => {});
}

// ── Sauvegarde chez le proche ────────────────────────────────────────────────
let passage = null;
/**
 * Un passage de sauvegarde : ouvrir la boîte « à garder » si ce n'est pas fait, y retirer ce qui
 * a été effacé ici, y déposer ce qui n'y est pas encore. Un passage à la fois ; les limites du
 * cœur (40 dépôts) laissent le reste au passage suivant.
 */
function passerSauvegarde(moi) {
  if (!passage) {
    passage = (async () => {
      let carnet = carnetInvite(moi);
      if (!carnet) return;
      let e = etatSauvegarde(moi);
      if (!carnet.sauvegarde && Date.now() - (e.essaiOuverture || 0) > REESSAI_SAUVEGARDE_MS) {
        try {
          carnet = await ouvrirSauvegarde(carnet);
          const actuel = carnetInvite(moi);
          if (!actuel || actuel.code !== carnet.code) return;
          garderCarnet({ ...actuel, sauvegarde: carnet.sauvegarde });
          majSauvegarde(moi, { statut: null, essaiOuverture: 0 });
        } catch (x) {
          majSauvegarde(moi, { essaiOuverture: Date.now(), statut: x.statut ?? 0 });
        }
        carnet = carnetInvite(moi);
        if (!carnet) return;
      }
      // Le carnet part au central même sans sauvegarde : il suffit déjà à reprendre la réception.
      if (!etatSauvegarde(moi).publie) { if (!(await publierCarnet(moi))) return; }
      if (!carnet.sauvegarde) return;

      e = etatSauvegarde(moi);
      if (e.aEffacer?.length) {
        const r = await effacerDeSauvegarde(carnet, e.aEffacer);
        const reste = (etatSauvegarde(moi).aEffacer || []).filter((id) => !r.effaces.includes(id));
        majSauvegarde(moi, { aEffacer: reste });
        if (r.statut) { majSauvegarde(moi, { statut: r.statut }); return; }
      }
      const tous = await messagesInvite(moi);
      const aSauver = tous.filter((m) => !m.sauve).reverse(); // les plus anciens d'abord
      const r = await sauvegarder(carnet, aSauver);
      const marques = new Map([...r.sauves.map((id) => [id, true]), ...r.tropGros.map((id) => [id, 'trop-gros'])]);
      if (marques.size) {
        await transaction('readwrite', async (s) => {
          for (const [id, v] of marques) {
            const m = await demande(s.get(`${min(moi)}|${id}`));
            if (m) s.put({ ...m, sauve: v });
          }
        });
      }
      const restants = aSauver.length - marques.size;
      majSauvegarde(moi, {
        le: new Date().toISOString(),
        statut: r.statut,
        enAttente: Math.max(restants, 0),
        tropGros: tous.filter((m) => m.sauve === 'trop-gros').length + r.tropGros.length,
      });
    })().catch(() => {}).finally(() => { passage = null; signaler(); });
  }
  return passage;
}

/** Pendant l'heure qui suit une reprise : relire ce que l'ancien appareil a pu sauvegarder. */
async function rattraper(moi, carnet) {
  const e = etatSauvegarde(moi);
  if (!e.rattrapage || !carnet.sauvegarde) return;
  if (Date.now() > e.rattrapage.jusqua) { majSauvegarde(moi, { rattrapage: null }); return; }
  const r = await restaurerSauvegarde(carnet, {
    apres: e.rattrapage.curseur, garder: (m) => garderMessage(moi, m, { lu: false, sauve: true }),
  });
  majSauvegarde(moi, { rattrapage: { ...e.rattrapage, curseur: r.curseur } });
}

// ── Relever ──────────────────────────────────────────────────────────────────
let releve = null;
/** Relève les boîtes chez le proche (une relève à la fois). Rend null s'il n'y a pas de carnet. */
export function releverInvite(moi) {
  if (!carnetInvite(moi)) return Promise.resolve(null);
  if (!releve) {
    releve = (async () => {
      try {
        // D'abord : cet appareil est-il toujours celui qui reçoit ? Relever à la place de
        // l'appareil qui a repris lui volerait des messages.
        const ent = await carnetAuServeur();
        if (ent?.appareil && ent.appareil !== appareil(moi)) { remplace(moi); return null; }
        if (!ent && clePublique(moi)) { if (!(await publierCarnet(moi))) return null; }
        const carnet = carnetInvite(moi);
        if (!carnet) return null;
        const r = await relever(carnet, { central: central(), garder: (m) => garderMessage(carnet.moi, m) });
        localStorage.setItem(CLE_ETAT(moi), JSON.stringify({ le: new Date().toISOString(), ...r }));
        await signalerAuServeur(moi, true).catch(() => {});
        await rattraper(moi, carnet).catch(() => {});
        passerSauvegarde(moi);
        return r;
      } catch (e) {
        localStorage.setItem(CLE_ETAT(moi), JSON.stringify({ le: new Date().toISOString(), echec: e.message || String(e) }));
        throw e;
      } finally {
        signaler();
      }
    })().finally(() => { releve = null; });
  }
  return releve;
}
/** { le, nouveaux, ecartes, erreurs } de la dernière relève, ou { le, echec }, ou null. */
export const derniereReleve = (moi) => lireJson(CLE_ETAT(moi));

let minuteur = null;
/**
 * Relève tout de suite, puis chaque minute tant que l'application est ouverte (AppShell).
 * `clePublique` : celle du compte, pour sceller le carnet confié au central.
 */
export function releverRegulierement(moi, { clePublique: pub = null } = {}) {
  if (pub) clesPubliques.set(min(moi), pub);
  const tour = () => { if (carnetInvite(moi)) releverInvite(moi).catch(() => {}); };
  tour();
  const t = setInterval(tour, 60_000);
  const visible = () => { if (document.visibilityState === 'visible') tour(); };
  document.addEventListener('visibilitychange', visible);
  minuteur = tour;
  return () => { clearInterval(t); document.removeEventListener('visibilitychange', visible); minuteur = null; };
}
function relancer(moi) { if (minuteur) minuteur(); else releverInvite(moi).catch(() => {}); }

// ── Partir ───────────────────────────────────────────────────────────────────
/**
 * Ne plus recevoir chez ce proche. Relève d'abord ce qui attend, ferme toutes les boîtes (la
 * sauvegarde comprise), oublie le carnet ici et au central. Les messages déjà relevés restent
 * sur cet appareil. Les correspondants qui avaient un droit de dépôt trouveront des boîtes
 * fermées : leurs messages repartiront par le serveur.
 */
export async function quitterInvite(moi) {
  const carnet = carnetInvite(moi);
  if (!carnet) return;
  await releverInvite(moi).catch(() => {});
  if (!carnetInvite(moi)) return; // un autre appareil avait repris : ses boîtes ne sont pas à fermer d'ici
  // Le serveur garde de nouveau une copie AVANT que les boîtes ferment : un message déposé entre
  // les deux existe alors au serveur, jamais dans une boîte qu'on efface.
  await signalerAuServeur(moi, false).catch(() => {});
  await fermerTout(carnet, { central: central() });
  await api.post('/depot/v1/invite/carnet/oublier', { appareil: appareil(moi) }).catch(() => {});
  localStorage.removeItem(CLE_CARNET(moi));
  localStorage.removeItem(CLE_ETAT(moi));
  localStorage.removeItem(CLE_SAUVEGARDE(moi));
  signaler();
}
