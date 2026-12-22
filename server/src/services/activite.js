// Ce que fait ce serveur, pour qui l'héberge (Administration → Activité du serveur).
//
// Héberger un logiciel, c'est vouloir savoir ce qu'il fait avant de le laisser tourner des
// mois. Ce module répond sans rien demander au code qui travaille :
//   • TOUTE connexion sortante est vue au niveau du système (canal de diagnostic
//     `net.client.socket` de Node) : fédération, relève et envoi Gmail/Outlook (IMAP/SMTP),
//     notifications Web Push, vérification des mises à jour, connexions Atlas… Rien ne peut
//     sortir sans apparaître ici, même un appel ajouté demain sans y penser.
//   • les requêtes reçues, comptées par grande famille (courrier, fédération, box…) ;
//   • un instantané de ce que le serveur garde (comptes, messages, taille de la base).
// Rien n'est écrit sur disque, et aucun contenu ni adresse de compte n'est retenu : des noms
// d'hôte et des compteurs, depuis le démarrage.
//
// Pour les courbes du tableau de bord, les mêmes compteurs sont aussi rangés par tranches de
// cinq minutes sur les dernières 24 heures, en mémoire seulement : après un redémarrage, la
// courbe commence au démarrage. Les tranches d'avant ne sont pas « à zéro » mais ABSENTES
// (null) : un serveur arrêté n'a pas reçu zéro requête, il n'a rien mesuré.
import diagnostics from 'node:diagnostics_channel';
import { statSync } from 'node:fs';
import { db, dbPath } from '../db.js';

const demarreLe = new Date();
const MAX_HOTES = 200;
const sorties = new Map(); // hôte:port → { hote, port, connexions, echecs, premiere, derniere }
const familles = new Map(); // famille → { requetes, erreurs }
let requetes = 0;

export const PAS_MS = 5 * 60_000;
export const TRANCHES = 24 * 12; // 24 heures
const tranches = new Map(); // début de tranche (ms) → compteurs
// Oublier ce qui sort de la fenêtre. Tout parcourir (moins de 300 clés, une fois par tranche) :
// l'horloge peut reculer, l'ordre d'insertion n'est pas une garantie.
function oublier(fin) {
  for (const cle of [...tranches.keys()]) if (cle <= fin - TRANCHES * PAS_MS || cle > fin + PAS_MS) tranches.delete(cle);
}
function tranche(maintenant = Date.now()) {
  const debut = Math.floor(maintenant / PAS_MS) * PAS_MS;
  let t = tranches.get(debut);
  if (!t) {
    t = { requetes: 0, erreursClient: 0, erreursServeur: 0, sorties: 0, echecsSortie: 0 };
    tranches.set(debut, t);
    oublier(debut);
  }
  return t;
}

/** Les 24 dernières heures, tranche par tranche ; null avant le démarrage. */
export function serie(maintenant = Date.now()) {
  const fin = Math.floor(maintenant / PAS_MS) * PAS_MS;
  oublier(fin);
  const depart = Math.floor(demarreLe.getTime() / PAS_MS) * PAS_MS;
  const points = [];
  for (let i = TRANCHES - 1; i >= 0; i -= 1) {
    const debut = fin - i * PAS_MS;
    const t = tranches.get(debut);
    points.push(debut < depart ? { t: new Date(debut).toISOString(), mesure: false }
      : { t: new Date(debut).toISOString(), mesure: true, requetes: 0, erreursClient: 0, erreursServeur: 0, sorties: 0, echecsSortie: 0, ...t });
  }
  return { pasSecondes: PAS_MS / 1000, points };
}

const local = (h) => /^(localhost|127\.|::1$|::ffff:127\.)/.test(String(h || ''));

function noterSortie(hote, port, echec = false) {
  const cle = `${hote}:${port}`;
  let s = sorties.get(cle);
  if (!s) {
    if (sorties.size >= MAX_HOTES) return; // borne la mémoire ; le total, lui, reste juste
    s = { hote, port, connexions: 0, echecs: 0, premiere: new Date().toISOString(), derniere: null };
    sorties.set(cle, s);
  }
  if (echec) s.echecs += 1; else s.connexions += 1;
  s.derniere = new Date().toISOString();
}
function noterSortieSerie(echec) { const t = tranche(); if (echec) t.echecsSortie += 1; else t.sorties += 1; }

