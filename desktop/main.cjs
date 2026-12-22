// Application de bureau native Comet (Electron).
// Charge le SERVEUR choisi par l'utilisateur (écran « Choisir mon serveur », mémorisé) ;
// à défaut, l'écran de choix s'ouvre. Repli sur un serveur local en dev.
//   COMET_MODE=remote  → force le distant
//   COMET_MODE=local   → force un serveur local
//   COMET_MODE=auto    → distant si joignable, sinon local (défaut)
const { app, BrowserWindow, shell, ipcMain, dialog, session } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { origineParmi, sousChemin, lienExterneAutorise, memeFichier, expediteurAutorise } = require('./securite.cjs');
const { verifierMiseAJour, empreinteFichier } = require('./maj-signee.cjs');
const { creerGardeInstallation } = require('./maj-installation.cjs');
const { installerCanalLocal } = require('./canal-local.cjs');
const { installerArchiveUsb } = require('./archive-usb.cjs');
const { installerCourrierLocal } = require('./courrier-local.cjs');
const { installerRelaisCourrier } = require('./relais-courrier.cjs');
const { installerAssistant } = require('./installer-relais.cjs');
const { chercherServeurs } = require('./serveurs-locaux.cjs');
const { rangerAnciensRaccourcis } = require('./raccourcis.cjs');

// L'application s'appelle désormais Crymios, mais son dossier de données garde le nom « Comet ».
// Electron le déduit du nom du produit : le jour où celui-ci changera, une mise à jour repartirait
// sinon d'un dossier vide (serveur choisi, verrou, réglages et session locale perdus).
const ANCIEN_NOM = 'Comet';
app.setPath('userData', path.join(app.getPath('appData'), ANCIEN_NOM));
// Même raison pour l'identité Windows de l'app installée : Electron la déduit aussi du nom du
// produit (« electron.app.Comet »). Elle nomme l'entrée de démarrage automatique (clé Run), le
// groupe de la barre des tâches et l'expéditeur des notifications. Sans cette ligne, la mise à
// jour vers « Crymios » laisserait une entrée Run orpheline et dédoublerait le lancement au login.
// Le fichier lancé garde lui aussi son nom (Comet.exe, `win.executableName`) : les raccourcis
// renommés par l'installeur et les épingles de la barre des tâches pointent toujours dessus.
if (app.isPackaged && process.platform === 'win32') app.setAppUserModelId(`electron.app.${ANCIEN_NOM}`);

// Serveur par défaut quand l'utilisateur n'en a choisi aucun. Vide = écran de choix.
const SERVEUR_DEFAUT = '';
const MODE = process.env.COMET_MODE || 'auto';
const PORT = Number(process.env.PORT) || 4800;
const LOCAL = `http://localhost:${PORT}`;
const SERVER_DIR = path.join(__dirname, '..', 'server');

let serverProc = null;
let win = null;

async function ping(base) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    const r = await fetch(`${base}/api/health`, { signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}

function spawnServer() {
  serverProc = spawn('node', ['src/server.js'], {
    cwd: SERVER_DIR, env: { ...process.env, PORT: String(PORT) }, shell: true, stdio: 'inherit',
  });
}
async function ensureLocal() {
  if (await ping(LOCAL)) return;
  spawnServer();
  for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 250)); if (await ping(LOCAL)) return; }
}

