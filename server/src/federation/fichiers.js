// Fédération — partager un fichier ou un dossier avec un membre d'un autre serveur
// (docs/stockage-et-fichiers.md, L8).
//
// Le fichier reste sur le serveur de son propriétaire (A). A garde le partage comme un autre :
// une ligne `fichiers_partages` dont le membre est le correspondant distant, avec la clé de
// l'élément enveloppée par l'appareil du propriétaire pour la clé publique de ce membre. Le
// serveur du membre (B) retient l'avis et relaie les lectures de sa session vers A, par des
// requêtes signées. Aucun des deux ne voit les noms ni le contenu.
//
// Première version : lecture seule.
import { existsSync } from 'node:fs';
import { db } from '../db.js';
import { notifyUser } from '../ws.js';
import { domaineLocal, decouper, DOMAINE_VALIDE, LIMITES } from './config.js';
import { ErreurFederation, appelSigne } from './pairs.js';
import { compteLocal, adresseDe, raisonLisible } from './service.js';
import {
  acces, auMoins, ancetres, idValide, vue, AVEC_TAILLE,
} from '../services/fichiers.js';
import { blobPath, touchTransfer } from '../services/attachment-storage.js';
import { streamBlob } from '../routes/attachments.js';

db.exec(`
  -- Chez B : ce que des comptes d'autres serveurs partagent avec nos comptes. La vue est celle
  -- que A nous a donnée la dernière fois (chiffrée : nom, type et clé ne s'ouvrent que sur
  -- l'appareil du membre) ; on la montre quand A ne répond pas.
  CREATE TABLE IF NOT EXISTS fichiers_partages_distants (
    membre_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    adresse          TEXT NOT NULL,          -- l'adresse fédérée du membre, telle que A la connaît
    domaine          TEXT NOT NULL,          -- le serveur du propriétaire (A)
    noeud_id         TEXT NOT NULL,
    proprietaire     TEXT NOT NULL,          -- adresse du propriétaire, chez A
    proprietaire_nom TEXT,
    vue              TEXT NOT NULL,          -- JSON
    recu_le          INTEGER NOT NULL,       -- ms epoch
    PRIMARY KEY (membre_id, domaine, noeud_id)
  );

  -- Chez A : avis à porter aux serveurs des membres (partage, retrait), réessayés.
  CREATE TABLE IF NOT EXISTS fichiers_avis_federation (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    domaine         TEXT NOT NULL,
    chemin          TEXT NOT NULL,
    charge          TEXT NOT NULL,
    etat            TEXT NOT NULL DEFAULT 'attente',   -- attente | livre | echec
    tentatives      INTEGER NOT NULL DEFAULT 0,
    prochain_essai  INTEGER NOT NULL,
    derniere_erreur TEXT,
    cree_le         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fichiers_avis_federation ON fichiers_avis_federation(etat, prochain_essai);
`);

export const PARTAGES_DISTANTS_MAX = 2000;        // par membre, chez B
const IDS_PAR_APPEL = 100;
const REPONSE_LISTE = 4 * 1024 * 1024;

const opaque = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9+/=:_-]+$/.test(v);
const texte = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, max) : '');
const entierOuNull = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const date = (v) => (typeof v === 'string' && v.length <= 40 ? v : null);

// ═══════════════════════════════ Côté A : le propriétaire ═══════════════════════════════

/** Le correspondant distant d'une adresse, s'il existe et a une clé (null sinon). */
export function membreDistant(adresse, domaine = null) {
  const p = decouper(adresse);
  if (!p) return null;
  const u = db.prepare('SELECT id, email, display_name, public_key, distant_domaine FROM users WHERE email = ? AND distant_domaine IS NOT NULL').get(p.adresse);
  if (!u || (domaine && u.distant_domaine !== domaine)) return null;
  return u;
}

