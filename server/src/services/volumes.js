// Volumes de stockage des fichiers (docs/stockage-et-fichiers.md, lot 1).
//
// Un serveur Crymios peut ranger ses fichiers sur plusieurs disques : un ou des disques
// RAPIDES (SSD) qui reçoivent tout ce qui arrive, un ou des disques LENTS (disque dur,
// gros volume bon marché) qui reçoivent ce qu'on n'a pas lu depuis longtemps. Le dossier
// historique des pièces jointes est le volume « principal » : sans réglage, rien ne change.
//
// Ce que ce module garantit :
//  - un fichier n'est jamais écrit sur un volume ABSENT. Un disque débranché laisse souvent
//    son point de montage vide sur le disque système : écrire dedans remplirait le système
//    en silence. Chaque volume porte donc un fichier témoin (.crymios-volume) qui contient
//    son identifiant ; sans lui, le volume est indisponible et ne reçoit rien ;
//  - un fichier sur un volume absent est INDISPONIBLE (503), jamais « manquant » : la
//    route des pièces jointes chiffrées efface son entrée quand le fichier manque, et un
//    disque débranché ne doit rien faire perdre ;
//  - un déplacement vers un disque lent copie, vérifie l'empreinte SHA-256 de la copie,
//    bascule l'index, puis seulement efface l'original. Une panne au milieu laisse au pire
//    une copie en trop, jamais un fichier perdu.
//
// Les volumes ne voient que des octets opaques : une pièce jointe chiffrée de bout en bout
// le reste sur tous les disques (loi E2EE-COMPUTE : aucun calcul sur le contenu ici).
import {
  existsSync, statSync, statfsSync, readFileSync, writeFileSync, renameSync, unlinkSync,
  openSync, fsyncSync, closeSync, createReadStream, constants,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative } from 'node:path';
import { createHash } from 'node:crypto';

export const MARQUEUR = '.crymios-volume';
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TYPES = ['rapide', 'lent'];
const EXTENSIONS = ['.bin', '.torrent'];

function erreur(status, message, code) {
  return Object.assign(new Error(message), { status, code, expose: true });
}
export const volumeIndisponible = () => erreur(503, 'Volume de stockage indisponible : le disque qui contient ce fichier est absent', 'volume_indisponible');