diagnostics.subscribe('net.client.socket', ({ socket }) => {
  socket.once('connect', () => {
    const hote = socket._host || socket.remoteAddress || '?';
    noterSortie(hote, socket.remotePort || 0);
    if (!local(hote)) noterSortieSerie(false); // la courbe suit ce qui sort vers Internet
  });
  socket.once('error', () => {
    if (socket.remotePort) return;
    noterSortie(socket._host || '?', 0, true);
    if (!local(socket._host)) noterSortieSerie(true);
  });
});

// Famille d'une requête : le premier segment après /api (« mail », « federation », « box »…).
function famille(url) {
  const m = /^\/api\/([a-z0-9-]+)/i.exec(String(url || ''));
  if (m) return m[1].toLowerCase();
  if (String(url).startsWith('/.well-known/')) return 'well-known';
  return 'pages';
}

/** Middleware : compte chaque requête reçue par famille, et ses erreurs serveur. */
export function compterRequetes(req, res, next) {
  const f = famille(req.originalUrl || req.url);
  res.on('finish', () => {
    requetes += 1;
    let c = familles.get(f);
    if (!c) { c = { requetes: 0, erreurs: 0 }; familles.set(f, c); }
    c.requetes += 1;
    if (res.statusCode >= 500) c.erreurs += 1;
    const t = tranche();
    t.requetes += 1;
    if (res.statusCode >= 500) t.erreursServeur += 1;
    else if (res.statusCode >= 400) t.erreursClient += 1;
  });
  next();
}

const compte = (sql) => { try { return db.prepare(sql).get()?.n ?? 0; } catch { return null; } };
const table = (nom) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nom);

/** Tout ce que la page d'activité montre. */
export function activite({ version = null } = {}) {
  let tailleBase = null;
  for (const f of [dbPath, `${dbPath}-wal`]) {
    try { tailleBase = (tailleBase || 0) + statSync(f).size; } catch { /* pas de WAL */ }
  }
  const lesSorties = [...sorties.values()].sort((a, b) => b.connexions - a.connexions);
  return {
    serveur: {
      demarreLe: demarreLe.toISOString(),
      version,
      node: process.version,
      memoire: process.memoryUsage().rss,
      tailleBase,
    },
    garde: {
      comptes: compte('SELECT COUNT(*) AS n FROM users WHERE distant_domaine IS NULL AND is_system = 0 AND COALESCE(is_box, 0) = 0'),
      correspondantsDistants: compte('SELECT COUNT(*) AS n FROM users WHERE distant_domaine IS NOT NULL'),
      messages: compte('SELECT COUNT(*) AS n FROM messages'),
      messagesChiffres: compte('SELECT COUNT(*) AS n FROM messages WHERE is_encrypted = 1'),
      piecesJointes: table('mail_attachments') ? compte('SELECT COUNT(*) AS n FROM mail_attachments') : 0,
      sessions: compte('SELECT COUNT(*) AS n FROM sessions'),
      boxes: table('boxes') ? compte('SELECT COUNT(*) AS n FROM boxes') : 0,
      comptesMailExternes: table('mail_accounts') ? compte('SELECT COUNT(*) AS n FROM mail_accounts') : 0,
      serveursFederes: table('federation_pairs') ? compte("SELECT COUNT(*) AS n FROM federation_pairs WHERE etat = 'actif'") : 0,
    },
    recu: {
      requetes,
      familles: [...familles].map(([nom, c]) => ({ nom, ...c })).sort((a, b) => b.requetes - a.requetes),
    },
    serie: serie(),
    sorties: {
      total: lesSorties.reduce((n, s) => n + s.connexions, 0),
      versInternet: lesSorties.filter((s) => !local(s.hote)),
      versCetteMachine: lesSorties.filter((s) => local(s.hote)),
    },
  };
}

// Pour les tests.
export const _famille = famille;
export const _tranches = tranches;