// La vue d'un élément partagé avec un membre distant : la clé est celle enveloppée pour lui.
// null : rien n'est partagé avec lui sous cet identifiant ; { corbeille } : jeté, peut revenir.
function vuePour(membreId, id) {
  if (!idValide(id)) return null;
  const p = db.prepare('SELECT cle FROM fichiers_partages WHERE noeud_id = ? AND membre_id = ?').get(id, membreId);
  if (!p) return null;
  const n = db.prepare(`${AVEC_TAILLE} WHERE n.id = ?`).get(id);
  if (!n) return null;
  if (ancetres(id).some((x) => x.corbeille_le)) return { id, corbeille: true };
  // Ni le dossier où il range l'élément, ni le nombre de ses autres partages.
  return vue(n, { parent: null, cle: p.cle, partages: 0, droit: 'lecture' });
}

function mettreEnFile(domaine, chemin, charge) {
  const maintenant = Date.now();
  db.prepare('INSERT INTO fichiers_avis_federation (domaine, chemin, charge, prochain_essai, cree_le) VALUES (?, ?, ?, ?, ?)')
    .run(domaine, chemin, JSON.stringify(charge), maintenant, maintenant);
  setImmediate(() => { traiterAvis().catch((e) => console.error('[federation] avis fichiers :', e.message)); });
}

/** Après un partage vers un membre distant : l'annoncer à son serveur. */
export function annoncerPartage(noeudId, membre, proprietaire) {
  const de = adresseDe(proprietaire);
  const element = vuePour(membre.id, noeudId);
  if (!de || !element || element.corbeille) return;
  mettreEnFile(membre.distant_domaine, '/v1/fichiers/partage', {
    v: 1, pour: membre.email, de: { adresse: de, nom: proprietaire.display_name || '' }, element,
  });
}

/** Après un retrait : le dire à son serveur (il l'apprendrait aussi au prochain rafraîchissement). */
export function annoncerRetrait(noeudId, membre) {
  mettreEnFile(membre.distant_domaine, '/v1/fichiers/retrait', { v: 1, pour: membre.email, element: noeudId });
}

// Le membre au nom duquel le serveur `emetteur` demande : une adresse de CE serveur-là.
function demandeur(emetteur, pour) {
  const p = decouper(pour);
  if (!p || p.domaine !== emetteur) throw new ErreurFederation(`Le compte doit être une adresse de ${emetteur}.`, 'usurpation', 403);
  return membreDistant(p.adresse, emetteur);
}

const introuvable = () => new ErreurFederation('Fichier introuvable.', 'introuvable', 404);

export function servirElements(emetteur, o) {
  const ids = Array.isArray(o?.ids) ? o.ids : null;
  if (!ids || ids.length > IDS_PAR_APPEL) throw new ErreurFederation('Liste d’éléments invalide.', 'requete');
  const m = demandeur(emetteur, o.pour);
  const elements = {};
  for (const id of ids) if (typeof id === 'string') elements[id] = m ? vuePour(m.id, id) : null;
  return { elements };
}

// Ce que le membre distant peut lire : comme un membre local, en lecture seule.
function accesDistant(emetteur, pour, id) {
  const m = demandeur(emetteur, pour);
  const a = m && acces(m.id, id);
  if (!a || a.dansCorbeille || !auMoins(a.droit, 'lecture')) throw introuvable();
  return a;
}

export function servirDossier(emetteur, o) {
  const a = accesDistant(emetteur, o?.pour, o?.dossier);
  if (a.noeud.type !== 'dossier') throw new ErreurFederation('Ce n’est pas un dossier.', 'requete');
  const noeuds = db.prepare(`${AVEC_TAILLE} WHERE n.parent_id = ? AND n.corbeille_le IS NULL ORDER BY n.type, n.cree_le`).all(a.noeud.id);
  return { dossier: a.noeud.id, droit: 'lecture', noeuds: noeuds.map((n) => vue(n, { partages: 0 })) };
}

/** Le contenu chiffré d'un fichier, en flux. La réponse part d'ici (ou une erreur est levée). */
export function servirContenu(emetteur, o, req, res) {
  const a = accesDistant(emetteur, o?.pour, o?.element);
  const vid = o.version == null ? a.noeud.version_id : Number(o.version);
  const v = db.prepare('SELECT * FROM fichiers_versions WHERE id = ? AND noeud_id = ?').get(vid, a.noeud.id);
  if (!v) throw new ErreurFederation('Ce fichier n’a pas encore de contenu.', 'introuvable', 404);
  const chemin = blobPath(v.transfer_id);
  if (!existsSync(chemin)) throw new ErreurFederation('Contenu introuvable sur le disque.', 'introuvable', 404);
  touchTransfer(v.transfer_id);
  const debut = entierOuNull(o.debut);
  // streamBlob lit l'en-tête Range : c'est le corps signé qui le décide, pas un en-tête.
  req.headers.range = debut ? `bytes=${debut}-` : undefined;
  res.setHeader('X-Chiffrement', v.chiffrement);
  res.setHeader('X-Version', String(v.id));
  res.setHeader('Cache-Control', 'no-store');
  streamBlob(req, res, { path: chemin, filename: 'fichier.chiffre', mimetype: 'application/octet-stream' });
}

