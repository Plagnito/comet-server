#!/usr/bin/env node
/**
 * BOX MAISON — le programme qui tourne chez l'utilisateur.
 *
 *   COMET_CENTRAL=https://votre-serveur-comet.exemple \
 *   COMET_BOX_JETON=cbx_… \
 *   COMET_BOX_DATA=./box-data \
 *   node box/index.js            (ou : npm run box)
 *
 * Réglages facultatifs :
 *   COMET_BOX_PORT_LOCAL   port d'écoute sur le réseau local (4799 ; 0 = désactivé ; auto)
 *   COMET_BOX_VOLUMES      supports de stockage proposés, séparés par « ; » (un partage
 *                          réseau, un disque monté ailleurs) au lieu de la détection auto
 *   COMET_BOX_RELEVE_MS    période de la relève de secours (60 000)
 *
 * Étape 1 : elle relit la boîte de son propriétaire chez le central, l'écrit dans SA base,
 *   et répond aux lectures que le central lui relaie (même code que le central).
 * Étape 2 : un canal chiffré de bout en bout (Noise XX, client/src/noise.js) entre les
 *   appareils du propriétaire et elle — à travers le central, qui ne voit que des octets
 *   chiffrés, ou DIRECTEMENT sur le réseau local quand l'appareil est à la maison. Par ce
 *   canal passent aussi la gestion du stockage externe (clé USB) et les sauvegardes.
 *
 * La box ne voit jamais le contenu du courrier : il lui arrive chiffré pour son
 * propriétaire, et elle n'a pas sa clé.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { networkInterfaces, hostname } from 'node:os';
import { createServer } from 'node:http';

const CENTRAL = String(process.env.COMET_CENTRAL || '').replace(/\/+$/, '');
const JETON = String(process.env.COMET_BOX_JETON || '').trim();
const BASE = resolve(process.env.COMET_BOX_DATA || './box-data');
const RELEVE_MS = Number(process.env.COMET_BOX_RELEVE_MS) || 60_000;
// « 0 » désactive l'écoute locale ; « auto » laisse le système choisir un port libre.
const PORT_LOCAL_BRUT = process.env.COMET_BOX_PORT_LOCAL ?? '4799';
const ECOUTE_LOCALE = PORT_LOCAL_BRUT !== '0';
const PORT_LOCAL = PORT_LOCAL_BRUT === 'auto' ? 0 : Number(PORT_LOCAL_BRUT);
/** Code de sortie qui demande un redémarrage (données déplacées, sauvegarde restaurée). */
const REDEMARRER = 75;

if (!/^https?:\/\//.test(CENTRAL) || !JETON.startsWith('cbx_')) {
  console.error('Box : définissez COMET_CENTRAL (https://…) et COMET_BOX_JETON (cbx_…, créé dans Paramètres → Box maison).');
  process.exit(2);
}

// ── Superviseur ────────────────────────────────────────────────────────────
// Déplacer la base sur une clé USB ou restaurer une sauvegarde exige de rouvrir la base :
// la box se relance elle-même, sans dépendre d'un gestionnaire de services.
if (!process.env.COMET_BOX_ENFANT) {
  let arret = false;
  let enfant = null;
  const lancer = () => {
    // Canal IPC : sous Windows, tuer le superviseur ne prévient pas l'enfant (aucun signal) ;
    // l'enfant guette la coupure de ce canal pour ne pas survivre seul, tunnel ouvert.
    enfant = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, COMET_BOX_ENFANT: '1' }, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    enfant.on('exit', (code) => {
      if (!arret && code === REDEMARRER) { lancer(); return; }
      process.exit(code ?? 0);
    });
  };
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { arret = true; enfant?.kill(s); });
  lancer();
} else {
  if (process.send) process.on('disconnect', () => process.exit(0));
  await demarrer();
}

