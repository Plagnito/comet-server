// Fédération — modifier un fichier partagé depuis un autre serveur (docs/stockage-et-fichiers.md, L9).
//
// Le fichier reste chez son propriétaire (serveur A). Le membre (serveur B) à qui il a donné la
// modification peut le renommer et en remplacer le contenu ; chaque envoi fait une version, au
// nom de son adresse complète. L'espace occupé est celui du PROPRIÉTAIRE. A revérifie le droit à
// chaque appel, paquets compris : un droit retiré arrête un envoi en cours.
//
// Le contenu passe par B sans y être écrit : un paquet à la fois, en mémoire, puis A.
import { Readable } from 'node:stream';
import express from 'express';
import { db } from '../db.js';
import { ErreurFederation, appelSigne, saitFaire } from './pairs.js';
import { adresseDe, raisonLisible } from './service.js';
import {
  accesDistant, demandeur, vuePour, appelPour, verdict, partageDe, vueSure, pourAppareil, ErreurDistante, texte,
} from './fichiers.js';
import {
  AVEC_TAILLE, idValide, metaValide, vue, elaguerVersions, renommerNoeud, listerVersions, restaurerVersion, creerNoeud, retirerVide, jeterNoeud, arreterEnvoisHorsDroit,
} from '../services/fichiers.js';
import {
  demanderEnvoi, lireEnvoi, vueEnvoi, ecrirePaquet, abandonnerEnvoi, envoisDe, envoisDans, publierVersion, changerBase,
} from '../services/fichiers-envois.js';

/** Ce que ce serveur annonce dans /.well-known/comet quand il sait faire tout ceci. */
export const CAPACITE_ECRITURE = 'fichiers-ecriture';
/** Un paquet relayé, en-tête compris (l'appareil en envoie de ~16 Mo). */
export const PAQUET_RELAIS_MAX = 20 * 1024 * 1024;
const ENTETE_MAX = 4096;
const TRANCHE_MAX = 4 * 1024 * 1024;

// Un paquet est tenu en mémoire le temps d'être signé ou vérifié : peu à la fois (un Raspberry Pi
// doit y survivre). Au-delà, « réessayez » : l'appareil sait attendre. Les paquets reçus d'un autre
// serveur et ceux que nos membres envoient ont des places à part, et personne n'en prend plus de
// deux : une connexion lente tient la sienne longtemps, elle ne doit pas arrêter les autres.
export function placesLimitees(total, parPersonne = total) {
  const enVol = new Map(); let n = 0;
  return async (qui, faire, refus) => {
    const siens = enVol.get(qui) || 0;
    if (n >= total || siens >= parPersonne) throw refus();
    n += 1; enVol.set(qui, siens + 1);
    try { return await faire(); } finally {
      n -= 1;
      const reste = enVol.get(qui) - 1;
      if (reste) enVol.set(qui, reste); else enVol.delete(qui);
    }
  };
}
const aRelayer = placesLimitees(8, 2);
/** Paquets reçus d'un autre serveur. `qui` : son domaine. */
export const aRecevoir = placesLimitees(6, 2);
/** Ce serveur a-t-il au moins un envoi ouvert ici ? Sinon, ses paquets ne méritent pas une place. */
export const attendUnPaquet = (domaine) => !!db.prepare(`SELECT 1 FROM fichiers_envois e JOIN users u ON u.id = e.auteur_id
  WHERE u.distant_domaine = ? LIMIT 1`).get(domaine);
const lireOctets = express.raw({ type: () => true, limit: PAQUET_RELAIS_MAX });
/**
 * Lit le corps brut d'une requête (borné) ; à n'appeler qu'une fois la requête admise. Une place est
 * tenue pendant ce temps : 15 s, plus ce qu'il faut à une ligne lente (32 Ko/s) pour sa longueur.
 */
export const lireCorps = (req, res) => new Promise((ok, non) => {
  const longueur = Math.min(Number(req.get('Content-Length')) || PAQUET_RELAIS_MAX, PAQUET_RELAIS_MAX);
  const butoir = setTimeout(() => { non(new ErreurFederation('Paquet trop lent à arriver.', 'debit', 408)); req.destroy(); }, 15_000 + longueur / 32);
  lireOctets(req, res, (e) => { clearTimeout(butoir); if (e) non(e); else ok(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)); });
});

// ═══════════════════════════════ Côté A : le propriétaire ═════════════════════════

// Un compte sans adresse fédérée garde pour lui celle de sa connexion : son nom suffit.
const adressePublique = (u) => (u.distant_domaine ? u.email : adresseDe(u) || '');