export function quitter(emetteur, o) {
  const m = demandeur(emetteur, o?.pour);
  if (m && idValide(o?.element)) db.prepare('DELETE FROM fichiers_partages WHERE noeud_id = ? AND membre_id = ?').run(o.element, m.id);
  return { ok: true };
}

// ── File des avis ───────────────────────────────────────────────────────────
const delaiApres = (tentatives) => Math.min(30_000 * 2 ** tentatives, 3600_000);
let enCours = null;

export function traiterAvis() {
  if (enCours) return enCours;
  enCours = (async () => {
    const dus = db.prepare("SELECT * FROM fichiers_avis_federation WHERE etat = 'attente' AND prochain_essai <= ? ORDER BY id LIMIT 50").all(Date.now());
    for (const e of dus) await porter(e);
  })().finally(() => { enCours = null; });
  return enCours;
}

async function porter(e) {
  const finir = (etat, erreur) => db.prepare('UPDATE fichiers_avis_federation SET etat = ?, derniere_erreur = ?, tentatives = tentatives + 1 WHERE id = ?').run(etat, erreur, e.id);
  try {
    const { statut, json } = await appelSigne(e.domaine, e.chemin, JSON.parse(e.charge));
    if (statut === 200) return finir('livre', null);
    // Refus définitif : requête jugée invalide, compte inconnu, serveur qui nous bloque.
    if ([400, 403, 404, 413].includes(statut)) return finir('echec', json?.error || `refus ${statut}`);
    throw new Error(json?.error || `réponse ${statut}`);
  } catch (err) {
    if (Date.now() - e.cree_le > LIMITES.essaisPendant || (err instanceof ErreurFederation && err.code === 'bloque')) return finir('echec', String(err.message || err).slice(0, 500));
    const tentatives = e.tentatives + 1;
    db.prepare('UPDATE fichiers_avis_federation SET tentatives = ?, prochain_essai = ?, derniere_erreur = ? WHERE id = ?')
      .run(tentatives, Date.now() + delaiApres(tentatives), String(err.message || err).slice(0, 500), e.id);
  }
}

let minuterie = null;
export function demarrerAvis(intervalleMs = 15_000) {
  if (minuterie) return;
  minuterie = setInterval(() => { traiterAvis().catch((e) => console.error('[federation] avis fichiers :', e.message)); }, intervalleMs);
  minuterie.unref?.();
}

// ═══════════════════════════════ Côté B : le membre ═══════════════════════════════

// Ce qu'on garde d'une vue reçue : la forme seulement, tout le reste est opaque.
function vueSure(el) {
  if (!el || !idValide(el.id) || !['dossier', 'fichier'].includes(el.type)) return null;
  if (!opaque(el.meta, 8192) || !opaque(el.metaIv, 64) || !opaque(el.cle, 8192)) return null;
  return {
    id: el.id, type: el.type, meta: el.meta, metaIv: el.metaIv, cle: el.cle,
    taille: entierOuNull(el.taille), versionId: entierOuNull(el.versionId),
    creeLe: date(el.creeLe), majLe: date(el.majLe),
  };
}

function compteDestinataire(pour) {
  const u = compteLocal(pour);
  if (!u) throw new ErreurFederation('Compte inconnu sur ce serveur.', 'inconnu', 404);
  return u;
}