// ── Serveur choisi ───────────────────────────────────────────────────────────
// Priorité : COMET_REMOTE_URL (déploiement, tests) > choix mémorisé > défaut.
// Une adresse se normalise en origine https://hôte[:port] ; http:// n'est admis que
// pour localhost et le réseau local (un mot de passe ne doit pas voyager en clair).
function normaliserServeur(saisie) {
  let s = String(saisie || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return u.origin;
}
// Premier lancement : aucun serveur retenu → l'écran de choix s'ouvre, le serveur par défaut
// proposé en tête. Une installation d'avant cet écran gardait le serveur par défaut sans
// l'avoir choisi : on le lui retient, pour qu'une mise à jour ne lui repose pas la question.
// On la reconnaît à son stockage local (elle a déjà ouvert une page) ET à l'absence de la
// marque `choixPropose` : Electron crée aussi ce stockage en affichant l'écran de choix, et
// quelqu'un qui l'a fermé sans choisir doit le retrouver au lancement suivant.
function serveurChoisi() {
  if (process.env.COMET_REMOTE_URL) return process.env.COMET_REMOTE_URL;
  const prefs = readPrefs();
  if (prefs.serverUrl) return prefs.serverUrl;
  if (!SERVEUR_DEFAUT || prefs.choixPropose) return '';
  if (fs.existsSync(path.join(app.getPath('userData'), 'Local Storage'))) {
    prefs.serverUrl = SERVEUR_DEFAUT; writePrefs(prefs);
    return SERVEUR_DEFAUT;
  }
  prefs.choixPropose = true; writePrefs(prefs);
  return '';
}
// Fixé au démarrage (app.whenReady).
let REMOTE = '';
const PAGE_CHOIX = path.join(__dirname, 'choisir-serveur.html');
const URL_CHOIX = pathToFileURL(PAGE_CHOIX).href;
// Vrai quand la fenêtre a chargé le serveur local (COMET_MODE=local, ou repli en dev).
let localCharge = false;

// ── Qui a le droit de parler au processus principal ─────────────────────────────
// Seules les pages du serveur Comet chargé (origine exacte) atteignent le pont de
// bureau. La page « Choisir mon serveur » (fichier local) n'a droit qu'aux canaux
// dont elle a besoin. Toute autre page (fenêtre de connexion d'un tiers, page
// extérieure, cadre intégré) est refusée, même si elle a hérité du preload.
const originesConfiance = () => [REMOTE, localCharge ? LOCAL : ''];
const CANAUX_CHOIX = ['serveur:get', 'serveur:tester', 'serveur:utiliser', 'serveur:chercher', 'window:minimize', 'window:maximize', 'window:close', 'window:isMaximized'];
const expediteurOk = (e, canal) => expediteurAutorise({
  adresse: e?.senderFrame?.url || '', origines: originesConfiance(), pageChoix: URL_CHOIX, canal, canauxChoix: CANAUX_CHOIX,
});
function gardeHandle(canal, traitement) {
  ipcMain.handle(canal, (e, ...args) => {
    if (!expediteurOk(e, canal)) throw new Error('Canal refusé à cette page.');
    return traitement(e, ...args);
  });
}
function gardeOn(canal, traitement) {
  ipcMain.on(canal, (e, ...args) => { if (expediteurOk(e, canal)) traitement(e, ...args); });
}
// Ouvre dans le navigateur ou le logiciel de courrier du système, seulement pour
// https:, http: et mailto: (jamais file:, smb: ni un protocole d'application).
function ouvrirAuDehors(u) {
  if (lienExterneAutorise(u)) shell.openExternal(u).catch(() => {});
}

// Vérifie qu'une adresse répond ET qu'il s'agit bien d'un serveur Comet.
async function testerServeur(origine) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const r = await fetch(`${origine}/api/health`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return { ok: false, raison: `Le serveur a répondu ${r.status}.` };
    const j = await r.json().catch(() => null);
    if (!j || j.app !== 'comet') return { ok: false, raison: "Cette adresse répond, mais ce n'est pas un serveur Crymios." };
    return { ok: true };
  } catch {
    return { ok: false, raison: 'Aucune réponse à cette adresse. Vérifiez-la, et que le serveur est démarré.' };
  }
}