async function demarrer() {
  mkdirSync(BASE, { recursive: true });
  const stockage = await import('./stockage.js');
  const { dossier: DONNEES, externe } = stockage.emplacementDonnees(BASE);
  if (externe && !existsSync(join(DONNEES, 'box.db'))) {
    // Surtout ne pas créer une base vide à la place : la box « marcherait », vide, et
    // accuserait réception du courrier dans une base qui disparaîtrait au prochain branchement.
    console.error(`Box : les données sont sur un support externe introuvable (${DONNEES}). Branchez-le, puis relancez la box.`);
    process.exit(4);
  }
  // Restauration demandée au tour précédent : on échange les bases tant qu'aucune n'est ouverte.
  const cible = join(DONNEES, 'box.db');
  if (existsSync(`${cible}.restauree`)) {
    // L'ancienne base part AVEC son journal (-wal, -shm). Laissés là, SQLite les rejouerait
    // par-dessus la base restaurée et annulerait la restauration sans une erreur.
    const suffixe = `.avant-restauration-${Date.now()}`;
    for (const ext of ['', '-wal', '-shm']) if (existsSync(cible + ext)) renameSync(cible + ext, cible + suffixe + ext);
    renameSync(`${cible}.restauree`, cible);
    console.log('Box : sauvegarde restaurée.');
  }

  // ── Environnement AVANT de charger le code du serveur ──────────────────────
  // La base et les secrets de la box sont les siens ; server/.env n'est jamais lu ici.
  const fichierSecret = join(BASE, 'secret-local');
  if (!existsSync(fichierSecret)) writeFileSync(fichierSecret, randomBytes(48).toString('hex'), { mode: 0o600 });
  process.env.JWT_SECRET = readFileSync(fichierSecret, 'utf8').trim();
  process.env.COMET_DATA_DIR = BASE;
  process.env.COMET_DB_PATH = cible;
  process.env.COMET_TRUST_PROXY = 'loopback';
  delete process.env.COMET_SEED_DEMO;

  const { default: express } = await import('express');
  const { default: WebSocket, WebSocketServer } = await import('ws');
  const { db, purgeExpired } = await import('../src/db.js');
  const { signToken } = await import('../src/auth.js');
  const { default: routesCourrier } = await import('../src/routes/mail.js');
  const noise = await import('../../client/src/noise.js');
  // Étape 3 : dépôts opaques. Comme au central, rien ne s'active sans COMET_DEPOT_OPAQUE=1.
  const DEPOT_ACTIF = process.env.COMET_DEPOT_OPAQUE === '1';
  const depot = DEPOT_ACTIF ? await import('../src/services/depot.js') : null;
  const hpke = await import('../../client/src/hpke.js');
  const depotAppareil = await import('../../client/src/depot.js');
  const { applyRules } = await import('../src/services/rules.js');

  db.exec(`
    CREATE TABLE IF NOT EXISTS box_etat (k TEXT PRIMARY KEY, v TEXT);
    -- Les messages dont le central a effacé sa copie : la box en est seule détentrice, c'est
    -- donc chez elle que se font leurs modifications.
    CREATE TABLE IF NOT EXISTS box_autorite (item_id INTEGER PRIMARY KEY);
    -- Ces déclencheurs sont des RÈGLES DU CENTRAL (une clé RSA remplacée invalide l'identité
    -- de signature et le certificat). La box ne décide rien : elle recopie les valeurs que
    -- le central a déjà tranchées. Les laisser ici effacerait en silence la clé de signature
    -- recopiée dès que la clé de chiffrement d'un compte change.
    DROP TRIGGER IF EXISTS cle_signature_suit_cle_rsa;
    DROP TRIGGER IF EXISTS certificat_suit_les_cles;
    -- Étape 3 : une paire de boîtes de dépôt PAR CORRESPONDANT (recherche ECLIPSE-16, « C ») :
    -- l'une ici, jointe à travers le central ; l'autre au central, en secours quand la box
    -- est éteinte. Les droits sont gardés ici : le central n'en a que les empreintes.
    CREATE TABLE IF NOT EXISTS box_correspondants (
      adresse  TEXT PRIMARY KEY,
      locale   TEXT NOT NULL,
      centrale TEXT NOT NULL,
      cree_a   TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Renouvellement des droits d'un correspondant : la date du dernier, et les secrets de secours
  // EN COURS de remplacement (posés avant d'appeler le central, adoptés après).
  for (const [col, ddl] of [['renouvele_a', 'TEXT'], ['rotation', 'TEXT']]) {
    if (!db.prepare('PRAGMA table_info(box_correspondants)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE box_correspondants ADD COLUMN ${col} ${ddl}`);
  }
  const lireEtat = (k) => db.prepare('SELECT v FROM box_etat WHERE k = ?').get(k)?.v ?? null;
  const ecrireEtat = (k, v) => db.prepare('INSERT INTO box_etat (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
  // Ce que la box fait, pour qui la laisse tourner : des compteurs depuis le démarrage et les
  // derniers événements du journal, montrés sur la page locale. Une adresse n'y figure jamais
  // (la page se lit sans connexion depuis tout le réseau de la maison) : elle est masquée.
  const stats = {
    demarreeLe: new Date().toISOString(),
    connexionsAuCentral: 0, deconnexions: 0, relevees: 0, elementsRecus: 0, elementsRetires: 0,
    lecturesRelayees: 0, canauxOuverts: 0, depotsRecus: 0, demandesEnEchec: 0, sauvegardes: 0,
  };
  const evenements = [];
  const masquer = (t) => String(t).replace(/[^\s@<>"']+@[^\s@<>"']+/g, 'une adresse');
  const journal = (...a) => {
    const quand = new Date().toISOString();
    console.log(quand, 'box :', ...a);
    evenements.push({ quand, texte: masquer(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')).slice(0, 300) });
    if (evenements.length > 40) evenements.shift();
  };

  // ── Réglages techniques (Paramètres → Box maison → Administration) ─────────
  // Gardés dans box_etat : ils survivent aux redémarrages et suivent la base sur un support
  // externe. Une valeur absente vaut le défaut (variables d'environnement comprises).
  const REGLAGES = {
    releveMinutes: { cle: 'releve_minutes', min: 1, max: 60, defaut: () => Math.max(1, Math.round(RELEVE_MS / 60_000)) },
    sauvegardeHeures: { cle: 'sauvegarde_heures', min: 6, max: 168, defaut: () => 24 },
    sauvegardesGardees: { cle: 'sauvegardes_gardees', min: 1, max: 60, defaut: () => 7 },
    alerteTemperature: { cle: 'alerte_temperature', min: 50, max: 95, defaut: () => 75 },
  };
  const reglage = (nom) => {
    const r = REGLAGES[nom];
    const n = Number(lireEtat(r.cle));
    return Number.isInteger(n) && n >= r.min && n <= r.max ? n : r.defaut();
  };
  const pageLocaleActive = () => lireEtat('page_locale') !== '0';
  function lireReglages() {
    const out = { pageLocale: pageLocaleActive() };
    for (const [nom, r] of Object.entries(REGLAGES)) out[nom] = { valeur: reglage(nom), min: r.min, max: r.max, defaut: r.defaut() };
    return out;
  }
  function changerReglages(m) {
    const changes = [];
    for (const [nom, r] of Object.entries(REGLAGES)) {
      if (m[nom] == null) continue;
      const n = Number(m[nom]);
      if (!Number.isInteger(n) || n < r.min || n > r.max) throw new Error(`Réglage « ${nom} » invalide : entre ${r.min} et ${r.max}.`);
      ecrireEtat(r.cle, n);
      changes.push(`${nom} = ${n}`);
    }
    if (m.pageLocale != null) { ecrireEtat('page_locale', m.pageLocale ? 1 : 0); changes.push(`page locale ${m.pageLocale ? 'affichée' : 'masquée'}`); }
    if (changes.length) journal(`réglages : ${changes.join(', ')}`);
    return lireReglages();
  }

  // Températures des dernières 24 h (une mesure toutes les 5 min), en mémoire : de quoi voir
  // si la box chauffe la nuit ou pendant une sauvegarde, sans rien écrire sur la carte SD.
  const systeme = await import('./systeme.js');
  const historiqueTemp = [];
  let derniereAlerteTemp = 0;
  function mesurerTemperature() {
    const capteurs = systeme.lireTemperatures();
    if (!capteurs.length) return;
    const max = Math.max(...capteurs.map((c) => c.celsius));
    historiqueTemp.push({ t: new Date().toISOString(), c: max });
    if (historiqueTemp.length > 288) historiqueTemp.shift();
    if (max >= reglage('alerteTemperature') && Date.now() - derniereAlerteTemp > 3_600_000) {
      derniereAlerteTemp = Date.now();
      journal(`température élevée : ${max} °C (seuil ${reglage('alerteTemperature')} °C)`);
    }
  }
  mesurerTemperature();
  setInterval(mesurerTemperature, 5 * 60_000).unref();

  // Les fichiers que le propriétaire partage depuis sa box (box/fichiers.js).
  const moduleFichiers = await import('./fichiers.js');
  const { MORCEAU: MORCEAU_FICHIER, SURCOUT: SURCOUT_FICHIER } = moduleFichiers;
  const fichiers = moduleFichiers.fichiersBox({ db, dossier: DONNEES, journal, stats });
  fichiers.purger();

  // Étape 4 : le relais « Ouvert à : moi seul / mes invités » (box/invites.js).
  const invites = depot ? (await import('./invites.js')).relaisInvites({
    db, depot, lireEtat, ecrireEtat,
    adresseRelais: () => (lireEtat('relais') ? `${CENTRAL}/api/box/relais/${lireEtat('relais')}/depot/v1` : null),
  }) : null;

  // ── Clé statique du canal chiffré ──────────────────────────────────────────
  // Gardée dans le dossier de la box, JAMAIS sur un support externe : une clé USB perdue
  // ne doit pas permettre de se faire passer pour la box.
  const fichierCle = join(BASE, 'cle-canal');
  if (!existsSync(fichierCle)) writeFileSync(fichierCle, noise.hex(await noise.exporterSecret(await noise.genererPaire())), { mode: 0o600 });
  const cleStatique = await noise.importerPaire(noise.deHex(readFileSync(fichierCle, 'utf8').trim()));
  const cleCanalB64 = noise.b64(cleStatique.publique);

  // ── Relève : le central → la base de la box ───────────────────────────────
  const colonnes = new Map();
  const colonnesDe = (table) => {
    if (!colonnes.has(table)) colonnes.set(table, new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)));
    return colonnes.get(table);
  };

  // Insère ou met à jour en gardant LES MÊMES numéros que le central ; seules les colonnes
  // connues des deux côtés passent (une box d'une autre version ne casse pas).
  function ecrireLignes(table, lignes, conflit = 'id') {
    if (!lignes?.length) return;
    const dispo = colonnesDe(table);
    const cles = conflit.split(',').map((x) => x.trim());
    for (const l of lignes) {
      const cols = Object.keys(l).filter((c) => dispo.has(c));
      const maj = cols.filter((c) => !cles.includes(c)).map((c) => `${c} = excluded.${c}`);
      db.prepare(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
         ON CONFLICT(${conflit}) DO ${maj.length ? `UPDATE SET ${maj.join(', ')}` : 'NOTHING'}`,
      ).run(...cols.map((c) => l[c]));
    }
  }

  function importer({ lignes, supprimes, oublies, tri }) {
    const { comptes = [], messages = [], recipients = [], cles = [], items = [] } = lignes || {};
    // Clés étrangères suspendues le temps du lot (références hors lot, ordre quelconque).
    // La pragma ne se change pas dans une transaction : avant BEGIN.
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      // Les comptes système créés au premier lancement de la box cèdent la place à ceux du
      // central de même adresse.
      for (const c of comptes) {
        // Un correspondant connu d'abord par un dépôt (numéro local, voir BASE_LOCALE) prend le
        // numéro du central quand celui-ci le transmet : ses messages le suivent.
        const ancien = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(c.email, c.id);
        if (ancien) db.prepare('UPDATE messages SET sender_id = ? WHERE sender_id = ?').run(c.id, ancien.id);
        db.prepare('DELETE FROM users WHERE email = ? AND id <> ?').run(c.email, c.id);
      }
      ecrireLignes('users', comptes);
      ecrireLignes('messages', messages);
      const mids = [...new Set(recipients.map((r) => r.message_id).concat(messages.map((m) => m.id)))];
      for (const mid of mids) db.prepare('DELETE FROM recipients WHERE message_id = ?').run(mid);
      ecrireLignes('recipients', recipients);
      ecrireLignes('message_keys', cles, 'message_id, user_id');
      ecrireLignes('mail_items', items);
      for (const id of supprimes || []) {
        const it = db.prepare('SELECT message_id FROM mail_items WHERE id = ?').get(id);
        db.prepare('DELETE FROM mail_items WHERE id = ?').run(id);
        db.prepare('DELETE FROM box_autorite WHERE item_id = ?').run(id);
        if (it && !db.prepare('SELECT 1 FROM mail_items WHERE message_id = ?').get(it.message_id)) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(it.message_id);
        }
      }
      for (const id of oublies || []) db.prepare('INSERT OR IGNORE INTO box_autorite (item_id) VALUES (?)').run(id);
      // Règles de tri et catégories du propriétaire : remplacées par l'instantané du central
      // (mêmes numéros, pour que « cat:<n> » désigne la même catégorie des deux côtés).
      const p = Number(lireEtat('proprietaire'));
      if (tri && p) {
        if (Array.isArray(tri.categories)) {
          db.prepare('DELETE FROM mail_categories WHERE user_id = ?').run(p);
          ecrireLignes('mail_categories', tri.categories.filter((c) => c.user_id === p));
        }
        if (Array.isArray(tri.regles)) {
          db.prepare('DELETE FROM mail_rules WHERE user_id = ?').run(p);
          ecrireLignes('mail_rules', tri.regles.filter((r) => r.user_id === p));
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }

  async function central(chemin, options = {}) {
    const r = await fetch(`${CENTRAL}${chemin}`, {
      ...options,
      headers: { Authorization: `Bearer ${JETON}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const corps = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(corps.error || `HTTP ${r.status}`), { statut: r.status });
    return corps;
  }

  // ── Limite de place (réglée par le propriétaire, Paramètres → Box maison) ──────
  // Mesure et purge : stockage.js (occupationBase, purgerPlusVieux).
  const occupation = () => stockage.occupationBase(db);
  const limiteOctets = () => Math.max(0, Number(lireEtat('limite_octets') || 0));
  function purgerPlusVieux(limite) {
    const n = stockage.purgerPlusVieux(db, limite);
    if (n) journal(`limite de place : ${n} message(s) parmi les plus vieux effacé(s)`);
    return n;
  }

  /** Reste-t-il de la place pour relever ? (purge d'abord, si le propriétaire l'a voulu) */
  function placePourRelever() {
    const limite = limiteOctets();
    if (!limite || occupation() < limite) return true;
    if (lireEtat('purge_auto') === '1') purgerPlusVieux(limite);
    return occupation() < limite;
  }

  const etatPlace = () => ({
    ...stockage.espaceDonnees(DONNEES),
    courrier: occupation(),
    limite: limiteOctets() || null,
    purgeAuto: lireEtat('purge_auto') === '1',
    plein: lireEtat('plein') === '1',
    externe,
  });

  let releveEnCours = null;
  /** Relève jusqu'à être à jour. Une seule à la fois : les appels concurrents l'attendent. */
  function relever() {
    if (!releveEnCours) {
      releveEnCours = (async () => {
        let tour = 0;
        for (;;) {
          // Box pleine : on s'arrête AVANT de demander un lot. Le central garde les messages,
          // exactement comme si la box était éteinte ; rien ne se perd.
          if (!placePourRelever()) {
            if (lireEtat('plein') !== '1') journal('limite de place atteinte : relève suspendue, le central garde les nouveaux messages');
            ecrireEtat('plein', 1);
            break;
          }
          if (lireEtat('plein') === '1') { ecrireEtat('plein', 0); journal('place retrouvée : relève reprise'); }
          const depuis = Number(lireEtat('curseur') || 0);
          const lot = await central(`/api/box/journal?depuis=${depuis}&limite=500`);
          if (lot.userId) ecrireEtat('proprietaire', lot.userId);
          importer(lot);
          // Accuser APRÈS l'écriture validée, jamais avant : si le central oublie un message
          // que la box n'a pas réellement écrit, il n'existe plus nulle part.
          await central('/api/box/recu', {
            method: 'POST',
            body: JSON.stringify({ items: (lot.lignes?.items || []).map((i) => i.id), jusqua: lot.curseur }),
          });
          ecrireEtat('curseur', lot.curseur);
          const n = lot.lignes?.items?.length || 0;
          stats.relevees += 1; stats.elementsRecus += n; stats.elementsRetires += lot.supprimes?.length || 0;
          if (n || lot.supprimes?.length) journal(`${n} élément(s) reçu(s), ${lot.supprimes?.length || 0} retiré(s)`);
          if (!lot.encore || ++tour > 1000) break;
        }
        retenirIdentite();
      })().finally(() => { releveEnCours = null; });
    }
    return releveEnCours;
  }
  /**
   * Relève qui voit tout ce que le central avait À CET INSTANT. Une relève déjà en cours a pu
   * lire le journal AVANT le changement qui nous intéresse (une suppression, par exemple) :
   * l'attendre ne suffit pas, il en faut une autre derrière. `jusque` évite cette seconde
   * relève quand la première a déjà atteint le curseur demandé.
   */
  async function releverAJour(jusque = Infinity) {
    const enRetard = () => jusque > Number(lireEtat('curseur') || 0);
    if (releveEnCours && enRetard()) await releveEnCours.catch(() => {});
    if (enRetard()) await relever();
  }

  // ── Étape 3 : dépôts opaques ──────────────────────────────────────────────
  // Ce que la box écrit d'elle-même (un message arrivé par dépôt) prend un numéro à partir de
  // BASE_LOCALE : la base de la box garde LES MÊMES numéros que le central pour tout ce qui
  // vient de lui, et un numéro local qui en croiserait un ne doit jamais exister.
  const BASE_LOCALE = 2 ** 50;
  const prochainId = (table) => Math.max(BASE_LOCALE, Number(db.prepare(`SELECT MAX(id) AS m FROM ${table}`).get().m || 0) + 1);
  const td = new TextDecoder();
  let tunnelActuel = null;

  /** Prépare (une fois) les boîtes d'un correspondant et rend ce qu'un appareil signera. */
  async function preparerDepot(pour) {
    if (!depot) throw new Error('Dépôt opaque désactivé.');
    const adresse = String(pour || '').trim().toLowerCase();
    if (adresse.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(adresse)) throw new Error('Adresse invalide.');
    const relais = lireEtat('relais');
    if (!relais) throw new Error('La box n\'est pas encore connectée au central.');
    if (!db.prepare('SELECT 1 FROM box_correspondants WHERE adresse = ?').get(adresse)) {
      const locale = await depotAppareil.nouvelleBoite();
      const centrale = await depotAppareil.nouvelleBoite();
      // La boîte de secours d'abord : si le central refuse, rien n'est créé ici.
      await central('/api/depot/v1/boites', { method: 'POST', body: JSON.stringify({ boite: centrale.boite, empreintes: centrale.empreintes }) });
      depot.creerBoite({ boite: locale.boite, empreintes: locale.empreintes });
      db.prepare('INSERT INTO box_correspondants (adresse, locale, centrale) VALUES (?, ?, ?)').run(adresse,
        JSON.stringify({ boite: locale.boite, secrets: locale.secrets }), JSON.stringify({ boite: centrale.boite, secrets: centrale.secrets }));
    }
    return descripteurDe(adresse);
  }

  /** Ce qu'un appareil signera pour `adresse` : les deux boîtes et leur droit de dépôt actuel. */
  function descripteurDe(adresse) {
    const c = db.prepare('SELECT * FROM box_correspondants WHERE adresse = ?').get(adresse);
    const L = JSON.parse(c.locale); const C = JSON.parse(c.centrale);
    return {
      pour: adresse,
      cle: cleCanalB64,
      depots: [
        { relais: `${CENTRAL}/api/box/relais/${lireEtat('relais')}/depot/v1`, boite: L.boite, depot: L.secrets.depot },
        { relais: `${CENTRAL}/api/depot/v1`, boite: C.boite, depot: C.secrets.depot },
      ],
    };
  }

  /**
   * RENOUVELLEMENT des droits d'un correspondant (un droit a fuité : téléphone perdu,
   * correspondant indélicat). Les quatre droits des deux boîtes sont remplacés d'un bloc ;
   * les mêmes numéros de boîte restent. L'ancien droit de dépôt ne vaut plus rien : un
   * expéditeur qui s'en sert reçoit « introuvable », oublie le descripteur, et son message
   * part par le serveur — rien ne se perd. Le nouveau droit voyage dans le prochain message
   * chiffré que le propriétaire lui écrit.
   *
   * Ordre : intégrer d'abord ce qui attend ; poser les nouveaux secrets de secours EN COURS ;
   * faire tourner le central ; puis, d'une seule écriture, la boîte locale et l'adoption.
   * Une coupure entre le central et l'adoption se rattrape à la relève suivante
   * (resoudreRotation).
   *
   * Pendant qu'un renouvellement attend le central, la relève périodique ne doit PAS trancher
   * la rotation en cours : le nouveau secret n'ouvre pas encore la boîte, elle l'aurait jetée,
   * puis l'adoption aurait écrit une boîte de secours vide (d'où `renouvellements`).
   */
  const renouvellements = new Set();
  async function renouvelerDepot(pour) {
    if (!depot) throw new Error('Dépôt opaque désactivé.');
    const adresse = String(pour || '').trim().toLowerCase();
    if (!db.prepare('SELECT 1 FROM box_correspondants WHERE adresse = ?').get(adresse)) throw new Error('Aucune boîte pour ce correspondant.');
    if (renouvellements.has(adresse)) throw new Error('Un renouvellement est déjà en cours pour ce correspondant.');
    renouvellements.add(adresse);
    try {
      await integrerDepots().catch((e) => journal('dépôts : relève avant renouvellement impossible :', e.message));
      let c = db.prepare('SELECT * FROM box_correspondants WHERE adresse = ?').get(adresse);
      // Un renouvellement précédent interrompu : le trancher d'abord. L'écraser perdrait les
      // seuls secrets qui ouvrent peut-être la boîte de secours.
      if (c.rotation) {
        await resoudreRotation(c).catch(() => {});
        c = db.prepare('SELECT * FROM box_correspondants WHERE adresse = ?').get(adresse);
        if (c.rotation) throw new Error('Le renouvellement précédent n’est pas encore confirmé par le serveur. Réessayez plus tard.');
      }
      const L = JSON.parse(c.locale); const C = JSON.parse(c.centrale);
      const nl = await depotAppareil.nouvelleBoite();
      const nc = await depotAppareil.nouvelleBoite();
      const enCours = JSON.stringify({ boite: C.boite, secrets: nc.secrets });
      db.prepare('UPDATE box_correspondants SET rotation = ? WHERE adresse = ?').run(enCours, adresse);
      const r = await fetch(`${CENTRAL}/api/depot/v1/boites/${C.boite}/rotation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Gestion ${C.secrets.gestion}` },
        body: JSON.stringify({ empreintes: nc.empreintes }),
      });
      if (!r.ok) {
        // Un 502 peut arriver APRÈS que le central a tourné : on ne devine pas, on vérifie.
        // Si rien ne tranche (central injoignable), la rotation reste en attente.
        await resoudreRotation({ adresse, rotation: enCours, centrale: c.centrale }).catch(() => {});
        throw new Error(`Le serveur a refusé le renouvellement (${r.status}).`);
      }
      db.exec('BEGIN');
      try {
        depot.tourner({ boite: L.boite, secret: L.secrets.gestion, empreintes: nl.empreintes });
        db.prepare("UPDATE box_correspondants SET locale = ?, centrale = ?, rotation = NULL, renouvele_a = datetime('now') WHERE adresse = ?")
          .run(JSON.stringify({ boite: L.boite, secrets: nl.secrets }), enCours, adresse);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      journal(`droits de dépôt renouvelés pour ${adresse}.`);
      return descripteurDe(adresse);
    } finally {
      renouvellements.delete(adresse);
    }
  }

  /**
   * Trancher une rotation interrompue (la boîte LOCALE, elle, n'a pas tourné : elle garde ses
   * secrets, valides). Seule une preuve tranche :
   *  - le nouveau secret de lecture ouvre la boîte → le central a tourné, on adopte ;
   *  - il n'ouvre pas, mais l'ancien ouvre → le central n'a pas tourné, on oublie la rotation ;
   *  - sinon (panne, 5xx, 429, injoignable) → on ne sait pas, on garde et on réessaiera.
   * Jeter la rotation sur une simple panne rendrait la boîte de secours illisible pour toujours.
   */
  async function resoudreRotation(c) {
    if (!c.rotation) return null;
    const ouvre = async (secrets) => (await fetch(`${CENTRAL}/api/depot/v1/boites/${JSON.parse(c.rotation).boite}/objets?limite=1`,
      { headers: { Authorization: `Lecture ${secrets.lecture}` } })).status;
    const neuf = await ouvre(JSON.parse(c.rotation).secrets);
    if (neuf === 200) {
      db.prepare('UPDATE box_correspondants SET centrale = ?, rotation = NULL WHERE adresse = ? AND rotation = ?').run(c.rotation, c.adresse, c.rotation);
      journal(`renouvellement interrompu pour ${c.adresse} : adopté.`);
      return 'adoptee';
    }
    if (neuf === 404 && (await ouvre(JSON.parse(c.centrale).secrets)) === 200) {
      db.prepare('UPDATE box_correspondants SET rotation = NULL WHERE adresse = ? AND rotation = ?').run(c.adresse, c.rotation);
      return 'abandonnee';
    }
    return null;
  }

  /** Les correspondants qui ont un droit de dépôt chez cette box (sans les droits eux-mêmes). */
  const listeDepots = () => db.prepare('SELECT adresse, cree_a AS creeLe, renouvele_a AS renouveleLe FROM box_correspondants ORDER BY adresse').all();

  const chaine = (x, n) => typeof x === 'string' && x.length > 0 && x.length <= n;
  const minuscule = (x) => String(x || '').trim().toLowerCase();

  /**
   * Ouvre un objet déposé et l'écrit comme un message reçu. Rend true s'il est NOUVEAU.
   * Un objet illisible ou qui ment est écarté (false) : l'appelant l'efface quand même, sinon
   * il reviendrait à chaque passage.
   */
  async function integrer(adresse, boite, o) {
    let env;
    try {
      const brut = new Uint8Array(Buffer.from(String(o.chiffre || ''), 'base64'));
      const clair = await hpke.ouvrir(cleStatique, brut.subarray(0, 32), depotAppareil.INFO_OBJET, depotAppareil.aadObjet(boite, o.objet), brut.subarray(32));
      env = JSON.parse(td.decode(clair));
    } catch { journal('dépôt illisible : écarté.'); return false; }
    const p = Number(lireEtat('proprietaire'));
    const moi = minuscule(p && db.prepare('SELECT email FROM users WHERE id = ?').get(p)?.email);
    const de = env?.de || {};
    if (!moi || env?.v !== 1 || !chaine(env.id, 200) || !env.id.startsWith('comet:')) { journal('dépôt mal formé : écarté.'); return false; }
    // Le DROIT de dépôt dit qui écrit : cette boîte n'a été donnée qu'à `adresse`. Une
    // enveloppe qui se dit d'un autre est un mensonge (droit fuité, ou recopié).
    if (minuscule(de.adresse) !== adresse) { journal(`dépôt écarté : il se dit de ${minuscule(de.adresse)} dans la boîte de ${adresse}.`); return false; }
    const a = (Array.isArray(env.a) ? env.a : []).map(minuscule);
    const cc = (Array.isArray(env.cc) ? env.cc : []).map(minuscule);
    const cleMessage = Object.entries(env.cles || {}).find(([k]) => minuscule(k) === moi)?.[1];
    const ch = env.chiffre || {};
    if (![...a, ...cc].includes(moi) || !chaine(cleMessage, 2000) || !chaine(ch.ciphertext, 2 * 1024 * 1024) || !chaine(ch.iv, 64)) {
      journal('dépôt incomplet : écarté.'); return false;
    }
    // Les deux copies (box et secours) portent le même message : la seconde est sans effet.
    if (db.prepare('SELECT 1 FROM messages WHERE ext_message_id = ?').get(env.id)) return false;

    // Réponse : au numéro (central) d'un message, ou à l'identifiant d'un message déposé. Le
    // parent doit être DANS la boîte du propriétaire, comme au central (parentAutorise) :
    // sinon un correspondant glisserait son message dans un fil qui ne le concerne pas.
    const chercherParent = () => (Number.isSafeInteger(env.parent) && env.parent > 0
      ? db.prepare('SELECT m.id, m.thread_id FROM messages m JOIN mail_items mi ON mi.message_id = m.id AND mi.user_id = ? WHERE m.id = ?').get(p, env.parent)
      : chaine(env.enReponseA, 200)
        ? db.prepare('SELECT m.id, m.thread_id FROM messages m JOIN mail_items mi ON mi.message_id = m.id AND mi.user_id = ? WHERE m.ext_message_id = ?').get(p, env.enReponseA)
        : null);
    let pm = chercherParent();
    // Le message d'origine vient peut-être d'être écrit au central (une réponse rapide) : la
    // box relève avant de conclure qu'il n'existe pas.
    if (!pm && Number.isSafeInteger(env.parent)) { await relever().catch(() => {}); pm = chercherParent(); }

    db.exec('BEGIN');
    try {
      let exp = db.prepare('SELECT id FROM users WHERE email = ?').get(adresse);
      if (!exp) {
        // Correspondant inconnu de la box : ses clés telles que l'enveloppe les annonce. Elles
        // ne valent pas preuve — l'appareil les compare à celles qu'il a retenues, comme pour
        // un correspondant fédéré.
        const domaine = adresse.split('@')[1];
        const id = prochainId('users');
        const nom = chaine(de.nom, 80) ? de.nom.replace(/[\u0000-\u001f]/g, '').trim() : '';
        db.prepare(`INSERT INTO users (id, email, display_name, password_hash, public_key, listed, distant_domaine, password_set, sign_public_key)
                    VALUES (?, ?, ?, '!', ?, 0, ?, 0, ?)`).run(id, adresse, nom || adresse,
          chaine(de.cle, 2000) ? de.cle : null, domaine !== moi.split('@')[1] ? domaine : null,
          chaine(de.cleSignature, 200) ? de.cleSignature : null);
        exp = { id };
      }
      let fil = randomUUID(); let parent = null;
      if (pm) { fil = pm.thread_id; parent = pm.id; }
      const mid = prochainId('messages');
      db.prepare(`INSERT INTO messages (id, thread_id, sender_id, subject, body, in_reply_to, is_sent, is_encrypted, ciphertext, iv, ext_message_id, fed_entete)
                  VALUES (?, ?, ?, '', '', ?, 1, 1, ?, ?, ?, ?)`).run(mid, fil, exp.id, parent, ch.ciphertext, ch.iv, env.id, JSON.stringify({ a, cc }));
      db.prepare('INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, ?)').run(mid, p, a.includes(moi) ? 'to' : 'cc');
      db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)').run(mid, p, cleMessage);
      const iid = prochainId('mail_items');
      db.prepare("INSERT INTO mail_items (id, user_id, message_id, folder, is_read) VALUES (?, ?, ?, 'inbox', 0)").run(iid, p, mid);
      // La box est seule à détenir ce message : il se lit et se modifie chez elle.
      db.prepare('INSERT OR IGNORE INTO box_autorite (item_id) VALUES (?)').run(iid);
      db.exec('COMMIT');
      // Les règles de tri du propriétaire, comme le central les applique à ce qu'il reçoit
      // (sur l'expéditeur seulement : l'objet d'un message chiffré n'existe pas ici non plus).
      applyRules(p, exp.id, iid);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return true;
  }

  let integration = null; let relancerIntegration = false;
  /**
   * Relève les boîtes de dépôt (chez soi, puis au central), écrit les messages, et SEULEMENT
   * ENSUITE efface les objets : effacer avant d'avoir écrit perdrait un message.
   */
  function integrerDepots() {
    if (!depot) return Promise.resolve(0);
    if (integration) { relancerIntegration = true; return integration; }
    integration = (async () => {
      let nouveaux = 0;
      do {
        relancerIntegration = false;
        for (let c of db.prepare('SELECT * FROM box_correspondants').all()) {
          const L = JSON.parse(c.locale);
          for (let tour = 0; tour < 100; tour++) {
            const lot = depot.lire({ boite: L.boite, secret: L.secrets.lecture, limite: 100 });
            for (const o of lot.objets) {
              if (await integrer(c.adresse, L.boite, o)) nouveaux++;
              depot.supprimer({ boite: L.boite, secret: L.secrets.suppression, objet: o.objet });
            }
            if (!lot.encore) break;
          }
          // Le secours, au central. Sans le jeton de la box : la lecture d'une boîte ne doit
          // pas, en plus, porter le nom du compte.
          if (c.rotation && !renouvellements.has(c.adresse)) { await resoudreRotation(c).catch(() => {}); c = db.prepare('SELECT * FROM box_correspondants WHERE adresse = ?').get(c.adresse); }
          const C = JSON.parse(c.centrale);
          for (let tour = 0; tour < 100; tour++) {
            const r = await fetch(`${CENTRAL}/api/depot/v1/boites/${C.boite}/objets?limite=100`, { headers: { Authorization: `Lecture ${C.secrets.lecture}` } });
            if (!r.ok) break;
            const lot = await r.json();
            for (const o of lot.objets || []) {
              if (await integrer(c.adresse, C.boite, o)) nouveaux++;
              await fetch(`${CENTRAL}/api/depot/v1/boites/${C.boite}/objets/${o.objet}`, { method: 'DELETE', headers: { Authorization: `Suppression ${C.secrets.suppression}` } });
            }
            if (!lot.encore) break;
          }
        }
      } while (relancerIntegration);
      if (nouveaux) {
        journal(`${nouveaux} message(s) reçu(s) par dépôt.`);
        try { tunnelActuel?.send(JSON.stringify({ type: 'signal' })); } catch { /* */ }
      }
      return nouveaux;
    })().finally(() => { integration = null; });
    return integration;
  }

  // ── Identité du propriétaire, retenue une fois pour toutes ─────────────────
  // La box apprend la clé d'identité Ed25519 de son propriétaire à la première relève, et
  // ne l'oublie plus : si le central en présentait ensuite une autre, elle la refuserait.
  // Le code de vérification (affiché ici et sur l'appareil) couvre cette clé : un central
  // qui l'aurait remplacée dès le départ se trahit par deux codes différents.
  let codeAnnonce = false;
  let codeVerif = null; // affiché sur la page locale
  let connecteeAuCentral = false;
  const VERSION = (() => { try { return readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim(); } catch { return 'développement'; } })();
  function retenirIdentite() {
    const id = Number(lireEtat('proprietaire'));
    const vue = id && db.prepare('SELECT sign_public_key FROM users WHERE id = ?').get(id)?.sign_public_key;
    const retenue = lireEtat('identite');
    if (!retenue && vue) ecrireEtat('identite', vue);
    else if (retenue && vue && vue !== retenue && !codeAnnonce) {
      journal('⚠️ le central présente une clé d\'identité différente de celle retenue : refusée.');
    }
    if (!codeAnnonce && lireEtat('identite')) {
      codeAnnonce = true;
      noise.codeVerification(cleStatique.publique, lireEtat('identite')).then((c) => {
        codeVerif = c;
        journal(`code de vérification : ${c}`);
        journal('comparez-le à celui affiché dans Crymios (Paramètres → Confidentialité → Box maison).');
      });
    }
  }
  retenirIdentite();

  // ── Le serveur de courrier LOCAL (127.0.0.1) : le code du central, sur la base de la box
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/mail', routesCourrier);
  const serveurInterne = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const portInterne = serveurInterne.address().port;

  function jetonInterne() {
    const id = Number(lireEtat('proprietaire'));
    const u = id && db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return u ? signToken(u) : null;
  }

  // Curseurs de synchronisation : ceux de la box vivent dans un autre espace que ceux du
  // central. Un curseur du central repart donc d'un instantané complet.
  const BASE_CURSEUR = 1_000_000_000_000;

  async function servirHttp({ methode, chemin }, corps) {
    const jeton = jetonInterne();
    if (!jeton) return { statut: 503, entetes: { 'content-type': 'application/json' }, octets: Buffer.from(JSON.stringify({ error: 'La box n\'a pas encore reçu la boîte.' })) };
    let c = String(chemin || '/');
    if (!c.startsWith('/')) c = `/${c}`;
    const estSync = c === '/sync' || c.startsWith('/sync?');
    if (estSync) {
      const u = new URL(c, 'http://x');
      const depuis = Number(u.searchParams.get('since')) || 0;
      u.searchParams.set('since', String(depuis >= BASE_CURSEUR ? depuis - BASE_CURSEUR : 0));
      c = u.pathname + u.search;
    }
    const r = await fetch(`http://127.0.0.1:${portInterne}/api/mail${c}`, {
      method: methode,
      headers: { Authorization: `Bearer ${jeton}`, 'Content-Type': 'application/json' },
      body: methode === 'GET' || corps == null ? undefined : JSON.stringify(corps),
    });
    let octets = Buffer.from(await r.arrayBuffer());
    if (estSync && r.ok) {
      const j = JSON.parse(octets.toString('utf8'));
      j.curseur = BASE_CURSEUR + Number(j.curseur || 0);
      octets = Buffer.from(JSON.stringify(j));
    }
    const entetes = {};
    for (const k of ['content-type', 'content-disposition', 'x-content-type-options']) {
      const v = r.headers.get(k);
      if (v) entetes[k] = v;
    }
    return { statut: r.status, entetes, octets };
  }

  // ── Opérations du canal chiffré ────────────────────────────────────────────
  const LISTES = new Set(['/', '/counts', '/sync']);

  /**
   * Une requête de courrier arrivée par le canal chiffré. Les listes sont servies ici. Un
   * message que le central détient encore se lit et se modifie CHEZ LUI (sinon les deux
   * copies divergeraient) : la box répond 409 « central » et l'appareil s'adresse au central.
   */
  async function httpParCanal(m) {
    const chemin = String(m.chemin || '/');
    const p = new URL(chemin, 'http://x').pathname;
    const surMessage = /^\/(\d+)(?:\/|$)/.exec(p);
    if (LISTES.has(p) && m.methode === 'GET') {
      await releverAJour().catch(() => { /* central injoignable : on sert ce qu'on a */ });
    } else if (surMessage) {
      if (!db.prepare('SELECT 1 FROM box_autorite WHERE item_id = ?').get(Number(surMessage[1]))) {
        return { statut: 409, corps: { code: 'central', error: 'Ce message est encore gardé par le serveur.' } };
      }
    } else {
      return { statut: 404, corps: { error: 'Route inconnue de la box.' } };
    }
    const r = await servirHttp(m, m.corps);
    return { statut: r.statut, entetes: r.entetes, corps64: r.octets.toString('base64') };
  }

  function adressesLocales() {
    if (!serveurLocal?.address()) return [];
    const out = [];
    for (const liste of Object.values(networkInterfaces())) {
      for (const a of liste || []) {
        if (a.internal || a.family !== 'IPv4') continue;
        out.push(`ws://${a.address}:${serveurLocal.address().port}/canal`);
      }
    }
    return out;
  }

  const proprietaire = () => {
    const id = Number(lireEtat('proprietaire'));
    return id ? db.prepare('SELECT id, public_key FROM users WHERE id = ?').get(id) : null;
  };

  async function operation(m) {
    switch (m.op) {
      case 'http': return httpParCanal(m);
      case 'reseau': return { adresses: adressesLocales() };
      case 'depot:preparer': return preparerDepot(m.pour);
      case 'depot:renouveler': return renouvelerDepot(m.pour);
      case 'depot:liste': {
        if (!depot) throw new Error('Dépôt opaque désactivé.');
        return { correspondants: listeDepots() };
      }
      // Étape 4 : à qui le relais de la box est ouvert, et les invitations du propriétaire.
      case 'relais:etat': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        return { ouvertA: invites.ouvertA(), invitations: invites.listerInvitations(), quotas: invites.quotas() };
      }
      // Quotas des invités : un plafond par invitation, ou un espace commun à tous.
      case 'quotas:regler': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        const r = invites.reglerQuotas({ mode: m.mode, collectif: m.collectif, debitParMinute: m.debitParMinute });
        journal(`quotas des invités : ${r.mode === 'collectif' ? `espace commun de ${Math.round(r.collectif / 1048576)} Mo` : 'un plafond par invitation'}`);
        return r;
      }
      case 'invitation:modifier': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        const r = invites.modifierInvitation(m.reference, { quota: m.quota, boitesMax: m.boitesMax, nom: m.nom });
        journal(`invitation modifiée (${m.reference})`);
        return { invitation: r };
      }
      // Administration : santé de l'appareil, contrôles d'intégrité, réglages techniques.
      case 'systeme:sante':
        return { ...(await systeme.sante({ demarreeLe: stats.demarreeLe, espace: etatPlace() })),
          historiqueTemperature: historiqueTemp, version: VERSION, stats, evenements: [...evenements].reverse() };
      case 'systeme:integrite': {
        const vol = lireEtat('sauvegarde_volume');
        const r = await systeme.verifierIntegrite({
          db, dossier: DONNEES, racineFichiers: join(DONNEES, 'fichiers'), complet: !!m.complet,
          morceau: MORCEAU_FICHIER, surcout: SURCOUT_FICHIER,
          ecartHorloge: ecartAvecCentral,
          sauvegarde: {
            volume: vol, derniere: lireEtat('sauvegarde_derniere'), erreur: lireEtat('sauvegarde_erreur'),
            periodeHeures: reglage('sauvegardeHeures'),
            lireEntete: vol && stockage.volumeConnu(vol) ? () => {
              const [plusRecente] = stockage.listerSauvegardes(vol);
              return plusRecente ? stockage.enteteSauvegarde(vol, plusRecente.nom) : null;
            } : null,
          },
        });
        ecrireEtat('integrite_derniere', JSON.stringify(r));
        journal(`contrôle d'intégrité${r.complet ? ' complet' : ''} : ${{ ok: 'tout est sain', attention: 'à surveiller', erreur: 'ANOMALIE' }[r.resultat]}`);
        return r;
      }
      case 'systeme:derniere-integrite': {
        try { return { resultat: JSON.parse(lireEtat('integrite_derniere') || 'null') }; } catch { return { resultat: null }; }
      }
      case 'systeme:reglages':
        return lireReglages();
      case 'systeme:regler':
        return changerReglages(m);
      case 'systeme:redemarrer':
        journal('redémarrage demandé depuis le panneau.');
        setTimeout(() => process.exit(REDEMARRER), 300);
        return { redemarrage: true };
      case 'relais:ouvrir': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        const r = invites.reglerOuverture(m.ouvertA);
        journal(`relais ouvert à : ${r.ouvertA === 'invites' ? 'mes invités' : 'moi seul'}`);
        return r;
      }
      case 'invitation:creer': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        const r = invites.creerInvitation({ nom: m.nom, quota: m.quota, boitesMax: m.boitesMax, joursValidite: m.joursValidite });
        journal(`invitation créée (${r.reference})`);
        return r;
      }
      case 'invitation:retirer': {
        if (!invites) throw new Error('Dépôt opaque désactivé.');
        const r = invites.revoquerInvitation(m.reference);
        journal(`invitation retirée (${m.reference}), ${r.boitesFermees} boîte(s) fermée(s)`);
        return r;
      }
      // Léger, demandé régulièrement par l'application pour son indicateur de stockage.
      case 'stockage:espace':
        return etatPlace();
      // La place réservée au courrier : `octets` (null = sans limite, sinon 100 Mo au moins)
      // et la purge automatique des plus vieux messages.
      case 'stockage:limite': {
        const octets = m.octets == null ? 0 : Number(m.octets);
        // 100 Mo au moins (COMET_BOX_LIMITE_MIN ne sert qu'aux tests, pour une base minuscule).
        const minimum = Number(process.env.COMET_BOX_LIMITE_MIN || 100 * 1024 * 1024);
        if (!Number.isSafeInteger(octets) || (octets !== 0 && octets < minimum)) throw new Error('Limite invalide : 100 Mo au moins, ou aucune.');
        ecrireEtat('limite_octets', octets);
        ecrireEtat('purge_auto', m.purgeAuto ? 1 : 0);
        journal(`limite de place : ${octets ? `${Math.round(octets / 1048576)} Mo` : 'aucune'}, purge automatique ${m.purgeAuto ? 'activée' : 'désactivée'}`);
        relever().catch((e) => journal('relève impossible :', e.message)); // place retrouvée ? on reprend
        return etatPlace();
      }
      case 'stockage:etat': {
        const vol = lireEtat('sauvegarde_volume');
        return {
          donnees: { dossier: DONNEES, externe, espace: etatPlace() },
          volumes: stockage.volumesExternes(),
          sauvegarde: {
            volume: vol,
            derniere: lireEtat('sauvegarde_derniere'),
            erreur: lireEtat('sauvegarde_erreur'),
            fichiers: vol && stockage.volumeConnu(vol) ? stockage.listerSauvegardes(vol) : [],
          },
        };
      }
      case 'stockage:sauvegarder': {
        const r = await faireSauvegarde(m.volume);
        ecrireEtat('sauvegarde_volume', m.volume);
        return r;
      }
      case 'stockage:arreter-sauvegardes':
        db.prepare("DELETE FROM box_etat WHERE k IN ('sauvegarde_volume','sauvegarde_erreur')").run();
        return { ok: true };
      case 'stockage:deplacer': {
        const r = stockage.deplacerDonnees({ db, base: BASE, volume: m.volume });
        journal(`données copiées sur ${r.dossier} ; redémarrage.`);
        setTimeout(() => process.exit(REDEMARRER), 300);
        return { ...r, redemarrage: true };
      }
      case 'stockage:rapatrier': {
        const r = stockage.rapatrierDonnees({ db, base: BASE });
        setTimeout(() => process.exit(REDEMARRER), 300);
        return { ...r, redemarrage: true };
      }
      case 'stockage:entete': return stockage.enteteSauvegarde(m.volume, m.nom);
      case 'stockage:restaurer': {
        await stockage.restaurer({ base: BASE, dossierDonnees: DONNEES, volume: m.volume, nom: m.nom, cleB64: m.cle });
        journal(`restauration de ${m.nom} ; redémarrage.`);
        setTimeout(() => process.exit(REDEMARRER), 300);
        return { ok: true, redemarrage: true };
      }
      default: return { erreur: 'Opération inconnue.' };
    }
  }

  /** Écart (ms) entre l'horloge de la box et celle du central, d'après l'en-tête Date. */
  async function ecartAvecCentral() {
    try {
      const avant = Date.now();
      const r = await fetch(`${CENTRAL}/api/version`, { signal: AbortSignal.timeout(5000) });
      const apres = Date.now();
      const date = Date.parse(r.headers.get('date') || '');
      if (!Number.isFinite(date)) return null;
      // L'en-tête est à la seconde près : on compare au milieu de l'aller-retour.
      return (avant + apres) / 2 - (date + 500);
    } catch { return null; }
  }

  async function faireSauvegarde(volume) {
    const p = proprietaire();
    try {
      const r = await stockage.sauvegarder({ db, volume, userId: p?.id, clePublique: p?.public_key, garder: reglage('sauvegardesGardees') });
      ecrireEtat('sauvegarde_derniere', new Date().toISOString());
      db.prepare("DELETE FROM box_etat WHERE k = 'sauvegarde_erreur'").run();
      stats.sauvegardes += 1;
      journal(`sauvegarde écrite : ${r.nom}`);
      return r;
    } catch (e) {
      ecrireEtat('sauvegarde_erreur', e.message);
      throw e;
    }
  }

  // ── Sessions du canal (Noise XX, la box répond) ────────────────────────────
  /**
   * Une session du canal, quel que soit son transport (relais par le central ou réseau
   * local) : `envoyer` pousse une trame binaire vers l'appareil.
   */
  function nouvelleSession(envoyer, fermer) {
    const poignee = new noise.PoigneeXX({ initiateur: false, statique: cleStatique, prologue: noise.PROLOGUE });
    let canal = null;
    let hApresMessage2 = null;
    let file = Promise.resolve();
    const td = new TextDecoder();

    async function traiter(trame) {
      if (!canal) {
        if (poignee.etape === 0) {
          await poignee.lire(trame);
          envoyer(await poignee.ecrire(new TextEncoder().encode(JSON.stringify({ v: 1, role: 'box' }))));
          hApresMessage2 = poignee.h;
          return;
        }
        // Message 3 : l'appareil prouve qu'il agit pour le propriétaire.
        const preuve = JSON.parse(td.decode(await poignee.lire(trame)));
        const identite = lireEtat('identite');
        if (!identite || preuve.identite !== identite) throw new Error('identité inconnue');
        const cle = await globalThis.crypto.subtle.importKey('spki', Buffer.from(identite, 'base64'), { name: 'Ed25519' }, false, ['verify']);
        const ok = await globalThis.crypto.subtle.verify({ name: 'Ed25519' }, cle, Buffer.from(String(preuve.sig), 'base64'),
          new TextEncoder().encode(noise.texteAppareil(hApresMessage2)));
        if (!ok) throw new Error('signature de l\'appareil invalide');
        canal = new noise.CanalNoise(await poignee.scinder());
        return;
      }
      const brut = await canal.ouvrir(trame);
      if (!brut) return; // fragment : la suite arrive
      const m = JSON.parse(td.decode(brut));
      let rep;
      try { rep = { id: m.id, ok: true, ...(await operation(m)) }; }
      catch (e) { rep = { id: m.id, ok: false, erreur: e.message }; }
      for (const t of await canal.sceller(new TextEncoder().encode(JSON.stringify(rep)))) envoyer(t);
    }

    return {
      // Les trames se traitent dans l'ordre d'arrivée : les compteurs Noise l'exigent.
      recevoir(trame) {
        file = file.then(() => traiter(trame)).catch((e) => { journal(`canal refusé : ${e.message}`); fermer(); });
      },
    };
  }

  // ── La page de la box, sur le réseau local ─────────────────────────────────
  // Pour lire le code de vérification sans terminal ni écran sur la box : depuis n'importe
  // quel appareil de la maison, http://<nom-de-la-box>.local:4799/. Rien de confidentiel :
  // le code se calcule à partir de clés publiques, et la page ne montre ni adresse ni
  // courrier. Elle ne charge rien d'extérieur.
  function etatLocal() {
    return {
      version: VERSION,
      connecteeAuCentral,
      central: CENTRAL,
      codeVerification: codeVerif,
      donnees: externe ? 'support externe' : 'sur la box',
      sauvegarde: lireEtat('sauvegarde_derniere'),
      messagesGardes: db.prepare('SELECT COUNT(*) AS n FROM mail_items').get().n,
      occupation: occupation(),
      limite: limiteOctets() || null,
      portLocal: serveurLocal?.address()?.port || null,
      temperature: historiqueTemp.at(-1)?.c ?? null,
      stats,
      evenements: [...evenements].reverse(),
    };
  }
  const echapper = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  function pageLocale(req, res) {
    const chemin = (req.url || '/').split('?')[0];
    const entetes = {
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    };
    if (req.method !== 'GET') { res.writeHead(405, entetes); res.end(); return; }
    if (!pageLocaleActive()) { res.writeHead(404, entetes); res.end(); return; }
    if (chemin === '/etat.json') {
      res.writeHead(200, { ...entetes, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(etatLocal()));
      return;
    }
    if (chemin !== '/') { res.writeHead(404, entetes); res.end(); return; }
    const e = etatLocal();
    const s = e.stats;
    const taille = (o) => (o >= 1073741824 ? `${(o / 1073741824).toFixed(1)} Go` : o >= 1048576 ? `${(o / 1048576).toFixed(1)} Mo` : `${Math.round((o || 0) / 1024)} Ko`);
    const ligne = (t, v) => `<tr><th>${echapper(t)}</th><td>${v}</td></tr>`;
    res.writeHead(200, { ...entetes, 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15"><title>Box maison Crymios</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 18px;color:#1e293b;background:#f8fafc}
h1{font-size:22px;margin:0 0 4px}p{color:#475569;line-height:1.5}.code{font:700 26px/1.4 ui-monospace,monospace;letter-spacing:2px;background:#eef2ff;
border:1px solid #c7d2fe;border-radius:10px;padding:14px 16px;margin:12px 0;word-spacing:6px}table{border-collapse:collapse;width:100%;margin-top:18px}
th,td{text-align:left;padding:7px 4px;border-bottom:1px solid #e2e8f0;font-size:14px}th{color:#64748b;font-weight:500;width:44%}
.ok{color:#15803d}.ko{color:#b45309}h2{font-size:16px;margin:26px 0 4px}ul{padding-left:20px;color:#334155;line-height:1.6;font-size:14px}
.ev{padding-left:0;list-style:none;font-size:13px;color:#334155}.ev li{padding:4px 0;border-bottom:1px solid #e2e8f0}.ev time{color:#64748b;margin-right:6px;font-variant-numeric:tabular-nums}</style></head><body>
<h1>Box maison Crymios</h1>
<p>Code de vérification de cette box : comparez-le à celui affiché dans Crymios (Paramètres → Confidentialité → Box maison), puis confirmez dans Crymios.</p>
<div class="code">${e.codeVerification ? echapper(e.codeVerification) : '<span class="ko" style="font-size:16px;letter-spacing:0">pas encore : la box attend l’identité de votre compte — ouvrez Crymios une fois (site ou application à jour), puis rechargez</span>'}</div>
<table>
${ligne('Serveur Crymios', `${echapper(e.central)} — ${e.connecteeAuCentral ? '<span class="ok">connectée</span>' : '<span class="ko">déconnectée</span>'}`)}
${ligne('Données', echapper(e.donnees))}
${e.temperature != null ? ligne('Température', `${echapper(e.temperature)} °C${e.temperature >= 80 ? ' <span class="ko">— trop chaud</span>' : e.temperature >= 70 ? ' <span class="ko">— chaud</span>' : ''}`) : ''}
${ligne('Dernière sauvegarde', e.sauvegarde ? echapper(new Date(e.sauvegarde).toLocaleString('fr-FR')) : 'aucune')}
${ligne('Version', echapper(String(e.version).slice(0, 12)))}
</table>
<h2>Ce que fait cette box</h2>
<ul>
<li>Elle ne se connecte qu’à <b>${echapper(e.central)}</b>, par une connexion sortante : rien n’est ouvert sur votre box Internet.</li>
<li>${e.portLocal ? `Elle écoute sur le réseau de la maison (port ${e.portLocal}) : cette page, et le canal chiffré de vos appareils.` : 'Elle n’écoute pas sur le réseau de la maison.'}</li>
<li>Elle garde <b>${e.messagesGardes}</b> message(s), soit ${echapper(taille(e.occupation))}${e.limite ? ` sur ${echapper(taille(e.limite))} autorisés` : ', sans limite fixée'}.</li>
</ul>
<h2>Depuis le démarrage (${echapper(new Date(s.demarreeLe).toLocaleString('fr-FR'))})</h2>
<table>
${ligne('Connexions au serveur', `${s.connexionsAuCentral} (coupures : ${s.deconnexions})`)}
${ligne('Relèves du courrier', `${s.relevees} — ${s.elementsRecus} message(s) reçu(s), ${s.elementsRetires} retiré(s)`)}
${ligne('Lectures relayées par le serveur', `${s.lecturesRelayees}${s.demandesEnEchec ? ` (${s.demandesEnEchec} en échec)` : ''}`)}
${ligne('Canaux chiffrés ouverts par vos appareils', String(s.canauxOuverts))}
${ligne('Dépôts reçus', String(s.depotsRecus))}
${ligne('Fichiers partagés téléchargés', `${s.fichiersServis} (${(s.octetsFichiers / 1048576).toFixed(1)} Mo envoyés)`)}
${ligne('Sauvegardes écrites', String(s.sauvegardes))}
</table>
<h2>Derniers événements</h2>
${e.evenements.length ? `<ol class="ev">${e.evenements.map((v) => `<li><time>${echapper(new Date(v.quand).toLocaleTimeString('fr-FR'))}</time> ${echapper(v.texte)}</li>`).join('')}</ol>` : '<p>Aucun pour l’instant.</p>'}
<p style="font-size:13px;margin-top:18px">Cette page ne montre aucun courrier : la box ne peut pas le lire, il lui arrive chiffré pour vous.</p>
</body></html>`);
  }

  // ── Écoute sur le réseau local ─────────────────────────────────────────────
  // Un appareil à la maison parle à la box directement, sans aller-retour par Internet.
  // Rien ne passe en clair : c'est le même canal Noise, et quiconque sur le réseau local
  // sans l'identité du propriétaire échoue à la poignée de main.
  let serveurLocal = null;
  if (ECOUTE_LOCALE) {
    const tentatives = new Map(); // ip → [horodatages] : freine qui essaierait en boucle
    // Même port pour la page de la box et le canal chiffré : une seule adresse à retenir.
    serveurLocal = createServer(pageLocale);
    const canalLocal = new WebSocketServer({ server: serveurLocal, path: '/canal', maxPayload: noise.MESSAGE_MAX + 16 });
    serveurLocal.on('error', (e) => journal(`réseau local indisponible (${e.code || e.message}) : seul le relais par le central servira.`));
    serveurLocal.on('listening', () => journal(`à l'écoute sur le réseau local, port ${serveurLocal.address().port} (page : http://${hostname()}.local:${serveurLocal.address().port}/)`));
    serveurLocal.listen(PORT_LOCAL, '0.0.0.0');
    canalLocal.on('connection', (ws, req) => {
      const ip = req.socket.remoteAddress || '';
      const maintenant = Date.now();
      const recentes = (tentatives.get(ip) || []).filter((t) => maintenant - t < 60_000);
      recentes.push(maintenant);
      tentatives.set(ip, recentes);
      if (recentes.length > 30) { ws.close(4429, 'trop-de-tentatives'); return; }
      ws.on('error', () => { /* */ });
      const s = nouvelleSession((t) => { try { ws.send(t); } catch { /* */ } }, () => { try { ws.close(4403, 'refuse'); } catch { /* */ } });
      ws.on('message', (data, binaire) => { if (binaire) s.recevoir(new Uint8Array(data)); else ws.close(4400, 'trame'); });
    });
  }

  // ── Le tunnel vers le central : connexion sortante, reprise automatique ────
  let attente = 1_000;
  function connecter() {
    const ws = new WebSocket(`${CENTRAL.replace(/^http/, 'ws')}/api/box/tunnel`, { maxPayload: 16 * 1024 * 1024 });
    const sessions = new Map();
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', jeton: JETON, cleCanal: cleCanalB64 })));
    ws.on('message', async (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'pret') {
        attente = 1_000;
        connecteeAuCentral = true;
        stats.connexionsAuCentral += 1;
        tunnelActuel = ws;
        ecrireEtat('proprietaire', m.userId);
        if (m.relais) ecrireEtat('relais', m.relais);
        journal('connectée au central');
        relever().catch((e) => journal('relève impossible :', e.message));
      } else if (m.type === 'nouveau') {
        relever().catch((e) => journal('relève impossible :', e.message));
      } else if (m.type === 'canal:ouvrir') {
        stats.canauxOuverts += 1;
        const fermer = () => { sessions.delete(m.canal); try { ws.send(JSON.stringify({ type: 'canal:fermer', canal: m.canal })); } catch { /* */ } };
        sessions.set(m.canal, nouvelleSession((t) => {
          try { ws.send(JSON.stringify({ type: 'canal:d', canal: m.canal, d: Buffer.from(t).toString('base64') })); } catch { /* */ }
        }, fermer));
      } else if (m.type === 'canal:d') {
        sessions.get(m.canal)?.recevoir(new Uint8Array(Buffer.from(String(m.d || ''), 'base64')));
      } else if (m.type === 'canal:fermer') {
        sessions.delete(m.canal);
      } else if (m.type === 'depot') {
        // Étape 3 : un dépôt arrivé par le relais du central. La box vérifie le droit (elle seule
        // en a l'empreinte), garde l'objet, puis l'intègre. Étape 4 : les boîtes des invités
        // (création, lecture, effacement, gestion) passent par le même chemin (box/invites.js).
        stats.depotsRecus += 1;
        const rep = invites ? invites.traiter(m) : { statut: 404, corps: { error: 'Introuvable.' } };
        if (rep.statut === 200 && (!m.op || m.op === 'deposer')) integrerDepots().catch((e) => journal('intégration impossible :', e.message));
        try { ws.send(JSON.stringify({ type: 'reponse', id: m.id, ...rep })); } catch { /* */ }
      } else if (m.type === 'fichier') {
        // Un fichier partagé : les morceaux envoyés par le propriétaire, ou lus par qui a le lien.
        const rep = fichiers.traiter(m);
        try { ws.send(JSON.stringify({ type: 'reponse', id: m.id, ...rep })); } catch { /* */ }
      } else if (m.type === 'requete') {
        // Étape 1 : lecture relayée EN CLAIR par le central (appareils sans canal chiffré).
        stats.lecturesRelayees += 1;
        let rep;
        try {
          await releverAJour(Number(m.fraicheur) || 0);
          const r = await servirHttp(m, m.corps);
          rep = { type: 'reponse', id: m.id, statut: r.statut, entetes: r.entetes, corps: r.octets.toString('base64') };
        } catch (e) {
          stats.demandesEnEchec += 1;
          journal('demande en échec :', e.message);
          rep = { type: 'reponse', id: m.id, statut: 502, entetes: { 'content-type': 'application/json' },
            corps: Buffer.from(JSON.stringify({ error: 'La box n\'a pas pu répondre.' })).toString('base64') };
        }
        try { ws.send(JSON.stringify(rep)); } catch { /* tunnel fermé entre-temps */ }
      }
    });
    ws.on('error', () => { /* la fermeture suit */ });
    ws.on('close', (code) => {
      sessions.clear();
      if (connecteeAuCentral) stats.deconnexions += 1;
      connecteeAuCentral = false;
      if (tunnelActuel === ws) tunnelActuel = null;
      if (code === 4001) {
        // Jeton refusé : réessayer en boucle ne le rendra pas valide.
        journal('jeton refusé par le central (box retirée ou remplacée ?). Arrêt.');
        process.exit(3);
      }
      journal(`déconnectée (${code}), nouvel essai dans ${Math.round(attente / 1000)} s`);
      setTimeout(connecter, attente);
      attente = Math.min(attente * 2, 60_000);
    });
  }

  connecter();
  // Filet de sécurité : relève périodique, purge des messages éphémères échus que le central
  // ne peut plus effacer lui-même, et sauvegarde quotidienne si un support est choisi.
  const tour = () => {
    relever().catch((e) => journal('relève impossible :', e.message));
    integrerDepots().catch((e) => journal('dépôts : relève impossible :', e.message));
    try { purgeExpired(); } catch { /* */ }
    try { depot?.purgerDepot(); } catch { /* */ }
    try { fichiers.purger(); } catch { /* */ }
    const vol = lireEtat('sauvegarde_volume');
    const derniere = Date.parse(lireEtat('sauvegarde_derniere') || 0) || 0;
    if (vol && Date.now() - derniere > reglage('sauvegardeHeures') * 3600_000) faireSauvegarde(vol).catch((e) => journal('sauvegarde impossible :', e.message));
    // La période se relit à chaque tour : un réglage changé vaut dès le tour suivant.
    // COMET_BOX_RELEVE_MS (tests) l'emporte quand il est plus court qu'une minute.
    setTimeout(tour, RELEVE_MS < 60_000 ? RELEVE_MS : reglage('releveMinutes') * 60_000).unref();
  };
  setTimeout(tour, RELEVE_MS < 60_000 ? RELEVE_MS : reglage('releveMinutes') * 60_000).unref();

  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { serveurInterne.close(); serveurLocal?.close(); process.exit(0); });
  journal(`démarrée (données : ${DONNEES}${externe ? ', support externe' : ''})`);
}