export function recevoirPartage(emetteur, o) {
  if (!o || o.v !== 1) throw new ErreurFederation('Avis illisible.', 'requete');
  const u = compteDestinataire(o.pour);
  const de = decouper(o.de?.adresse);
  if (!de || de.domaine !== emetteur) throw new ErreurFederation(`Le propriétaire doit être une adresse de ${emetteur}.`, 'usurpation', 403);
  const el = vueSure(o.element);
  if (!el) throw new ErreurFederation('Élément mal formé.', 'requete');
  const existe = db.prepare('SELECT 1 FROM fichiers_partages_distants WHERE membre_id = ? AND domaine = ? AND noeud_id = ?').get(u.id, emetteur, el.id);
  if (!existe) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM fichiers_partages_distants WHERE membre_id = ?').get(u.id).n;
    if (n >= PARTAGES_DISTANTS_MAX) throw new ErreurFederation('Ce compte a reçu trop de partages d’autres serveurs.', 'trop', 413);
  }
  db.prepare(`INSERT INTO fichiers_partages_distants (membre_id, adresse, domaine, noeud_id, proprietaire, proprietaire_nom, vue, recu_le)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (membre_id, domaine, noeud_id) DO UPDATE SET adresse = excluded.adresse, proprietaire = excluded.proprietaire,
      proprietaire_nom = excluded.proprietaire_nom, vue = excluded.vue, recu_le = excluded.recu_le`)
    .run(u.id, decouper(o.pour).adresse, emetteur, el.id, de.adresse, texte(o.de?.nom, 80) || null, JSON.stringify(el), Date.now());
  notifyUser(u.id, { type: 'fichiers:partage', de: de.adresse });
  return { ok: true };
}

export function recevoirRetrait(emetteur, o) {
  if (!o || o.v !== 1) throw new ErreurFederation('Avis illisible.', 'requete');
  const u = compteDestinataire(o.pour);
  if (typeof o.element === 'string') db.prepare('DELETE FROM fichiers_partages_distants WHERE membre_id = ? AND domaine = ? AND noeud_id = ?').run(u.id, emetteur, o.element);
  notifyUser(u.id, { type: 'fichiers:partage' });
  return { ok: true };
}

const pourAppareil = (r, el, extra = {}) => ({
  ...el, parent: null, partages: 0, droit: 'lecture', corbeilleLe: null,
  proprietaire: { email: r.proprietaire, nom: r.proprietaire_nom || '' },
  distant: { domaine: r.domaine, ...extra },
});

/**
 * Les éléments que des comptes d'autres serveurs partagent avec `userId`, rafraîchis auprès de
 * leur serveur. Un serveur qui ne répond pas : la dernière vue reçue, marquée injoignable.
 */
export async function listerDistants(userId) {
  const rows = db.prepare('SELECT * FROM fichiers_partages_distants WHERE membre_id = ? ORDER BY recu_le DESC').all(userId);
  const parDomaine = new Map();
  for (const r of rows) { if (!parDomaine.has(r.domaine)) parDomaine.set(r.domaine, []); parDomaine.get(r.domaine).push(r); }
  const resultat = [];
  await Promise.all([...parDomaine].map(async ([domaine, liste]) => {
    for (let i = 0; i < liste.length; i += IDS_PAR_APPEL) {
      const lot = liste.slice(i, i + IDS_PAR_APPEL);
      let elements = null;
      try {
        // Les lignes d'un même membre ont la même adresse ; on la prend telle que A la connaît.
        const { statut, json } = await appelSigne(domaine, '/v1/fichiers/elements', { pour: lot[0].adresse, ids: lot.map((r) => r.noeud_id) }, { reponseMax: REPONSE_LISTE });
        if (statut === 200 && json && typeof json.elements === 'object') elements = json.elements;
      } catch { /* injoignable : la dernière vue reçue */ }
      for (const r of lot) {
        if (!elements) { resultat.push(pourAppareil(r, JSON.parse(r.vue), { injoignable: true })); continue; }
        const el = elements[r.noeud_id];
        if (el === null || el === undefined) {
          db.prepare('DELETE FROM fichiers_partages_distants WHERE membre_id = ? AND domaine = ? AND noeud_id = ?').run(userId, domaine, r.noeud_id);
          continue;
        }
        if (el.corbeille) continue;                 // jeté par son propriétaire : peut revenir
        const sure = vueSure(el);
        if (!sure) continue;
        db.prepare('UPDATE fichiers_partages_distants SET vue = ? WHERE membre_id = ? AND domaine = ? AND noeud_id = ?').run(JSON.stringify(sure), userId, domaine, r.noeud_id);
        resultat.push(pourAppareil(r, sure));
      }
    }
  }));
  return resultat;
}