gardeHandle('serveur:get', () => ({ actuel: REMOTE || '', impose: !!process.env.COMET_REMOTE_URL, defaut: SERVEUR_DEFAUT }));
// Serveurs Crymios qui s'annoncent sur le réseau local. Une proposition seulement : la page
// montre l'adresse exacte, et la retenir passe par la même vérification qu'une saisie.
gardeHandle('serveur:chercher', async () => {
  try { return { ok: true, serveurs: await chercherServeurs() }; } catch { return { ok: true, serveurs: [] }; }
});
gardeHandle('serveur:tester', async (_e, saisie) => {
  const origine = normaliserServeur(saisie);
  if (!origine) return { ok: false, raison: 'Adresse invalide. Exemple : comet.mon-domaine.fr (https obligatoire hors réseau local).' };
  return { ...(await testerServeur(origine)), origine };
});
gardeHandle('serveur:utiliser', async (_e, saisie) => {
  const origine = normaliserServeur(saisie);
  if (!origine) return { ok: false, raison: 'Adresse invalide.' };
  const test = await testerServeur(origine);
  if (!test.ok) return test;
  const prefs = readPrefs(); prefs.serverUrl = origine; writePrefs(prefs);
  // Un serveur du réseau local en http:// n'est pas un « contexte sûr » pour Chromium : la
  // page n'y aurait pas WebCrypto, donc aucun chiffrement de bout en bout. L'exception se
  // déclare au lancement (originePeuSure plus bas) : on redémarre l'app pour l'ouvrir.
  if (originePeuSure(origine)) { setTimeout(() => { app.relaunch(); app.exit(0); }, 300); return { ok: true, origine, redemarrage: true }; }
  REMOTE = origine;
  localCharge = false;
  setupAutoUpdate();
  try { win?.loadURL(origine); } catch {}
  return { ok: true, origine };
});
// Depuis les réglages de l'app : rouvre l'écran de choix (le serveur actuel reste
// mémorisé tant qu'un autre n'a pas été validé).
gardeHandle('serveur:changer', () => { try { win?.loadFile(PAGE_CHOIX); } catch {} return true; });

async function pickUrl() {
  if (MODE === 'local') { await ensureLocal(); return LOCAL; }
  if (!REMOTE) return null;                 // aucun serveur connu → écran de choix
  if (MODE === 'remote') return REMOTE;
  // Installateur packagé = client distant léger (pas de serveur local embarqué)
  if (app.isPackaged) return REMOTE;
  if (await ping(REMOTE)) return REMOTE;   // distant à jour disponible
  await ensureLocal();                      // sinon, local (dev)
  return LOCAL;
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 980, minHeight: 600,
    title: 'Crymios', backgroundColor: '#0b1120', autoHideMenuBar: true,
    frame: false, // barre de titre custom (look natif Windows) — voir desktop/preload + client TitleBar
    backgroundMaterial: 'mica', // backdrop Mica natif (Windows 11) ; ignoré ailleurs (repli opaque)
    webPreferences: {
      contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  // Reflète l'état maximisé pour l'icône agrandir/restaurer du bandeau.
  const sendMax = () => { try { win.webContents.send('window:maximized', win.isMaximized()); } catch {} };
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);
  localCharge = url === LOCAL;
  if (url) win.loadURL(url); else win.loadFile(PAGE_CHOIX);
  // La fenêtre principale ne quitte pas le serveur Comet : un lien vers ailleurs
  // (dans un courrier, par exemple) s'ouvre dans le navigateur du système, et une
  // redirection vers une autre origine est arrêtée. La page de choix du serveur
  // reste joignable (retour depuis « Changer de serveur »).
  const garderLaFenetre = (e, u) => {
    if (origineParmi(u, originesConfiance()) || memeFichier(u, URL_CHOIX)) return;
    e.preventDefault();
    ouvrirAuDehors(u);
  };
  win.webContents.on('will-navigate', garderLaFenetre);
  win.webContents.on('will-redirect', garderLaFenetre);
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (origineParmi(u, originesConfiance())) return { action: 'allow' };
    ouvrirAuDehors(u);
    return { action: 'deny' };
  });
  win.on('closed', () => { win = null; });
}