// Les refus des services (quota, conflit, position…) dits à l'autre serveur, avec ce que
// l'appareil doit savoir pour continuer.
function traduire(e) {
  if (e instanceof ErreurFederation || !e?.status) return e;
  const quota = e.status === 413 && (e.code === 'quota_organisation' || /quota|organisation/i.test(e.message));
  return Object.assign(new ErreurFederation(
    quota ? 'La personne qui partage ce fichier n’a plus assez de place pour cette version.' : e.message,
    quota ? 'quota' : e.code || 'refus', e.status,
  ), { recu: e.recu, versionActuelle: e.versionActuelle, par: e.parUtilisateur ? adressePublique(e.parUtilisateur) || e.parUtilisateur.display_name || undefined : undefined });
}
const traduit = (faire) => { try { return faire(); } catch (e) { throw traduire(e); } };

const vueDe = (emetteur, pour, a) => vuePour(demandeur(emetteur, pour).id, a.noeud.id) || vue(db.prepare(`${AVEC_TAILLE} WHERE n.id = ?`).get(a.noeud.id), { parent: null, partages: 0, droit: a.droit });

export function servirRenommer(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  if (!metaValide(o)) throw new ErreurFederation('Nom chiffré mal formé.', 'requete');
  if (o.base !== undefined && typeof o.base !== 'string') throw new ErreurFederation('Nom de départ mal formé.', 'requete');
  traduit(() => renommerNoeud(a.noeud.id, o, o.base));
  return { element: vueDe(emetteur, o.pour, a) };
}

/** Un nouvel élément dans un dossier partagé. Il est au propriétaire du dossier, comme sa place. */
export function servirCreer(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.dossier, 'ecriture');
  const n = traduit(() => creerNoeud(demandeur(emetteur, o.pour).id, o.element, a.noeud));
  return { element: vue(n, { parent: null, partages: 0, droit: a.droit }) };
}

/** À la corbeille du propriétaire, qui seul peut l'en sortir. */
export function servirJeter(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  traduit(() => jeterNoeud(demandeur(emetteur, o.pour).id, a, o.versionBase));
  arreterEnvoisHorsDroit(a.noeud.id);
  return { ok: true };
}

export function servirRetirerVide(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  if (!retirerVide(demandeur(emetteur, o.pour).id, a.noeud)) throw new ErreurFederation('Ce fichier a déjà un contenu.', 'refus', 409);
  return { ok: true };
}

/** Ses envois inachevés dans un dossier partagé, avec l'élément visé par chacun. */
export function servirEnvoisDossier(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.dossier, 'ecriture');
  const lire = db.prepare(`${AVEC_TAILLE} WHERE n.id = ?`);
  return {
    envois: envoisDans(demandeur(emetteur, o.pour).id, a.noeud.id)
      .map((e) => ({ ...vueEnvoi(e), element: vue(lire.get(e.noeud_id), { parent: null, partages: 0, droit: a.droit }) })),
  };
}

export function servirVersions(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element);
  return listerVersions(a.noeud, adressePublique);
}

export function servirRestaurer(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  if (!Number.isSafeInteger(o.version) || !restaurerVersion(a.noeud.id, o.version)) throw new ErreurFederation('Version introuvable.', 'introuvable', 404);
  return { element: vueDe(emetteur, o.pour, a) };
}

export function servirEnvois(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  return { envois: envoisDe(demandeur(emetteur, o.pour).id, a.noeud.id).map(vueEnvoi) };
}

export function servirOuvrirEnvoi(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.element, 'ecriture');
  if (o?.envoi?.chiffrement?.tranche > TRANCHE_MAX) throw new ErreurFederation('Tranches trop grandes pour passer d’un serveur à l’autre.', 'requete');
  return traduit(() => ({
    envoi: vueEnvoi(demanderEnvoi(a.noeud, demandeur(emetteur, o.pour).id, o.envoi, { compteId: a.noeud.proprietaire_id })),
  }));
}

// L'envoi demandé, s'il est bien à cette personne et qu'elle a encore le droit de modifier.
function sonEnvoi(emetteur, o) {
  const m = demandeur(emetteur, o?.pour);
  const e = m && typeof o.envoi === 'string' ? lireEnvoi(o.envoi) : null;
  if (!e || e.auteur_id !== m.id) throw new ErreurFederation('Envoi introuvable ou abandonné.', 'envoi_perdu', 404);
  accesDistant(emetteur, o.pour, e.noeud_id, 'ecriture');
  return e;
}

