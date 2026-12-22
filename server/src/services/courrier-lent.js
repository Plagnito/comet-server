/* L6 — LE VIEUX COURRIER SUR UN DISQUE LENT.
 *
 * Le contenu lourd d'un message (body, body_html, ciphertext) quitte la base principale pour
 * une base d'archive posée sur un volume LENT (L1). La ligne `messages` reste en place, avec ses
 * liens : destinataires, clés, éléments de boîte, pièces jointes. Rien ne change pour ceux qui
 * la lisent, à condition de lire le contenu par `contenu()` (db.js).
 *
 * L'ORDRE, QUI FAIT LA SÛRETÉ. SQLite ne garantit pas l'atomicité entre deux bases après une
 * coupure (https://sqlite.org/lang_attach.html) : on n'essaie donc pas d'écrire les deux d'un
 * coup. Pour chaque message :
 *   1. écrire le contenu dans l'archive (synchronous=FULL : sur le disque quand l'écriture rend) ;
 *   2. le RELIRE et comparer son empreinte à celle de l'original ;
 *   3. seulement alors, dans la base principale et en une transaction : vider le contenu et
 *      noter le volume — à condition que le message n'ait pas changé entre-temps.
 * Une coupure entre 1 et 3 laisse le contenu aux deux endroits, la base principale faisant foi :
 * le passage suivant réécrit l'archive (INSERT OR REPLACE) et termine. Une ligne d'archive dont
 * le message a disparu (supprimé, ou rapatrié) est effacée par `nettoyer()`.
 *
 * Ce qu'on ne déplace pas : brouillons et envois programmés (ils changent encore), courrier
 * éphémère (il doit pouvoir disparaître), messages vides.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { db, archiveDisponible, brancherLecteurArchive } from '../db.js';

// Remonte telle quelle jusqu'au client (util/errors.js) : 503, message clair.
const disqueAbsent = (message) => Object.assign(new Error(message), { status: 503, code: 'archive_indisponible', expose: true });

export const FICHIER = 'courrier-archive.sqlite';
const COLONNES = ['body', 'body_html', 'ciphertext'];

const empreinte = (l) => createHash('sha256').update(JSON.stringify([l.body ?? '', l.body_html ?? null, l.ciphertext ?? null])).digest('hex');
const poids = (l) => (l.body || '').length + (l.body_html || '').length + (l.ciphertext || '').length;

export function creerCourrierLent({ volumes, base = db }) {
  const ouvertes = new Map();   // volume -> DatabaseSync

  function archive(volumeId, { creer = false } = {}) {
    const v = volumes.volume(volumeId);
    if (!v || !volumes.disponible(volumeId)) {
      // Disque débranché : on lâche la connexion, elle pointerait vers un fichier disparu.
      const o = ouvertes.get(volumeId);
      if (o) { try { o.close(); } catch {} ouvertes.delete(volumeId); }
      return null;
    }
    const deja = ouvertes.get(volumeId);
    if (deja) return deja;
    const chemin = join(v.chemin, FICHIER);
    if (!creer && !existsSync(chemin)) return null;
    const a = new DatabaseSync(chemin);
    // Pas de WAL : sur un disque qu'on peut débrancher, un seul fichier vaut mieux que trois.
    a.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
    a.exec(`CREATE TABLE IF NOT EXISTS contenus (
      message_id INTEGER PRIMARY KEY,
      body       TEXT,
      body_html  TEXT,
      ciphertext TEXT,
      empreinte  TEXT NOT NULL,
      depose_le  TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    ouvertes.set(volumeId, a);
    return a;
  }

  // Lecture par les fonctions SQL de db.js. Un petit cache : une ligne de liste demande trois
  // colonnes du même message à la suite, on ne lit le disque qu'une fois.
  let dernier = null;
  function lire(volumeId, id, colonne, strict) {
    if (!COLONNES.includes(colonne)) throw new Error(`Colonne d'archive inconnue : ${colonne}`);
    if (dernier && dernier.volume === volumeId && dernier.id === id && Date.now() - dernier.t < 2000) return dernier.ligne[colonne] ?? null;
    const a = archive(volumeId);
    const ligne = a ? a.prepare('SELECT body, body_html, ciphertext FROM contenus WHERE message_id = ?').get(id) : null;
    if (!ligne) {
      if (strict) throw disqueAbsent(a ? `Contenu archivé introuvable (message ${id})` : `Ce message est archivé sur un disque absent (volume ${volumeId}) : rebranchez-le pour l'ouvrir`);
      return null;
    }
    dernier = { volume: volumeId, id, ligne, t: Date.now() };
    return ligne[colonne] ?? null;
  }
  brancherLecteurArchive(lire);
  const oublierCache = () => { dernier = null; };

  // Un volume qui porte du courrier archivé ne doit pas être retiré du réglage.
  volumes.signalerOccupation(() => base.prepare('SELECT DISTINCT archive_volume AS v FROM messages WHERE archive_volume IS NOT NULL').all().map((l) => l.v));

  function candidats(apresJours, limite) {
    return base.prepare(`
      SELECT m.id, m.body, m.body_html, m.ciphertext
        FROM messages m
       WHERE m.archive_volume IS NULL
         AND m.sent_at <= datetime('now', ?)
         AND m.is_sent = 1
         AND m.scheduled_at IS NULL
         AND m.expires_at IS NULL
         AND COALESCE(m.burn_after_read, 0) = 0
         AND (LENGTH(COALESCE(m.body, '')) + LENGTH(COALESCE(m.body_html, '')) + LENGTH(COALESCE(m.ciphertext, ''))) > 0
       ORDER BY m.id
       LIMIT ?`).all(`-${apresJours} days`, limite);
  }

  // Déplace UN message. Rend 'deplace', 'change' (modifié pendant la copie : on réessaiera)
  // ou lève une erreur (écriture ou relecture ratée : rien n'a été retiré de la base principale).
  function deplacerUn(l, vers, a) {
    const e = empreinte(l);
    a.prepare(`INSERT OR REPLACE INTO contenus (message_id, body, body_html, ciphertext, empreinte, depose_le)
               VALUES (?, ?, ?, ?, ?, datetime('now'))`).run(l.id, l.body ?? '', l.body_html ?? null, l.ciphertext ?? null, e);
    const relu = a.prepare('SELECT body, body_html, ciphertext, empreinte FROM contenus WHERE message_id = ?').get(l.id);
    if (!relu || relu.empreinte !== e || empreinte(relu) !== e) throw new Error(`Relecture de l'archive différente (message ${l.id})`);
    base.exec('BEGIN IMMEDIATE');
    try {
      const actuel = base.prepare('SELECT body, body_html, ciphertext, archive_volume FROM messages WHERE id = ?').get(l.id);
      if (!actuel || actuel.archive_volume != null || empreinte(actuel) !== e) { base.exec('ROLLBACK'); return 'change'; }
      base.prepare(`UPDATE messages SET body = '', body_html = NULL, ciphertext = NULL, archive_volume = ?, archive_octets = ?
                    WHERE id = ?`).run(vers, poids(l), l.id);
      base.exec('COMMIT');
    } catch (err) { try { base.exec('ROLLBACK'); } catch {} throw err; }
    return 'deplace';
  }

  let enCours = false;
  function deplacer({ apresJours = volumes.config.courrierApresJours, limite = 200 } = {}) {
    const rapport = { deplaces: 0, octets: 0, changes: 0, echecs: [] };
    if (!archiveDisponible) return { ...rapport, raison: 'Node trop ancien : SQLite sans fonctions, le courrier reste en place' };
    if (!apresJours) return { ...rapport, raison: 'désactivé (courrierApresJours = 0)' };
    if (enCours) return { ...rapport, raison: 'déjà en cours' };
    enCours = true;
    try {
      const liste = candidats(apresJours, limite);
      if (!liste.length) return rapport;
      const total = liste.reduce((n, l) => n + poids(l), 0);
      const vers = volumes.choisir(total, { types: ['lent'] });
      if (!vers) return { ...rapport, raison: 'aucun volume lent disponible avec assez de place' };
      const a = archive(vers.id, { creer: true });
      if (!a) return { ...rapport, raison: `volume ${vers.id} indisponible` };
      for (const l of liste) {
        try {
          const r = deplacerUn(l, vers.id, a);
          if (r === 'deplace') { rapport.deplaces++; rapport.octets += poids(l); } else rapport.changes++;
        } catch (err) {
          rapport.echecs.push({ id: l.id, raison: err.message });
          if (rapport.echecs.length >= 5) break;   // disque qui lâche : on n'insiste pas
        }
      }
      return rapport;
    } finally { enCours = false; oublierCache(); }
  }

  // Lignes d'archive orphelines : message supprimé, ou rapatrié. Par lots, volume par volume.
  function nettoyer({ lot = 500 } = {}) {
    const rapport = { effaces: 0, volumes: 0 };
    for (const v of volumes.config.volumes) {
      const a = archive(v.id);
      if (!a) continue;
      rapport.volumes++;
      let apres = 0;
      for (;;) {
        const ids = a.prepare('SELECT message_id AS id FROM contenus WHERE message_id > ? ORDER BY message_id LIMIT ?').all(apres, lot).map((l) => l.id);
        if (!ids.length) break;
        apres = ids[ids.length - 1];
        const gardes = new Set(base.prepare(`SELECT id FROM messages WHERE archive_volume = ? AND id IN (${ids.map(() => '?').join(',')})`).all(v.id, ...ids).map((l) => l.id));
        const orphelins = ids.filter((id) => !gardes.has(id));
        if (orphelins.length) {
          a.prepare(`DELETE FROM contenus WHERE message_id IN (${orphelins.map(() => '?').join(',')})`).run(...orphelins);
          rapport.effaces += orphelins.length;
        }
      }
    }
    oublierCache();
    return rapport;
  }

  // Ramène dans la base principale le courrier d'un volume (avant de retirer un disque lent).
  // Même ordre prudent : on écrit d'abord la base principale ; la ligne d'archive ne part qu'au
  // nettoyage suivant.
  function rapatrier(volumeId, { limite = 500 } = {}) {
    const rapport = { rapatries: 0, echecs: [] };
    const a = archive(volumeId);
    if (!a) return { ...rapport, raison: `volume ${volumeId} indisponible` };
    const ids = base.prepare('SELECT id FROM messages WHERE archive_volume = ? ORDER BY id LIMIT ?').all(volumeId, limite).map((l) => l.id);
    for (const id of ids) {
      const l = a.prepare('SELECT body, body_html, ciphertext, empreinte FROM contenus WHERE message_id = ?').get(id);
      if (!l || empreinte(l) !== l.empreinte) { rapport.echecs.push({ id, raison: l ? 'empreinte différente' : 'contenu introuvable' }); continue; }
      base.prepare(`UPDATE messages SET body = ?, body_html = ?, ciphertext = ?, archive_volume = NULL, archive_octets = NULL
                    WHERE id = ? AND archive_volume = ?`).run(l.body ?? '', l.body_html ?? null, l.ciphertext ?? null, id, volumeId);
      rapport.rapatries++;
    }
    oublierCache();
    return rapport;
  }

  function etat() {
    const parVolume = base.prepare(`SELECT archive_volume AS volume, COUNT(*) AS messages, COALESCE(SUM(archive_octets), 0) AS octets
      FROM messages WHERE archive_volume IS NOT NULL GROUP BY archive_volume`).all();
    return {
      possible: archiveDisponible,
      apresJours: volumes.config.courrierApresJours || 0,
      volumes: parVolume.map((l) => ({ ...l, disponible: volumes.disponible(l.volume) })),
    };
  }

  function fermer() { for (const a of ouvertes.values()) { try { a.close(); } catch {} } ouvertes.clear(); oublierCache(); }

  return { deplacer, nettoyer, rapatrier, etat, lire, fermer };
}