function stopServer() {
  if (serverProc && !serverProc.killed) { try { serverProc.kill(); } catch {} }
  serverProc = null;
}

// ── Mise à jour automatique du SHELL natif (electron-updater) ───────────────────
// Le contenu web se rafraîchit déjà tout seul (chargement du distant) ; MAIS le
// binaire (main.cjs, dont setWindowOpenHandler) ne changeait qu'à une réinstallation
// manuelle. On utilise le provider « generic » pointant vers le SERVEUR Comet, qui
// relaie les assets de release (drafts inclus) avec son propre token → aucun secret
// GitHub embarqué dans l'app, compatible dépôt PRIVÉ + releases en Draft.
// Téléchargement en tâche de fond, installation au prochain quit (discret), avec
// possibilité pour l'utilisateur de redémarrer tout de suite (événement → UI).
//
// AUTHENTICITÉ : le serveur n'est qu'un relais. Un fichier téléchargé n'est installé
// que si sa signature Ed25519 correspond à la clé publique embarquée
// (desktop/maj-signee.cjs). L'installation automatique d'electron-updater est donc
// coupée, et réarmée par nous seulement après vérification.
const CLE_MAJ = (() => { try { return fs.readFileSync(path.join(__dirname, 'cle-mises-a-jour.pem'), 'utf8'); } catch { return ''; } })();
const gardeInstallation = creerGardeInstallation(autoUpdater);
let installationArmee = false;
let installationManuelle = false;

async function controlerMiseAJour(info) {
  const fichier = info && info.downloadedFile;
  if (!fichier) return { ok: false, raison: 'fichier téléchargé introuvable' };
  let sha512 = '';
  try { sha512 = await empreinteFichier(fichier); } catch { return { ok: false, raison: 'fichier téléchargé illisible' }; }
  const verdict = verifierMiseAJour({
    clePubliquePem: CLE_MAJ, signature: info.cometSignature, version: info.version,
    versionActuelle: app.getVersion(), plateforme: process.platform, sha512,
  });
  return verdict.ok ? { ...verdict, sha512 } : verdict;
}

// Installe la mise à jour vérifiée à la fermeture normale de l'app (comme le faisait
// autoInstallOnAppQuit, mais seulement après la vérification).
function armerInstallationALaFermeture() {
  if (installationArmee) return;
  installationArmee = true;
  app.once('quit', (_e, code) => {
    if (code !== 0 || installationManuelle || !app.isPackaged || !gardeInstallation.peutInstaller()) return;
    try { if (typeof autoUpdater.install === 'function') autoUpdater.install(true, false); } catch {}
  });
}