export const servirEnvoi = (emetteur, o) => ({ envoi: vueEnvoi(sonEnvoi(emetteur, o)) });
export function servirAbandon(emetteur, o) { abandonnerEnvoi(sonEnvoi(emetteur, o)); return { ok: true }; }

/**
 * Un paquet : une ligne JSON ({ pour, envoi, debut, versionBase? }), un saut de ligne, puis les
 * octets chiffrés. Tout est dans le corps, donc couvert par la signature.
 */
export async function servirPaquet(emetteur, corps) {
  const fin = corps.subarray(0, ENTETE_MAX).indexOf(10);
  let o = null;
  try { o = fin > 0 ? JSON.parse(corps.toString('utf8', 0, fin)) : null; } catch { /* */ }
  if (!o) throw new ErreurFederation('Paquet mal formé.', 'requete');
  let e = sonEnvoi(emetteur, o);
  const octets = corps.subarray(fin + 1);
  const flux = Readable.from([octets]);
  flux.get = (n) => (n.toLowerCase() === 'content-length' ? String(octets.length) : undefined);
  try {
    if (o.versionBase !== undefined) e = changerBase(e, o.versionBase);
    const r = await ecrirePaquet(flux, e, typeof o.debut === 'number' ? o.debut : NaN, publierVersion(e.noeud_id, e.auteur_id));
    if (!r.termine) return { recu: r.recu, taille: r.taille };
    elaguerVersions(e.noeud_id);
    return { ok: true, termine: true, recu: r.recu, ...r.resultat };
  } catch (err) {
    const t = traduire(err);
    if (t instanceof ErreurFederation) t.recu = lireEnvoi(e.id)?.recu ?? null;
    throw t;
  }
}

// ═══════════════════════════════ Côté B : le membre ═══════════════════════════════

const perdu = () => new ErreurDistante('Réponse illisible du serveur du propriétaire.');
async function demander(userId, domaine, chemin, objet) {
  const rep = await appelPour(userId, domaine, `/v1/fichiers/${chemin}`, objet);
  // Un serveur plus ancien ne connaît pas ces chemins : il répond 401 (sa route suivante demande
  // une session), ce qui se lirait « signature refusée ». Dire la vraie raison.
  if ((rep.statut === 401 || rep.statut === 404) && !(await saitFaire(domaine, CAPACITE_ECRITURE).catch(() => true))) {
    throw new ErreurDistante(`Le serveur ${domaine} n’est pas encore à jour : ce fichier peut seulement y être lu.`, 409);
  }
  return verdict(rep, domaine);
}
const entier = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const texteCourt = (v, max = 320) => texte(v, max);
const ID_ENVOI = /^[A-Za-z0-9_-]{16,64}$/;
const exigerId = (id) => { if (!idValide(id)) throw new ErreurDistante('Fichier introuvable.', 404); return id; };
const exigerEnvoi = (id) => { if (!ID_ENVOI.test(String(id))) throw new ErreurDistante('Envoi introuvable ou abandonné.', 404, { code: 'envoi_perdu' }); return id; };

// Ce qu'on rend à l'appareil : la forme attendue, rien de ce que A ajouterait.
function envoiSur(e, noeudId = null) {
  const c = e?.chiffrement;
  if (!e || !ID_ENVOI.test(String(e.id)) || entier(e.taille) === null || entier(e.recu) === null
    || c?.v !== 1 || typeof c.sel !== 'string' || c.sel.length > 64 || !entier(c.tranche) || (noeudId && e.noeud !== noeudId)) return null;
  const b64 = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);
  return {
    id: e.id, noeud: String(e.noeud), taille: e.taille, recu: e.recu, chiffrement: { v: 1, sel: c.sel, tranche: c.tranche },
    empreinte: b64(e.empreinte, 4096), empreinteIv: b64(e.empreinteIv, 64), creeLe: texteCourt(e.creeLe, 40), majLe: texteCourt(e.majLe, 40),
  };
}
function elementRendu(userId, domaine, json) {
  const el = vueSure({ ...json.element });
  if (!el) throw perdu();
  // La clé rendue par A est celle du dossier parent quand l'élément y est rangé : l'appareil a
  // déjà la sienne, et la garde.
  return { noeud: pourAppareil(partageDe(userId, domaine), el) };
}

export const renommerDistant = async (userId, domaine, id, b) => elementRendu(userId, domaine,
  await demander(userId, domaine, 'renommer', { element: exigerId(id), meta: b?.meta, metaIv: b?.metaIv, base: b?.base }));

export const creerDistant = async (userId, domaine, b) => elementRendu(userId, domaine,
  await demander(userId, domaine, 'creer', { dossier: exigerId(b?.parent), element: { type: b.type, meta: b.meta, metaIv: b.metaIv, cle: b.cle } }));

