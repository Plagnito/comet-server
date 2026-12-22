import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * BOX MAISON — les fichiers partagés depuis la box (docs/box-maison.md, « Partager un fichier »).
 *
 * Le propriétaire chiffre un fichier SUR SON APPAREIL (client/src/fichiers-box.js), avec une clé
 * tirée pour ce fichier, puis en envoie les morceaux chiffrés à sa box. Le lien qu'il partage
 * porte la clé dans son fragment (`#…`), que le navigateur n'envoie jamais à personne. Qui
 * reçoit le lien télécharge les morceaux depuis la box, à travers le relais du central, et les
 * déchiffre chez lui.
 *
 * Ce que la box sait : la taille, le nombre de morceaux, l'échéance et combien de fois on l'a
 * téléchargé. Le nom et le type du fichier sont chiffrés avec son contenu. Ce que le central
 * sait : qu'une box sert un fichier de telle taille à une adresse IP ; il ne garde rien.
 *
 * Les opérations du propriétaire (créer, écrire, terminer, lister, supprimer) n'arrivent que
 * par la route authentifiée du central, qui les marque `proprietaire`. Un lien public ne
 * donne que `meta` et `lire`, et seulement pour un fichier complet et non échu.
 */
export const MORCEAU = 1024 * 1024; // octets en clair par morceau
export const SURCOUT = 12 + 16; // IV + étiquette AES-GCM
const ID = /^[0-9a-f]{32}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function fichiersBox({ db, dossier, journal = () => {}, stats = {}, env = process.env }) {
  const MAX = Number(env.COMET_BOX_FICHIER_MAX) || 4 * 1024 ** 3;
  const QUOTA = Number(env.COMET_BOX_FICHIERS_QUOTA) || 50 * 1024 ** 3;
  const racine = join(dossier, 'fichiers');
  mkdirSync(racine, { recursive: true });
  db.exec(`CREATE TABLE IF NOT EXISTS box_fichiers (
    id TEXT PRIMARY KEY,
    taille INTEGER NOT NULL,
    morceaux INTEGER NOT NULL,
    entete TEXT NOT NULL,
    complet INTEGER NOT NULL DEFAULT 0,
    cree_le TEXT NOT NULL DEFAULT (datetime('now')),
    expire_le TEXT NOT NULL,
    telechargements INTEGER NOT NULL DEFAULT 0
  )`);
  stats.fichiersServis ??= 0;
  stats.octetsFichiers ??= 0;

  const rep = (statut, corps) => ({ statut, corps });
  const introuvable = () => rep(404, { error: 'Fichier introuvable ou expiré.' });
  const ligne = (id) => (ID.test(String(id)) ? db.prepare('SELECT * FROM box_fichiers WHERE id = ?').get(id) : null);
  const chemin = (id, n) => join(racine, id, String(n));
  const occupe = () => db.prepare('SELECT COALESCE(SUM(taille), 0) AS t FROM box_fichiers').get().t;
  const vivant = (f) => f && f.complet && Date.parse(`${f.expire_le}Z`) > Date.now();
  const tailleMorceau = (f, n) => Math.min(MORCEAU, f.taille - n * MORCEAU) + SURCOUT;

  function effacer(id) {
    db.prepare('DELETE FROM box_fichiers WHERE id = ?').run(id);
    try { rmSync(join(racine, id), { recursive: true, force: true }); } catch { /* déjà parti */ }
  }

  /** Efface les fichiers échus, et ceux restés incomplets plus d'un jour (envoi abandonné). */
  function purger() {
    const morts = db.prepare(`SELECT id FROM box_fichiers WHERE expire_le <= datetime('now')
      OR (complet = 0 AND cree_le <= datetime('now', '-1 day'))`).all();
    for (const { id } of morts) effacer(id);
    if (morts.length) journal(`${morts.length} fichier(s) partagé(s) échu(s) effacé(s)`);
    return morts.length;
  }

  const vue = (f) => ({
    id: f.id, taille: f.taille, morceaux: f.morceaux, entete: JSON.parse(f.entete),
    complet: !!f.complet, creeLe: f.cree_le, expireLe: f.expire_le, telechargements: f.telechargements,
  });

  const proprietaire = {
    creer(c) {
      const taille = Number(c?.taille);
      const jours = Math.min(Math.max(Number(c?.expireJours) || 7, 1), 90);
      const e = c?.entete;
      if (!Number.isSafeInteger(taille) || taille < 1) return rep(400, { error: 'Taille invalide.' });
      if (taille > MAX) return rep(413, { error: 'Fichier trop gros pour cette box.' });
      if (!e || typeof e.ct !== 'string' || typeof e.iv !== 'string' || e.ct.length > 8192 || e.iv.length > 64
        || !B64.test(e.ct) || !B64.test(e.iv)) return rep(400, { error: 'En-tête invalide.' });
      if (occupe() + taille > QUOTA) return rep(507, { error: 'Plus de place pour les fichiers partagés sur cette box.' });
      const id = randomBytes(16).toString('hex');
      const morceaux = Math.ceil(taille / MORCEAU);
      db.prepare(`INSERT INTO box_fichiers (id, taille, morceaux, entete, expire_le)
        VALUES (?, ?, ?, ?, datetime('now', ?))`).run(id, taille, morceaux, JSON.stringify({ ct: e.ct, iv: e.iv }), `+${jours} days`);
      mkdirSync(join(racine, id), { recursive: true });
      return rep(201, { id, morceaux, morceau: MORCEAU });
    },
    ecrire(c) {
      const f = ligne(c?.id);
      if (!f || f.complet) return introuvable();
      const n = Number(c?.n);
      if (!Number.isInteger(n) || n < 0 || n >= f.morceaux) return rep(400, { error: 'Morceau hors du fichier.' });
      const octets = Buffer.from(String(c?.d || ''), 'base64');
      if (octets.length !== tailleMorceau(f, n)) return rep(400, { error: 'Morceau de taille inattendue.' });
      writeFileSync(chemin(f.id, n), octets);
      return rep(200, { ok: true });
    },
    terminer(c) {
      const f = ligne(c?.id);
      if (!f) return introuvable();
      for (let n = 0; n < f.morceaux; n++) {
        let t = -1;
        try { t = statSync(chemin(f.id, n)).size; } catch { /* absent */ }
        if (t !== tailleMorceau(f, n)) return rep(409, { error: `Morceau ${n} manquant.` });
      }
      db.prepare('UPDATE box_fichiers SET complet = 1 WHERE id = ?').run(f.id);
      journal(`fichier partagé prêt (${f.taille} octets)`);
      return rep(200, { ok: true });
    },
    lister() {
      return rep(200, { fichiers: db.prepare('SELECT * FROM box_fichiers WHERE complet = 1 ORDER BY cree_le DESC').all().map(vue) });
    },
    supprimer(c) {
      const f = ligne(c?.id);
      if (!f) return introuvable();
      effacer(f.id);
      journal('fichier partagé retiré par son propriétaire');
      return rep(200, { ok: true });
    },
  };

  const public_ = {
    meta(c) {
      const f = ligne(c?.id);
      if (!vivant(f)) return introuvable();
      const { taille, morceaux, entete, expireLe } = vue(f);
      return rep(200, { taille, morceaux, morceau: MORCEAU, entete, expireLe });
    },
    lire(c) {
      const f = ligne(c?.id);
      const n = Number(c?.n);
      if (!vivant(f) || !Number.isInteger(n) || n < 0 || n >= f.morceaux || !existsSync(chemin(f.id, n))) return introuvable();
      const octets = readFileSync(chemin(f.id, n));
      stats.octetsFichiers += octets.length;
      if (n === f.morceaux - 1) {
        stats.fichiersServis += 1;
        db.prepare('UPDATE box_fichiers SET telechargements = telechargements + 1 WHERE id = ?').run(f.id);
      }
      return rep(200, { d: octets.toString('base64') });
    },
  };

  /** Une demande arrivée par le tunnel (`{ type: 'fichier', op, proprietaire, ...corps }`). */
  function traiter(m) {
    try {
      if (m.proprietaire === true && Object.hasOwn(proprietaire, m.op)) return proprietaire[m.op](m.corps || {});
      if (Object.hasOwn(public_, m.op)) return public_[m.op](m.corps || {});
      return introuvable();
    } catch (e) {
      journal('fichier partagé : erreur', e.message);
      return rep(500, { error: 'Erreur de la box.' });
    }
  }

  return { traiter, purger, occupe };
}
