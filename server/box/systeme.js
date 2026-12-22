/**
 * BOX MAISON — santé de l'appareil et tests d'intégrité, pour le panneau d'administration.
 *
 * Tout ce module LIT : rien n'y modifie le courrier. Le seul fichier qu'il écrit est un
 * fichier d'essai de 4 Mo, effacé aussitôt, pour vérifier que le support relit bien ce
 * qu'on lui confie (une carte SD fatiguée accepte l'écriture et rend autre chose).
 *
 * Rien de ce qui sort d'ici n'est confidentiel : des températures, des tailles, des durées.
 * Le contenu du courrier reste chiffré pour le propriétaire, que la box n'a pas.
 */
import os from 'node:os';
import { readdirSync, readFileSync, statSync, openSync, writeSync, fsyncSync, closeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

/** Seuils de température (°C) : au-delà d'ATTENTION un Raspberry Pi commence à ralentir. */
export const ATTENTION_C = 70;
export const CRITIQUE_C = 80;

/**
 * Températures des capteurs du noyau Linux (Raspberry Pi, mini-PC). Ailleurs (Windows, macOS),
 * aucune source fiable sans droits administrateur : une liste vide, que l'interface dit telle.
 * @param {{ racine?: string, plateforme?: string }} [o]  `racine` sert aux tests
 * @returns {{ capteur: string, celsius: number }[]}
 */
export function lireTemperatures({ racine = '/sys/class/thermal', plateforme = process.platform } = {}) {
  if (plateforme !== 'linux') return [];
  let zones;
  try { zones = readdirSync(racine).filter((z) => /^thermal_zone\d+$/.test(z)); } catch { return []; }
  const out = [];
  for (const z of zones.sort((a, b) => Number(a.slice(12)) - Number(b.slice(12)))) {
    try {
      const milli = Number(readFileSync(join(racine, z, 'temp'), 'utf8').trim());
      if (!Number.isFinite(milli)) continue;
      let type = z;
      try { type = readFileSync(join(racine, z, 'type'), 'utf8').trim() || z; } catch { /* sans nom */ }
      // Certains noyaux donnent des degrés, la plupart des millièmes de degré.
      const celsius = Math.abs(milli) > 200 ? milli / 1000 : milli;
      if (celsius > -40 && celsius < 150) out.push({ capteur: type, celsius: Math.round(celsius * 10) / 10 });
    } catch { /* capteur illisible : on passe */ }
  }
  return out;
}

/** Niveau d'une température : 'ok', 'attention' ou 'critique'. */
export const niveauTemperature = (c) => (c == null ? null : c >= CRITIQUE_C ? 'critique' : c >= ATTENTION_C ? 'attention' : 'ok');

/**
 * Bits de `vcgencmd get_throttled` (Raspberry Pi) : sous-tension et bridage, maintenant et
 * depuis le démarrage. Une alimentation trop faible est la première cause de carte SD abîmée.
 */
export function decoderBridage(texte) {
  const m = /throttled=0x([0-9a-f]+)/i.exec(String(texte || ''));
  if (!m) return null;
  const v = parseInt(m[1], 16);
  const bit = (n) => (v & (1 << n)) !== 0;
  return {
    brut: `0x${m[1]}`,
    sousTension: bit(0), frequenceBridee: bit(1), bridageThermique: bit(2), limiteDouce: bit(3),
    sousTensionDepuisDemarrage: bit(16), frequenceBrideeDepuisDemarrage: bit(17),
    bridageThermiqueDepuisDemarrage: bit(18), limiteDouceDepuisDemarrage: bit(19),
  };
}

/** `vcgencmd get_throttled`, s'il existe (Raspberry Pi OS). null partout ailleurs. */
export function lireBridage({ executer = execFile } = {}) {
  if (process.platform !== 'linux') return Promise.resolve(null);
  return new Promise((ok) => {
    try {
      executer('vcgencmd', ['get_throttled'], { timeout: 2000 }, (err, sortie) => ok(err ? null : decoderBridage(sortie)));
    } catch { ok(null); }
  });
}

/** Le modèle de la machine (« Raspberry Pi 4 Model B Rev 1.4 »), quand le noyau le donne. */
export function lireModele({ fichier = '/proc/device-tree/model' } = {}) {
  try { return readFileSync(fichier, 'utf8').replace(/\0/g, '').trim() || null; } catch { return null; }
}

/**
 * La santé de l'appareil, à l'instant.
 * @param {{ demarreeLe: string, espace?: object, temperatures?: Function, bridage?: Function }} o
 */
export async function sante({ demarreeLe, espace = null, temperatures = lireTemperatures, bridage = lireBridage } = {}) {
  const capteurs = temperatures();
  const max = capteurs.length ? Math.max(...capteurs.map((c) => c.celsius)) : null;
  const memoire = { totale: os.totalmem(), libre: os.freemem(), box: process.memoryUsage().rss };
  const charge = os.loadavg(); // [0,0,0] sous Windows : on le dit plutôt que d'afficher 0
  const processeurs = os.cpus().length || 1;
  const throttled = await bridage();
  const alertes = [];
  if (max != null && max >= CRITIQUE_C) alertes.push(`Température critique (${max} °C) : l'appareil se bride, aérez-le ou ajoutez un dissipateur.`);
  else if (max != null && max >= ATTENTION_C) alertes.push(`Température élevée (${max} °C).`);
  if (throttled?.sousTension) alertes.push('Sous-tension en ce moment : l’alimentation est trop faible, la carte SD risque de s’abîmer.');
  else if (throttled?.sousTensionDepuisDemarrage) alertes.push('Une sous-tension a eu lieu depuis le démarrage : vérifiez l’alimentation.');
  if (memoire.libre / memoire.totale < 0.05) alertes.push('Mémoire presque pleine.');
  if (espace?.libre != null && espace?.total) {
    if (espace.libre < 500 * 1024 * 1024 || espace.libre / espace.total < 0.05) alertes.push('Le support des données est presque plein.');
  }
  return {
    mesureLe: new Date().toISOString(),
    machine: { nom: os.hostname(), modele: lireModele(), plateforme: process.platform, arch: process.arch, systeme: `${os.type()} ${os.release()}`, node: process.version },
    temperature: { capteurs, max, niveau: niveauTemperature(max), mesurable: capteurs.length > 0 },
    alimentation: throttled,
    processeur: { coeurs: processeurs, charge: process.platform === 'win32' ? null : charge.map((c) => Math.round(c * 100) / 100) },
    memoire,
    disponibilite: { systeme: Math.round(os.uptime()), box: Math.round((Date.now() - Date.parse(demarreeLe)) / 1000) },
    espace,
    alertes,
  };
}

// ── Tests d'intégrité ─────────────────────────────────────────────────────────

async function chrono(id, nom, fn) {
  const debut = performance.now();
  try {
    const r = await fn();
    return { id, nom, ok: r.ok !== false, niveau: r.niveau || (r.ok === false ? 'erreur' : 'ok'), detail: r.detail, mesures: r.mesures, ms: Math.round(performance.now() - debut) };
  } catch (e) {
    return { id, nom, ok: false, niveau: 'erreur', detail: e.message, ms: Math.round(performance.now() - debut) };
  }
}

/** La base SQLite : `quick_check` (rapide) ou `integrity_check` (lit chaque page). */
export function controleBase(db, complet = false) {
  const lignes = db.prepare(`PRAGMA ${complet ? 'integrity_check(20)' : 'quick_check(20)'}`).all().map((r) => Object.values(r)[0]);
  const ok = lignes.length === 1 && lignes[0] === 'ok';
  return { ok, detail: ok ? (complet ? 'Chaque page de la base a été relue : aucune erreur.' : 'Structure de la base saine.') : `Anomalies : ${lignes.slice(0, 5).join(' ; ')}` };
}

/**
 * Le support relit-il ce qu'on lui écrit ? Un fichier aléatoire, forcé jusqu'au disque
 * (fsync), relu et comparé. Donne au passage les débits d'écriture et de lecture.
 */
export function controleEcriture(dossier, taille = 4 * 1024 * 1024) {
  const fichier = join(dossier, `.essai-integrite-${randomBytes(6).toString('hex')}`);
  const donnees = randomBytes(taille);
  const attendu = createHash('sha256').update(donnees).digest('hex');
  try {
    const t0 = performance.now();
    const fd = openSync(fichier, 'w');
    try { writeSync(fd, donnees); fsyncSync(fd); } finally { closeSync(fd); }
    const t1 = performance.now();
    const relu = readFileSync(fichier);
    const t2 = performance.now();
    const ok = relu.length === taille && createHash('sha256').update(relu).digest('hex') === attendu;
    const debit = (ms) => Math.round((taille / 1048576) / Math.max(ms / 1000, 0.001) * 10) / 10;
    const mesures = { ecritureMoS: debit(t1 - t0), lectureMoS: debit(t2 - t1) };
    return {
      ok,
      niveau: ok ? (mesures.ecritureMoS < 2 ? 'attention' : 'ok') : 'erreur',
      detail: ok
        ? `${taille / 1048576} Mo écrits puis relus à l’identique (écriture ${mesures.ecritureMoS} Mo/s, lecture ${mesures.lectureMoS} Mo/s${mesures.ecritureMoS < 2 ? ' : support lent' : ''}).`
        : 'Le support n’a pas rendu ce qu’on lui a écrit : il est probablement défaillant, sauvegardez puis remplacez-le.',
      mesures,
    };
  } finally {
    rmSync(fichier, { force: true });
  }
}

/**
 * Les objets du dépôt (courrier déposé pour vous, sauvegardes de vos invités) : chacun est
 * relu et comparé à l'empreinte notée à son arrivée, et chaque boîte à son compteur de place.
 */
export function controleDepot(db, { maxObjets = 50_000 } = {}) {
  const existe = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'depot_objets'").get();
  if (!existe) return { ok: true, detail: 'Dépôt opaque inactif : rien à vérifier.' };
  let n = 0;
  let abimes = 0;
  for (const o of db.prepare('SELECT chiffre, empreinte, taille FROM depot_objets LIMIT ?').iterate(maxObjets)) {
    n += 1;
    const b = Buffer.from(o.chiffre);
    if (b.length !== o.taille || createHash('sha256').update(b).digest('hex') !== o.empreinte) abimes += 1;
  }
  const ecarts = db.prepare(`SELECT b.boite FROM depot_boites b
    LEFT JOIN (SELECT boite, SUM(taille) AS t FROM depot_objets GROUP BY boite) o ON o.boite = b.boite
    WHERE b.revoquee = 0 AND b.utilise != COALESCE(o.t, 0)`).all().length;
  const ok = abimes === 0;
  return {
    ok,
    niveau: !ok ? 'erreur' : ecarts ? 'attention' : 'ok',
    detail: `${n} objet(s) relu(s)${abimes ? `, ${abimes} ne correspondent plus à leur empreinte` : ', tous intacts'}${ecarts ? ` ; ${ecarts} boîte(s) au compteur de place décalé (sans perte, corrigé à la prochaine écriture)` : ''}.`,
    mesures: { objets: n, abimes, compteursDecales: ecarts },
  };
}

/** Les fichiers partagés : chaque morceau d'un fichier complet est présent, à la bonne taille. */
export function controleFichiers(db, racine, { morceau = 1024 * 1024, surcout = 0 } = {}) {
  const existe = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'box_fichiers'").get();
  if (!existe) return { ok: true, detail: 'Aucun fichier partagé.' };
  const fichiers = db.prepare('SELECT id, taille, morceaux FROM box_fichiers WHERE complet = 1').all();
  let manquants = 0;
  for (const f of fichiers) {
    for (let k = 0; k < f.morceaux; k++) {
      const attendu = Math.min(morceau, f.taille - k * morceau) + surcout;
      let t = -1;
      try { t = statSync(join(racine, f.id, String(k))).size; } catch { /* absent */ }
      if (t !== attendu) { manquants += 1; break; }
    }
  }
  return {
    ok: manquants === 0,
    detail: manquants ? `${manquants} fichier(s) partagé(s) sur ${fichiers.length} incomplet(s) sur le disque : retirez-les et partagez-les de nouveau.` : `${fichiers.length} fichier(s) partagé(s), tous complets.`,
    mesures: { fichiers: fichiers.length, incomplets: manquants },
  };
}

/** L'heure de la box contre celle du serveur : un écart casse les codes à usage unique et les échéances. */
export function controleHorloge(ecartMs) {
  if (ecartMs == null) return { ok: true, niveau: 'attention', detail: 'Serveur injoignable : heure non comparée.' };
  const s = Math.round(Math.abs(ecartMs) / 1000);
  const ok = s < 120;
  return { ok, niveau: ok ? (s > 30 ? 'attention' : 'ok') : 'erreur', detail: `Écart avec le serveur : ${s} s${ok ? '' : ' — réglez l’heure de la box (NTP)'}.`, mesures: { ecartSecondes: s } };
}

/** La dernière sauvegarde : assez récente, et lisible. */
export function controleSauvegarde({ volume, derniere, erreur, lireEntete, periodeHeures = 24 }) {
  if (!volume) return { ok: true, niveau: 'attention', detail: 'Aucune sauvegarde automatique choisie.' };
  if (erreur) return { ok: false, detail: `Dernière sauvegarde en échec : ${erreur}` };
  const age = derniere ? (Date.now() - Date.parse(derniere)) / 3_600_000 : Infinity;
  if (age > periodeHeures * 2 + 1) return { ok: false, detail: derniere ? `Dernière sauvegarde il y a ${Math.round(age)} h : le support est-il branché ?` : 'Aucune sauvegarde écrite pour l’instant.' };
  if (lireEntete) {
    const e = lireEntete();
    if (!e) return { ok: false, detail: 'La dernière sauvegarde ne se relit pas.' };
  }
  return { ok: true, detail: `Dernière sauvegarde il y a ${age < 1 ? 'moins d’une heure' : `${Math.round(age)} h`}, lisible.` };
}

/**
 * Tous les contrôles, dans l'ordre. `complet` relit chaque page de la base (plus long sur
 * une grosse base : quelques secondes par Go sur un Raspberry Pi).
 */
export async function verifierIntegrite({ db, dossier, racineFichiers, ecartHorloge, sauvegarde, complet = false, morceau, surcout }) {
  const controles = [];
  controles.push(await chrono('base', 'Base de données', () => controleBase(db, complet)));
  controles.push(await chrono('support', 'Écriture et relecture du support', () => controleEcriture(dossier)));
  controles.push(await chrono('depot', 'Objets du dépôt', () => controleDepot(db)));
  if (racineFichiers) controles.push(await chrono('fichiers', 'Fichiers partagés', () => controleFichiers(db, racineFichiers, { morceau, surcout })));
  controles.push(await chrono('horloge', 'Heure', async () => controleHorloge(await ecartHorloge?.())));
  if (sauvegarde) controles.push(await chrono('sauvegarde', 'Sauvegarde', () => controleSauvegarde(sauvegarde)));
  const pire = controles.some((c) => c.niveau === 'erreur') ? 'erreur' : controles.some((c) => c.niveau === 'attention') ? 'attention' : 'ok';
  return { faitLe: new Date().toISOString(), complet, resultat: pire, controles };
}