let autoUpdateArme = false;
function setupAutoUpdate() {
  // Pas d'auto-update en dev (app non empaquetée), sauf pour l'essayer : COMET_MAJ_DEV=1.
  if (!app.isPackaged && process.env.COMET_MAJ_DEV !== '1') return;
  // macOS : seul un .dmg est construit (pas de .zip), electron-updater ne peut rien y
  // installer, et Squirrel.Mac installerait sans passer par notre vérification.
  if (process.platform === 'darwin') return;
  if (!CLE_MAJ) { console.warn('[mise à jour] aucune clé de vérification embarquée : mises à jour désactivées'); return; }
  if (!REMOTE) return;         // aucun serveur choisi : rien à interroger pour l'instant
  if (autoUpdateArme) {        // serveur changé : on suit le nouveau, sans réarmer les écouteurs
    gardeInstallation.invalider();
    try { autoUpdater.setFeedURL({ provider: 'generic', url: `${REMOTE}/api/download/updates` }); autoUpdater.checkForUpdates().catch(() => {}); } catch {}
    return;
  }
  autoUpdateArme = true;
  try {
    if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true; // essai en dev (COMET_MAJ_DEV=1)
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false; // réarmé après vérification de la signature
    autoUpdater.disableDifferentialDownload = true; // relais serveur sans requêtes Range → téléchargement complet fiable
    autoUpdater.setFeedURL({ provider: 'generic', url: `${REMOTE}/api/download/updates` });
    autoUpdater.on('update-downloaded', async (info) => {
      const verdict = await gardeInstallation.recevoir(info, controlerMiseAJour);
      if (!verdict.ok) {
        console.warn(`[mise à jour] ${info && info.version} refusée : ${verdict.raison}`);
        // Ne pas supprimer le chemin d'une autre génération si un callback ancien revient.
        if (verdict.raison !== 'vérification obsolète') {
          try { fs.rmSync(info.downloadedFile, { force: true }); } catch {}
        }
        return;
      }
      console.log(`[mise à jour] ${info.version} vérifiée`);
      armerInstallationALaFermeture();
      try { win && win.webContents.send('update:downloaded', { version: info.version }); } catch {}
    });
    autoUpdater.on('error', () => { gardeInstallation.invalider(); });
    const check = () => {
      gardeInstallation.invalider();
      autoUpdater.checkForUpdates().catch(() => { gardeInstallation.invalider(); });
    };
    check();                                        // au démarrage
    setInterval(check, 6 * 60 * 60 * 1000);         // puis toutes les 6 h
  } catch { /* ignore : l'app fonctionne sans auto-update */ }
}

// Applique la mise à jour téléchargée maintenant (bouton « Redémarrer » de l'UI).
gardeHandle('update:install', () => {
  if (!gardeInstallation.peutInstaller()) return false;
  try {
    installationManuelle = true; // quitAndInstall gère son propre installateur : pas de second lancement au quit.
    autoUpdater.quitAndInstall();
    return true;
  } catch {
    installationManuelle = false;
    return false;
  }
});

// Démarrage automatique au login. Préférence persistée (réglable depuis l'UI) ;
// repli : COMET_AUTOSTART=0 désactive par défaut, sinon activé.
const PREF_FILE = () => path.join(app.getPath('userData'), 'comet-desktop.json');
function readPrefs() { try { return JSON.parse(fs.readFileSync(PREF_FILE(), 'utf8')); } catch { return {}; } }
function writePrefs(p) { try { fs.writeFileSync(PREF_FILE(), JSON.stringify(p)); } catch {} }

// Serveur en http:// sur le réseau local (pas la boucle locale, déjà sûre pour Chromium).
// Seule cette origine EXACTE, déjà vérifiée et choisie, est traitée comme sûre : sans quoi la
// page n'aurait pas WebCrypto. Le trafic, lui, reste en clair sur le réseau local ; l'écran de
// choix le dit avant qu'on la retienne. À déclarer avant que l'app soit prête.
function originePeuSure(o) {
  try {
    const u = new URL(o);
    return u.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(u.hostname);
  } catch { return false; }
}
{
  const o = normaliserServeur(process.env.COMET_REMOTE_URL || readPrefs().serverUrl || '');
  if (o && originePeuSure(o)) app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', o);
}

function applyAutoStart(enabled) {
  try {
    const settings = app.isPackaged
      ? { openAtLogin: enabled }
      : { openAtLogin: enabled, path: process.execPath, args: [path.resolve(__dirname, '..')] };
    app.setLoginItemSettings(settings);
  } catch {}
}
function configureAutoStart() {
  const prefs = readPrefs();
  const enabled = typeof prefs.autoStart === 'boolean' ? prefs.autoStart : process.env.COMET_AUTOSTART !== '0';
  applyAutoStart(enabled);
}