export const jeterDistant = async (userId, domaine, id, b) => {
  await demander(userId, domaine, 'jeter', { element: exigerId(id), versionBase: b?.versionBase });
  return { ok: true };
};

export const retirerVideDistant = async (userId, domaine, id) => {
  await demander(userId, domaine, 'retirer-vide', { element: exigerId(id) });
  return { ok: true };
};

export async function envoisDuDossierDistant(userId, domaine, dossier) {
  const json = await demander(userId, domaine, 'envois-dossier', { dossier: exigerId(dossier) });
  const r = partageDe(userId, domaine);
  return {
    envois: (Array.isArray(json.envois) ? json.envois : []).map((e) => {
      const envoi = envoiSur(e); const el = vueSure(e?.element);
      return envoi && el && el.id === envoi.noeud ? { ...envoi, noeud: pourAppareil(r, el) } : null;
    }).filter(Boolean),
  };
}

export const restaurerDistant = async (userId, domaine, id, version) => elementRendu(userId, domaine,
  await demander(userId, domaine, 'restaurer', { element: exigerId(id), version: Number(version) }));

export async function versionsDistantes(userId, domaine, id) {
  const json = await demander(userId, domaine, 'versions', { element: exigerId(id) });
  return {
    versions: (Array.isArray(json.versions) ? json.versions : []).slice(0, 100).filter((v) => entier(v?.id) !== null).map((v) => ({
      id: v.id, taille: entier(v.taille), creeLe: texteCourt(v.creeLe, 40), courante: v.courante === true,
      auteur: v.auteur ? { email: texteCourt(v.auteur.email), nom: texteCourt(v.auteur.nom, 80) } : null,
    })),
    max: entier(json.max) || 0,
  };
}

export async function envoisDistants(userId, domaine, id) {
  const json = await demander(userId, domaine, 'envois', { element: exigerId(id) });
  return { envois: (Array.isArray(json.envois) ? json.envois : []).map((e) => envoiSur(e, id)).filter(Boolean) };
}

export async function ouvrirEnvoiDistant(userId, domaine, id, b) {
  const { taille, chiffrement, empreinte, empreinteIv, versionBase } = b || {};
  const json = await demander(userId, domaine, 'envoi/ouvrir', { element: exigerId(id), envoi: { taille, chiffrement, empreinte, empreinteIv, versionBase } });
  const envoi = envoiSur(json.envoi, id);
  if (!envoi) throw perdu();
  return { envoi };
}

export async function envoiDistant(userId, domaine, eid) {
  const envoi = envoiSur((await demander(userId, domaine, 'envoi/etat', { envoi: exigerEnvoi(eid) })).envoi);
  if (!envoi) throw perdu();
  return { envoi };
}

export async function abandonDistant(userId, domaine, eid) {
  await demander(userId, domaine, 'envoi/abandonner', { envoi: exigerEnvoi(eid) });
  return { ok: true };
}

/** Relaie un paquet de la session vers A. Rend { statut, corps }. */
export async function paquetDistant(req, res, userId, domaine, eid) {
  exigerEnvoi(eid);
  const r = partageDe(userId, domaine);
  if (!r) throw new ErreurDistante('Partage introuvable.', 404);
  return aRelayer(userId, async () => {
    let octets;
    try { octets = await lireCorps(req, res); } catch (e) {
      throw new ErreurDistante(e.type === 'entity.too.large' ? 'Paquet trop grand pour cet envoi' : 'Paquet interrompu', e.type === 'entity.too.large' ? 413 : 400);
    }
    const base = req.get('X-Version-Base');
    const entete = { pour: r.adresse, envoi: eid, debut: Number(req.get('X-Debut')), ...(base === undefined ? {} : { versionBase: Number(base) }) };
    let rep;
    try {
      rep = await appelSigne(domaine, '/v1/fichiers/paquet', Buffer.concat([Buffer.from(`${JSON.stringify(entete)}\n`), octets]), { delai: 60_000 });
    } catch (e) { throw new ErreurDistante(raisonLisible(e, domaine)); }
    const json = verdict(rep, domaine);
    if (entier(json.recu) === null) throw perdu();
    return json.termine === true
      ? { statut: 201, corps: { ok: true, recu: json.recu, versionId: entier(json.versionId), taille: entier(json.taille) } }
      : { statut: 200, corps: { recu: json.recu, taille: entier(json.taille) } };
  }, () => new ErreurDistante('Beaucoup d’envois passent en ce moment : le vôtre va reprendre.', 429));
}