// Une session ne fait parler son serveur qu'à un serveur qui lui a partagé quelque chose.
function partageDe(userId, domaine) {
  if (typeof domaine !== 'string' || !DOMAINE_VALIDE.test(domaine) || domaine === domaineLocal()) return null;
  return db.prepare('SELECT * FROM fichiers_partages_distants WHERE membre_id = ? AND domaine = ? LIMIT 1').get(userId, domaine) || null;
}

export class ErreurDistante extends Error {
  constructor(message, statut = 502) { super(message); this.statut = statut; }
}

async function appelPour(userId, domaine, chemin, objet, options) {
  const r = partageDe(userId, domaine);
  if (!r) throw new ErreurDistante('Partage introuvable.', 404);
  try {
    return await appelSigne(domaine, chemin, { pour: r.adresse, ...objet }, options);
  } catch (e) {
    throw new ErreurDistante(raisonLisible(e, domaine));
  }
}

// Une réponse de A : son refus est rendu tel quel (404, 403…), une panne devient 502.
function verdict({ statut, json }, domaine) {
  if (statut === 200 && json) return json;
  if (statut >= 400 && statut < 500) throw new ErreurDistante(json?.error || 'Refusé par le serveur du propriétaire.', statut);
  throw new ErreurDistante(`Le serveur ${domaine} ne répond pas pour l’instant.`);
}

export async function dossierDistant(userId, domaine, id) {
  if (!idValide(id)) throw new ErreurDistante('Fichier introuvable.', 404);
  const r = partageDe(userId, domaine);
  const json = verdict(await appelPour(userId, domaine, '/v1/fichiers/dossier', { dossier: id }, { reponseMax: REPONSE_LISTE }), domaine);
  const noeuds = (Array.isArray(json.noeuds) ? json.noeuds : []).map((n) => {
    const sure = vueSure(n);
    return sure && pourAppareil(r, sure);
  }).filter(Boolean);
  return { dossier: id, droit: 'lecture', noeuds };
}

const ENTETES_CONTENU = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'x-chiffrement', 'x-version'];

/** Relaie le contenu chiffré d'un fichier distant vers la session (`res`). */
export async function contenuDistant(userId, domaine, id, { version = null, debut = 0 } = {}, res) {
  if (!idValide(id)) throw new ErreurDistante('Fichier introuvable.', 404);
  const rep = await appelPour(userId, domaine, '/v1/fichiers/contenu', {
    element: id, version: entierOuNull(version), debut: entierOuNull(debut) || 0,
  }, { flux: true });
  if (rep.statut !== 200 && rep.statut !== 206) {
    const morceaux = [];
    for await (const m of rep.flux) { morceaux.push(m); if (morceaux.length > 64) break; }
    let json = null; try { json = JSON.parse(Buffer.concat(morceaux).toString('utf8')); } catch { /* */ }
    return verdict({ statut: rep.statut, json }, domaine);
  }
  res.status(rep.statut);
  for (const h of ENTETES_CONTENU) if (rep.entetes[h]) res.setHeader(h, rep.entetes[h]);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'attachment; filename="fichier.chiffre"');
  rep.flux.on('error', () => res.destroy());
  res.on('close', () => rep.flux.destroy());
  rep.flux.pipe(res);
  return null;
}

/** Ne plus voir un partage distant : oublié ici, et A le retire (au mieux). */
export async function quitterDistant(userId, domaine, id) {
  const r = partageDe(userId, domaine);
  if (!r || !idValide(id)) throw new ErreurDistante('Partage introuvable.', 404);
  const n = db.prepare('DELETE FROM fichiers_partages_distants WHERE membre_id = ? AND domaine = ? AND noeud_id = ?').run(userId, domaine, id).changes;
  if (!n) throw new ErreurDistante('Partage introuvable.', 404);
  try { await appelSigne(domaine, '/v1/fichiers/quitter', { pour: r.adresse, element: id }); } catch { /* A l'apprendra : B ne relaiera plus rien */ }
  return { ok: true };
}