// Pont UI ↔ démarrage auto (exposé via preload.cjs)
// Box maison : transport des trames chiffrées vers une box du réseau local.
installerCanalLocal({ gardeHandle, gardeOn });
// Archivage du courrier sur clé USB : trouver la clé, écrire puis relire (desktop/archive-usb.cjs).
installerArchiveUsb({
  gardeHandle, dialog, fenetre: () => win,
  racinesDesignees: () => (Array.isArray(readPrefs().archiveRacines) ? readPrefs().archiveRacines : []),
  memoriser: (racine) => {
    const prefs = readPrefs();
    const liste = Array.isArray(prefs.archiveRacines) ? prefs.archiveRacines : [];
    if (!liste.includes(racine)) { prefs.archiveRacines = [...liste, racine].slice(-8); writePrefs(prefs); }
  },
});

// Remise directe : la copie du courrier gardée sur ce PC (desktop/courrier-local.cjs).
installerCourrierLocal({ gardeHandle, racine: () => app.getPath('userData'), lirePrefs: readPrefs, ecrirePrefs: writePrefs });

// Relais de courrier personnel : la relève du domaine de la personne, sans le serveur.
const { noter } = installerRelaisCourrier({ gardeHandle, lirePrefs: readPrefs, ecrirePrefs: writePrefs });
installerAssistant({ gardeHandle, noter, ouvrir: (u) => shell.openExternal(u) });

gardeHandle('autostart:get', () => { try { return app.getLoginItemSettings().openAtLogin; } catch { return false; } });
gardeHandle('autostart:set', (_e, enabled) => {
  const v = !!enabled;
  const prefs = readPrefs(); prefs.autoStart = v; writePrefs(prefs);
  applyAutoStart(v);
  try { return app.getLoginItemSettings().openAtLogin; } catch { return v; }
});