// Un dossier contenu dans un autre ferait voir les fichiers d'un volume depuis l'autre.
const imbrique = (a, b) => {
  const r = relative(a, b);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

async function empreinte(chemin) {
  const h = createHash('sha256');
  for await (const morceau of createReadStream(chemin)) h.update(morceau);
  return h.digest('hex');
}

function synchroniser(chemin) {
  const fd = openSync(chemin, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function creerVolumes({ db, principal, fichier, environnement, libreMin = 0 }) {
  db.exec(`CREATE TABLE IF NOT EXISTS blob_volume (
    transfer_id   TEXT PRIMARY KEY,
    volume        TEXT NOT NULL,
    dernier_acces TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // Fichiers qu'il reste à effacer : sur un volume absent au moment de la purge, ou une
  // source qu'un déplacement n'a pas pu retirer. Repris dès que le volume revient.
  db.exec(`CREATE TABLE IF NOT EXISTS blob_a_effacer (
    volume      TEXT NOT NULL,
    nom         TEXT NOT NULL,
    transfer_id TEXT NOT NULL,
    depuis      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (volume, nom)
  )`);

  function normaliser(brut) {
    if (!brut || typeof brut !== 'object' || Array.isArray(brut)) throw erreur(400, 'Réglage des volumes : objet attendu', 'volumes_invalides');
    const liste = brut.volumes ?? [];
    if (!Array.isArray(liste) || liste.length > 32) throw erreur(400, 'Réglage des volumes : « volumes » doit être une liste (32 au plus)', 'volumes_invalides');
    const apresJours = brut.apresJours ?? 30;
    if (!Number.isSafeInteger(apresJours) || apresJours < 0 || apresJours > 3650) throw erreur(400, 'apresJours : entier de 0 à 3650 (0 = jamais de déplacement automatique)', 'volumes_invalides');
    // L6 : le contenu des messages plus vieux que ce nombre de jours part sur un volume lent.
    // 0 = jamais (défaut) : déplacer du courrier est un choix de l'administrateur.
    const courrierApresJours = brut.courrierApresJours ?? 0;
    if (!Number.isSafeInteger(courrierApresJours) || courrierApresJours < 0 || courrierApresJours > 36500) throw erreur(400, 'courrierApresJours : entier de 0 à 36500 (0 = le courrier reste sur la base principale)', 'volumes_invalides');
    const vus = new Set();
    const volumes = [{ id: 'principal', chemin: resolve(principal), type: 'rapide', place: 0 }];
    for (const v of liste) {
      if (!v || typeof v !== 'object') throw erreur(400, 'Volume : objet attendu', 'volumes_invalides');
      if (typeof v.id !== 'string' || !ID.test(v.id)) throw erreur(400, `Identifiant de volume invalide : ${String(v.id).slice(0, 40)} (minuscules, chiffres, tirets)`, 'volumes_invalides');
      if (vus.has(v.id)) throw erreur(400, `Volume en double : ${v.id}`, 'volumes_invalides');
      vus.add(v.id);
      const type = v.type ?? 'rapide';
      if (!TYPES.includes(type)) throw erreur(400, `Volume ${v.id} : type « rapide » ou « lent »`, 'volumes_invalides');
      const place = v.place ?? 0;
      if (!Number.isSafeInteger(place) || place < 0) throw erreur(400, `Volume ${v.id} : place en octets, entier positif (0 = tout le disque)`, 'volumes_invalides');
      if (v.id === 'principal') {
        // Le dossier du principal est fixé par COMET_ATTACHMENTS_DIR : on n'en règle que le rôle.
        if (v.chemin !== undefined && resolve(String(v.chemin)) !== volumes[0].chemin) throw erreur(400, 'Le dossier du volume principal se règle par COMET_ATTACHMENTS_DIR', 'volumes_invalides');
        Object.assign(volumes[0], { type, place });
        continue;
      }
      if (typeof v.chemin !== 'string' || !isAbsolute(v.chemin)) throw erreur(400, `Volume ${v.id} : chemin absolu requis`, 'volumes_invalides');
      volumes.push({ id: v.id, chemin: resolve(v.chemin), type, place });
    }
    for (const a of volumes) for (const b of volumes) {
      if (a !== b && imbrique(a.chemin, b.chemin)) throw erreur(400, `Les volumes ${a.id} et ${b.id} se recouvrent : chaque volume doit avoir son propre dossier`, 'volumes_invalides');
    }
    return { volumes, apresJours, courrierApresJours };
  }

  function lire() {
    if (environnement) return { ...normaliser(JSON.parse(environnement)), source: 'environnement' };
    if (fichier && existsSync(fichier)) return { ...normaliser(JSON.parse(readFileSync(fichier, 'utf8'))), source: 'fichier' };
    return { ...normaliser({}), source: 'defaut' };
  }

  let config = lire();
  let occupesParAilleurs = () => [];
  const volume = (id) => config.volumes.find((v) => v.id === id);

  function disponible(v) {
    if (!v) return false;
    if (v.id === 'principal') return existsSync(v.chemin);
    try { return readFileSync(join(v.chemin, MARQUEUR), 'utf8').trim() === v.id; } catch { return false; }
  }

  const volumeDe = (id) => db.prepare('SELECT volume FROM blob_volume WHERE transfer_id = ?').get(id)?.volume || 'principal';

  // Chemin d'un fichier de transfert. Lève 503 si son volume est absent.
  function chemin(id, extension) {
    const v = volume(volumeDe(id));
    if (!disponible(v)) throw volumeIndisponible();
    return join(v.chemin, `${id}${extension}`);
  }

  function usages() {
    const lignes = db.prepare(`SELECT COALESCE(b.volume, 'principal') AS volume,
        COALESCE(SUM(s.size), 0) AS occupe,
        COALESCE(SUM(CASE WHEN s.complete = 0 THEN s.size ELSE 0 END), 0) AS reserve,
        COUNT(*) AS nombre
      FROM attachment_storage s LEFT JOIN blob_volume b ON b.transfer_id = s.transfer_id
      WHERE s.size > 0 GROUP BY 1`).all();
    return new Map(lignes.map((l) => [l.volume, l]));
  }

  function espaceLibre(v) {
    try { const d = statfsSync(v.chemin); return { libre: d.bavail * d.bsize, total: d.blocks * d.bsize }; } catch { return null; }
  }

  // Premier volume qui peut recevoir `taille` octets : les rapides d'abord, dans l'ordre du
  // réglage, puis les lents. null si aucun.
  function choisir(taille, { types = TYPES, sauf = null } = {}) {
    const u = usages();
    for (const type of types) {
      for (const v of config.volumes) {
        if (v.type !== type || v.id === sauf || !disponible(v)) continue;
        const x = u.get(v.id) || { occupe: 0, reserve: 0 };
        if (v.place > 0 && x.occupe + taille > v.place) continue;
        const disque = espaceLibre(v);
        if (!disque || disque.libre - x.reserve - taille < libreMin) continue;
        return v;
      }
    }
    return null;
  }

  function assigner(id, volumeId) {
    db.prepare(`INSERT INTO blob_volume (transfer_id, volume) VALUES (?, ?)
      ON CONFLICT(transfer_id) DO UPDATE SET volume = excluded.volume, dernier_acces = datetime('now')`).run(id, volumeId);
  }
  function oublier(id) { db.prepare('DELETE FROM blob_volume WHERE transfer_id = ?').run(id); }

  // Lecture d'un fichier : la date sert au déplacement vers les disques lents. Une écriture
  // par heure au plus — un client torrent fait des centaines de requêtes Range.
  function toucher(id) {
    db.prepare(`INSERT INTO blob_volume (transfer_id, volume)
      SELECT ?, 'principal' WHERE EXISTS (SELECT 1 FROM attachment_storage WHERE transfer_id = ?)
      ON CONFLICT(transfer_id) DO UPDATE SET dernier_acces = datetime('now')
      WHERE blob_volume.dernier_acces < datetime('now', '-1 hour')`).run(id, id);
  }

  function effacerPlusTard(id) {
    const v = volumeDe(id);
    const ajout = db.prepare('INSERT OR IGNORE INTO blob_a_effacer (volume, nom, transfer_id) VALUES (?, ?, ?)');
    for (const nom of [`${id}.bin`, `${id}.bin.part`, `${id}.torrent`]) ajout.run(v, nom, id);
  }

  // Reprend les effacements en attente sur les volumes revenus. `apres(id)` est appelé une
  // fois tous les fichiers d'un transfert effacés (rend le quota).
  function effacerEnAttente(apres = () => {}) {
    const lignes = db.prepare('SELECT volume, nom, transfer_id FROM blob_a_effacer ORDER BY depuis').all();
    const termines = new Set();
    for (const l of lignes) {
      const v = volume(l.volume);
      if (!disponible(v)) continue;
      try { unlinkSync(join(v.chemin, l.nom)); } catch (e) { if (e.code !== 'ENOENT') continue; }
      db.prepare('DELETE FROM blob_a_effacer WHERE volume = ? AND nom = ?').run(l.volume, l.nom);
      termines.add(l.transfer_id);
    }
    let n = 0;
    for (const id of termines) {
      if (db.prepare('SELECT 1 FROM blob_a_effacer WHERE transfer_id = ?').get(id)) continue;
      apres(id); n++;
    }
    return n;
  }

  async function deplacer(id, taille, de, vers) {
    const fichiers = EXTENSIONS.filter((ext) => existsSync(join(de.chemin, `${id}${ext}`)));
    if (!fichiers.includes('.bin')) return { id, statut: 'absent' };
    const poses = [];
    try {
      for (const ext of fichiers) {
        const source = join(de.chemin, `${id}${ext}`);
        const cible = join(vers.chemin, `${id}${ext}`);
        const provisoire = `${cible}.deplacement`;
        if (existsSync(cible)) throw new Error(`destination déjà occupée (${id}${ext})`);
        await copyFile(source, provisoire, constants.COPYFILE_EXCL);
        poses.push(provisoire);
        synchroniser(provisoire);
        if (await empreinte(source) !== await empreinte(provisoire)) throw new Error('la copie ne correspond pas à l\'original');
        renameSync(provisoire, cible);
        poses[poses.length - 1] = cible;
      }
      // Bascule : le fichier a pu être purgé pendant la copie — ne rien ressusciter.
      db.exec('BEGIN IMMEDIATE');
      try {
        const vivant = db.prepare('SELECT 1 FROM attachment_storage WHERE transfer_id = ? AND complete = 1 AND size > 0').get(id);
        if (!vivant || volumeDe(id) !== de.id) throw new Error('effacé ou déplacé pendant la copie');
        db.prepare(`INSERT INTO blob_volume (transfer_id, volume) VALUES (?, ?)
          ON CONFLICT(transfer_id) DO UPDATE SET volume = excluded.volume`).run(id, vers.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } catch (e) {
      for (const p of poses) { try { unlinkSync(p); } catch {} }
      return { id, statut: 'echec', raison: e.message };
    }
    const ajout = db.prepare('INSERT OR IGNORE INTO blob_a_effacer (volume, nom, transfer_id) VALUES (?, ?, ?)');
    for (const ext of fichiers) {
      try { unlinkSync(join(de.chemin, `${id}${ext}`)); } catch { ajout.run(de.id, `${id}${ext}`, id); }
    }
    return { id, statut: 'deplace', de: de.id, vers: vers.id, taille };
  }

  // Déplace vers un disque lent ce qui n'a pas été lu depuis `apresJours` jours.
  let enCours = null;
  function hierarchiser({ apresJours = config.apresJours, limite = 500 } = {}) {
    if (enCours) return enCours;
    enCours = (async () => {
      const rapport = { deplaces: 0, octets: 0, echecs: [], sansPlace: 0 };
      if (!config.volumes.some((v) => v.type === 'lent')) return { ...rapport, raison: 'aucun volume lent' };
      const candidats = db.prepare(`SELECT s.transfer_id AS id, s.size AS taille, COALESCE(b.volume, 'principal') AS volume
        FROM attachment_storage s LEFT JOIN blob_volume b ON b.transfer_id = s.transfer_id
        WHERE s.complete = 1 AND s.size > 0 AND s.transfer_id NOT LIKE 'orphan:%'
          AND COALESCE(b.dernier_acces, s.created_at) <= datetime('now', ?)
        ORDER BY COALESCE(b.dernier_acces, s.created_at) LIMIT ?`).all(`-${apresJours} days`, limite);
      for (const c of candidats) {
        const de = volume(c.volume);
        if (!de || de.type !== 'rapide' || !disponible(de)) continue;
        const vers = choisir(c.taille, { types: ['lent'] });
        if (!vers) { rapport.sansPlace++; continue; }
        const r = await deplacer(c.id, c.taille, de, vers);
        if (r.statut === 'deplace') { rapport.deplaces++; rapport.octets += c.taille; }
        else if (r.statut === 'echec') rapport.echecs.push({ id: c.id, raison: r.raison });
      }
      return rapport;
    })();
    return enCours.finally(() => { enCours = null; });
  }

  function etat() {
    const u = usages();
    const attente = new Map(db.prepare('SELECT volume, COUNT(*) AS n FROM blob_a_effacer GROUP BY volume').all().map((l) => [l.volume, l.n]));
    return {
      source: config.source,
      apresJours: config.apresJours,
      courrierApresJours: config.courrierApresJours,
      volumes: config.volumes.map((v) => {
        const x = u.get(v.id) || { occupe: 0, reserve: 0, nombre: 0 };
        const dispo = disponible(v);
        const disque = dispo ? espaceLibre(v) : null;
        return { id: v.id, chemin: v.chemin, type: v.type, place: v.place, disponible: dispo,
          occupe: x.occupe, reserve: x.reserve, fichiers: x.nombre,
          libre: disque?.libre ?? null, total: disque?.total ?? null, aEffacer: attente.get(v.id) || 0 };
      }),
    };
  }

  // Nouveau réglage depuis l'administration. Refuse ce qui ferait perdre un fichier :
  // retirer un volume qui en contient encore, ou changer son dossier.
  function enregistrer(brut) {
    if (config.source === 'environnement') throw erreur(409, 'Les volumes sont réglés par la variable COMET_VOLUMES : modifiez-la sur le serveur', 'volumes_environnement');
    if (!fichier) throw erreur(409, 'Aucun fichier de réglage des volumes', 'volumes_environnement');
    const nouveau = normaliser(brut);
    const occupes = new Set([
      ...db.prepare('SELECT DISTINCT volume FROM blob_volume').all().map((l) => l.volume),
      ...db.prepare('SELECT DISTINCT volume FROM blob_a_effacer').all().map((l) => l.volume),
      ...occupesParAilleurs(),
    ]);
    for (const ancien of config.volumes) {
      if (ancien.id === 'principal' || !occupes.has(ancien.id)) continue;
      const garde = nouveau.volumes.find((v) => v.id === ancien.id);
      if (!garde) throw erreur(409, `Le volume ${ancien.id} contient encore des fichiers : on ne peut pas le retirer`, 'volume_occupe');
      if (garde.chemin !== ancien.chemin) throw erreur(409, `Le volume ${ancien.id} contient des fichiers : son dossier ne peut pas changer`, 'volume_occupe');
    }
    for (const v of nouveau.volumes) {
      if (v.id === 'principal') continue;
      let dossier = false;
      try { dossier = statSync(v.chemin).isDirectory(); } catch {}
      // Ne jamais créer le dossier : un point de montage absent serait créé sur le disque système.
      if (!dossier) throw erreur(400, `Volume ${v.id} : dossier introuvable (${v.chemin}). Branchez le disque et créez le dossier.`, 'volume_absent');
      const temoin = join(v.chemin, MARQUEUR);
      if (existsSync(temoin)) {
        const id = readFileSync(temoin, 'utf8').trim();
        if (id !== v.id) throw erreur(409, `Ce dossier appartient déjà au volume « ${id} »`, 'volume_occupe');
      } else {
        writeFileSync(temoin, `${v.id}\n`, { flag: 'wx' });
      }
    }
    const provisoire = `${fichier}.${process.pid}.tmp`;
    const { volumes, apresJours, courrierApresJours } = nouveau;
    writeFileSync(provisoire, JSON.stringify({
      volumes: volumes.map(({ id, chemin, type, place }) => (id === 'principal' ? { id, type, place } : { id, chemin, type, place })),
      apresJours,
      courrierApresJours,
    }, null, 2));
    renameSync(provisoire, fichier);
    config = { ...nouveau, source: 'fichier' };
    return etat();
  }

  return {
    chemin, choisir, assigner, oublier, toucher, volumeDe, disponible: (id) => disponible(volume(id)),
    effacerPlusTard, effacerEnAttente, hierarchiser, etat, enregistrer,
    // Le volume `id` tel que réglé (null s'il n'existe pas), et s'il est branché.
    volume: (id) => volume(id) || null,
    // D'autres données que les fichiers (le courrier archivé, L6) peuvent occuper un volume :
    // on ne doit pas pouvoir le retirer tant qu'elles y sont.
    signalerOccupation(f) { occupesParAilleurs = f; },
    get config() { return config; },
  };
}
