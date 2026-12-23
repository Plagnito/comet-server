// Les données qui entrent dans ce serveur et qui en sortent (Administration → Vue d'ensemble).
//
// Compté au niveau des connexions, pas des requêtes : une page, un envoi de fichier, un
// WebSocket ouvert des heures, une relève IMAP passent tous par une socket, et
// `bytesRead`/`bytesWritten` disent ce qui y est vraiment passé (en-têtes compris). Deux
// origines :
//   • « visiteurs » : les connexions reçues par le serveur HTTP (navigateurs, applications,
//     serveurs fédérés, box) ;
//   • « internet » : les connexions que le serveur ouvre lui-même vers une machine qui n'est
//     pas lui (fédération, Gmail/Outlook, Web Push, mises à jour…).
// Reçu = ce qui arrive au serveur ; envoyé = ce qui en part.
//
// Les octets se relèvent toutes les 30 s (et à la fermeture de chaque socket), pour qu'un
// WebSocket ouvert toute la journée remplisse la courbe au fil de l'eau et non d'un coup à sa
// fermeture. Ils sont rangés par heure dans `trafic_heures`, pour voir le flux sur 30 jours
// et à travers les redémarrages : seulement des totaux, ni adresse, ni compte, ni contenu.
import diagnostics from 'node:diagnostics_channel';
import { db } from '../db.js';

export const JOURS_GARDES = 90;
const RELEVE_MS = 30_000;

db.exec(`CREATE TABLE IF NOT EXISTS trafic_heures (
  heure TEXT PRIMARY KEY,                 -- 'AAAA-MM-JJTHH' en UTC
  recus INTEGER NOT NULL DEFAULT 0,       -- visiteurs → serveur
  envoyes INTEGER NOT NULL DEFAULT 0,     -- serveur → visiteurs
  internet_recus INTEGER NOT NULL DEFAULT 0,   -- Internet → serveur (réponses)
  internet_envoyes INTEGER NOT NULL DEFAULT 0  -- serveur → Internet
)`);

const suivies = new Map(); // socket → { origine, lus, ecrits }
const auditeurs = new Set();
const ajouter = db.prepare(`INSERT INTO trafic_heures (heure, recus, envoyes, internet_recus, internet_envoyes)
  VALUES (?, ?, ?, ?, ?) ON CONFLICT(heure) DO UPDATE SET recus = recus + excluded.recus,
  envoyes = envoyes + excluded.envoyes, internet_recus = internet_recus + excluded.internet_recus,
  internet_envoyes = internet_envoyes + excluded.internet_envoyes`);

const local = (h) => /^(localhost|127\.|::1$|::ffff:127\.)/.test(String(h || ''));
export const cleHeure = (ms = Date.now()) => new Date(Math.floor(ms / 3_600_000) * 3_600_000).toISOString().slice(0, 13);

/** Appelée pour chaque relevé non nul : { recus, envoyes, internetRecus, internetEnvoyes }. */
export function surReleve(fn) { auditeurs.add(fn); return () => auditeurs.delete(fn); }

function suivre(socket, origine) {
  if (suivies.has(socket)) return;
  suivies.set(socket, { origine, lus: socket.bytesRead || 0, ecrits: socket.bytesWritten || 0 });
  socket.once('close', () => { relever(socket); suivies.delete(socket); });
}

let enAttente = { recus: 0, envoyes: 0, internetRecus: 0, internetEnvoyes: 0 };
function relever(socket) {
  const s = suivies.get(socket);
  if (!s) return;
  const lus = socket.bytesRead || 0; const ecrits = socket.bytesWritten || 0;
  const dLus = Math.max(0, lus - s.lus); const dEcrits = Math.max(0, ecrits - s.ecrits);
  s.lus = lus; s.ecrits = ecrits;
  if (s.origine === 'internet') { enAttente.internetRecus += dLus; enAttente.internetEnvoyes += dEcrits; }
  else { enAttente.recus += dLus; enAttente.envoyes += dEcrits; }
}