// Répertoire de téléchargement par défaut : si défini, on n'affiche plus la
// boîte de dialogue à chaque fichier (les téléchargements y sont enregistrés).
const downloadDir = () => readPrefs().downloadDir || '';
gardeHandle('dl:get', () => downloadDir());
gardeHandle('dl:choose', async () => {
  const r = await dialog.showOpenDialog({ title: 'Dossier de téléchargement', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return downloadDir();
  const prefs = readPrefs(); prefs.downloadDir = r.filePaths[0]; writePrefs(prefs);
  return prefs.downloadDir;
});
gardeHandle('dl:clear', () => { const p = readPrefs(); delete p.downloadDir; writePrefs(p); return ''; });

// Contrôles de la fenêtre (barre de titre custom, look natif Windows).
gardeOn('window:minimize', () => { try { win?.minimize(); } catch {} });
gardeOn('window:maximize', () => { try { if (win?.isMaximized()) win.unmaximize(); else win?.maximize(); } catch {} });
gardeOn('window:close', () => { try { win?.close(); } catch {} });
gardeHandle('window:isMaximized', () => { try { return !!win?.isMaximized(); } catch { return false; } });

// ── Torrent (transfert des fichiers > 50 Mo, app de bureau uniquement) ──────────
// Moteur WebTorrent dans le process principal. Le magnet est glissé dans les
// métadonnées CHIFFRÉES de la pièce jointe → le serveur reste aveugle. Le
// destinataire doit avoir le client Comet pour télécharger.
let wt = null;
const seeded = new Map(); // infoHash -> { torrent, timer }
async function getWT() {
  if (!wt) { const mod = await import('webtorrent'); const WebTorrent = mod.default || mod; wt = new WebTorrent(); }
  return wt;
}
function torrentPrefs() {
  const p = readPrefs();
  return { enabled: p.torrentEnabled !== false, retentionDays: p.torrentRetentionDays ?? 7, maxDownloads: p.torrentMaxDownloads ?? 0 };
}
function applyTorrentLimits(t, retentionMs, maxDownloads, size) {
  const rec = seeded.get(t.infoHash) || {};
  if (rec.timer) clearTimeout(rec.timer);
  rec.torrent = t;
  rec.timer = retentionMs > 0 ? setTimeout(() => { try { t.destroy(); } catch {} seeded.delete(t.infoHash); }, retentionMs) : null;
  if (rec.timer && rec.timer.unref) rec.timer.unref();
  if (maxDownloads > 0 && size > 0 && !rec.uploadHooked) {
    rec.uploadHooked = true;
    t.on('upload', () => { if (t.uploaded >= maxDownloads * size) { try { t.destroy(); } catch {} seeded.delete(t.infoHash); } });
  }
  seeded.set(t.infoHash, rec);
}
gardeHandle('torrent:get', () => torrentPrefs());
gardeHandle('torrent:set', (_e, o = {}) => {
  const p = readPrefs();
  if (typeof o.enabled === 'boolean') p.torrentEnabled = o.enabled;
  if (o.retentionDays != null) p.torrentRetentionDays = Number(o.retentionDays);
  if (o.maxDownloads != null) p.torrentMaxDownloads = Number(o.maxDownloads);
  writePrefs(p); return torrentPrefs();
});
gardeHandle('torrent:seed', async (_e, { name, data }) => {
  const client = await getWT();
  const buf = Buffer.from(data);
  return await new Promise((resolve, reject) => {
    try {
      client.seed(buf, { name }, (t) => {
        const def = torrentPrefs();
        applyTorrentLimits(t, def.retentionDays * 86400000, def.maxDownloads, buf.length);
        resolve({ magnet: t.magnetURI, infoHash: t.infoHash, size: buf.length });
      });
    } catch (e) { reject(String(e?.message || e)); }
  });
});
gardeHandle('torrent:config', (_e, { infoHash, retentionMs, maxDownloads, size }) => {
  const rec = seeded.get(infoHash);
  if (!rec || !rec.torrent) return false;
  applyTorrentLimits(rec.torrent, retentionMs, maxDownloads, size || rec.torrent.length);
  return true;
});
gardeHandle('torrent:download', async (_e, magnet) => {
  // Un lien magnet seulement : WebTorrent accepterait aussi un chemin de fichier
  // local ou une adresse http(s) vers un .torrent.
  if (typeof magnet !== 'string' || !/^magnet:\?/i.test(magnet)) throw new Error('Lien magnet attendu.');
  const client = await getWT();
  const dest = downloadDir() || app.getPath('downloads');
  return await new Promise((resolve, reject) => {
    let t;
    try { t = client.add(magnet, { path: dest }); } catch (e) { return reject(String(e?.message || e)); }
    t.on('error', (e) => reject(String(e?.message || e)));
    t.on('done', () => { const f = t.files[0]; resolve({ ok: true, path: path.join(t.path, f.path), name: f.name }); });
  });
});

// Toute autre page ouverte par l'app (fenêtre de connexion, fenêtre surgissante du
// serveur) : pas de <webview>, et ses propres liens « nouvelle fenêtre » partent
// dans le navigateur du système (https:, http:, mailto: seulement). La fenêtre
// principale remplace ce gestionnaire par le sien dans createWindow.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
  contents.setWindowOpenHandler(({ url: u }) => { ouvrirAuDehors(u); return { action: 'deny' }; });
});

app.whenReady().then(async () => {
  configureAutoStart();
  if (app.isPackaged && process.platform === 'win32') {
    try {
      rangerAnciensRaccourcis({
        dossiers: [path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), app.getPath('desktop')],
        ancienNom: ANCIEN_NOM, nouveauNom: app.getName(), exe: process.execPath,
        lireLien: (lien) => shell.readShortcutLink(lien), fs,
      });
    } catch {}
  }
  // Téléchargements : si un dossier par défaut est configuré, pas de dialogue.
  try {
    session.defaultSession.on('will-download', (_e, item) => {
      const dir = downloadDir();
      if (dir) { try { item.setSavePath(path.join(dir, item.getFilename())); } catch {} }
    });
  } catch {}
  REMOTE = serveurChoisi();
  const url = await pickUrl();
  createWindow(url);
  setupAutoUpdate();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(url); });
});
app.on('window-all-closed', () => { stopServer(); if (process.platform !== 'darwin') app.quit(); });
app.on('quit', stopServer);