/** Relève toutes les sockets ouvertes et range le total dans l'heure en cours. */
export function releverTout(maintenant = Date.now()) {
  for (const socket of suivies.keys()) relever(socket);
  const r = enAttente;
  enAttente = { recus: 0, envoyes: 0, internetRecus: 0, internetEnvoyes: 0 };
  if (!r.recus && !r.envoyes && !r.internetRecus && !r.internetEnvoyes) return r;
  try { ajouter.run(cleHeure(maintenant), r.recus, r.envoyes, r.internetRecus, r.internetEnvoyes); } catch { /* base fermée à l'arrêt */ }
  for (const fn of auditeurs) { try { fn(r, maintenant); } catch { /* un auditeur ne bloque pas les autres */ } }
  return r;
}

/** Branche le comptage sur le serveur HTTP (connexions reçues). */
export function suivreServeur(server) {
  server.on('connection', (socket) => suivre(socket, 'visiteurs'));
  const minuteur = setInterval(() => {
    releverTout();
    try { db.prepare('DELETE FROM trafic_heures WHERE heure < ?').run(cleHeure(Date.now() - JOURS_GARDES * 86_400_000)); } catch { /* au prochain relevé */ }
  }, RELEVE_MS);
  minuteur.unref?.();
  server.once('close', () => { clearInterval(minuteur); releverTout(); });
}

// Connexions sortantes vers une autre machine (le même canal que activite.js).
diagnostics.subscribe('net.client.socket', ({ socket }) => {
  socket.once('connect', () => {
    if (!local(socket._host || socket.remoteAddress)) suivre(socket, 'internet');
  });
});

/**
 * Le flux par heure (jours <= 2) ou par jour, sur `jours` jours jusqu'à maintenant.
 * Les heures sans aucune donnée valent 0 : contrairement aux compteurs en mémoire, ce relevé
 * survit aux redémarrages, et une heure où le serveur était arrêté n'a rien fait passer. Seul
 * ce qui précède le tout premier relevé est « non mesuré ».
 */
export function flux(jours = 1, maintenant = Date.now()) {
  releverTout(maintenant);
  const n = Math.min(Math.max(Math.round(Number(jours) || 1), 1), JOURS_GARDES);
  const parHeure = n <= 2;
  const pas = parHeure ? 3_600_000 : 86_400_000;
  const fin = Math.floor(maintenant / pas) * pas;
  const debut = fin - (parHeure ? n * 24 - 1 : n - 1) * pas;
  const lignes = db.prepare('SELECT * FROM trafic_heures WHERE heure >= ? ORDER BY heure').all(cleHeure(debut));
  // Avant la toute première heure relevée (mise à jour qui apporte ce comptage), rien n'a été
  // mesuré : ces points sont « non mesurés », pas à zéro.
  const premiere = db.prepare('SELECT MIN(heure) AS h FROM trafic_heures').get()?.h;
  const depuis = premiere ? Math.floor(Date.parse(`${premiere}:00:00Z`) / pas) * pas : fin;
  const points = new Map();
  for (let t = debut; t <= fin; t += pas) {
    points.set(t, { t: new Date(t).toISOString(), mesure: t >= depuis, recus: 0, envoyes: 0, internetRecus: 0, internetEnvoyes: 0 });
  }
  for (const l of lignes) {
    const ms = Date.parse(`${l.heure}:00:00Z`);
    const p = points.get(Math.floor(ms / pas) * pas);
    if (!p) continue;
    p.recus += l.recus; p.envoyes += l.envoyes; p.internetRecus += l.internet_recus; p.internetEnvoyes += l.internet_envoyes;
  }
  const liste = [...points.values()];
  const total = (cle) => liste.reduce((s, p) => s + p[cle], 0);
  return {
    jours: n, pasSecondes: pas / 1000, points: liste,
    totaux: { recus: total('recus'), envoyes: total('envoyes'), internetRecus: total('internetRecus'), internetEnvoyes: total('internetEnvoyes') },
  };
}

// Pour les tests.
export const _suivre = suivre;
export const _suivies = suivies;
