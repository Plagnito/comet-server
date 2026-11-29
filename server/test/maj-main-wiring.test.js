// F-A1B345 : câblage du main Electron avec un updater fictif et des fichiers locaux.
// Aucun installateur ni serveur réel n'est exécuté.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';

const mainPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../desktop/main.cjs');
const source = readFileSync(mainPath, 'utf8');
const requireDesktop = createRequire(mainPath);
const tour = () => new Promise((resolve) => setImmediate(resolve));

async function applicationFictive({ plateforme = process.platform } = {}) {
  const dossier = mkdtempSync(path.join(tmpdir(), 'comet-electron-wiring-'));
  const a = path.join(dossier, 'A.exe');
  const b = path.join(dossier, 'B.exe');
  writeFileSync(a, 'artefact A fictif');
  writeFileSync(b, 'artefact B fictif');
  const handlers = new Map();
  const app = new EventEmitter();
  app.isPackaged = true;
  app.whenReady = () => Promise.resolve();
  app.getVersion = () => '1.0.2';
  app.getPath = () => dossier;
  app.setPath = () => {}; // main.cjs fixe le dossier de données (nom « Comet » gardé après le renommage)
  app.setAppUserModelId = (id) => { app.identiteWindows = id; };
  app.setLoginItemSettings = () => {};
  app.getLoginItemSettings = () => ({ openAtLogin: false });
  app.quit = () => {};
  const updater = new EventEmitter();
  updater.installerPath = a;
  updater.downloadedUpdateHelper = { file: a };
  updater.setFeedURL = () => {};
  updater.checkForUpdates = () => Promise.resolve();
  updater.quitAndInstall = () => { updater.manualInstalls++; };
  updater.install = () => { updater.quitInstalls++; };
  updater.manualInstalls = 0;
  updater.quitInstalls = 0;
  class Fenetre extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = () => {};
    }
    loadURL() {}
    loadFile() {}
    isMaximized() { return false; }
    static getAllWindows() { return []; }
  }
  const fs = requireDesktop('node:fs');
  const fauxFs = { ...fs, readFileSync(fichier, ...args) {
    if (String(fichier).endsWith('cle-mises-a-jour.pem')) return 'cle-publique-fictive';
    return fs.readFileSync(fichier, ...args);
  } };
  let empreinteDifferee = null;
  const vraiHash = async (fichier) => crypto.createHash('sha512').update(readFileSync(fichier)).digest('base64');
  const fauxSignature = {
    verifierMiseAJour: ({ signature }) => signature === 'sig-valide'
      ? { ok: true } : { ok: false, raison: 'signature invalide' },
    empreinteFichier: (fichier) => empreinteDifferee?.(fichier) ?? vraiHash(fichier),
  };
  const electron = {
    app, BrowserWindow: Fenetre, shell: { openExternal: async () => {} },
    ipcMain: { handle: (canal, cb) => handlers.set(canal, cb), on: () => {} },
    dialog: {}, session: { defaultSession: { on: () => {} } },
  };
  const fauxRequire = (nom) => {
    if (nom === 'electron') return electron;
    if (nom === 'electron-updater') return { autoUpdater: updater };
    if (nom === 'node:fs') return fauxFs;
    if (nom === './maj-signee.cjs') return fauxSignature;
    return requireDesktop(nom);
  };
  const module = { exports: {} };
  const env = { ...process.env, COMET_MODE: 'remote', COMET_REMOTE_URL: 'https://comet.invalid' };
  const fauxProcess = new Proxy(process, { get(cible, cle) {
    if (cle === 'env') return env;
    if (cle === 'platform') return plateforme;
    return Reflect.get(cible, cle);
  } });
  vm.runInNewContext(source, {
    require: fauxRequire, module, exports: module.exports,
    __dirname: path.dirname(mainPath), __filename: mainPath,
    process: fauxProcess, console, Buffer, URL, AbortController, fetch,
    setTimeout, clearTimeout, setInterval: () => ({ unref() {} }),
  }, { filename: mainPath });
  await tour();
  await tour();
  const installer = () => handlers.get('update:install')({
    senderFrame: { url: 'https://comet.invalid/parametres' },
  });
  return {
    a, b, app, updater, installer, vraiHash,
    signatureDifferee: (fn) => { empreinteDifferee = fn; },
    async notifier(fichier, signature = 'sig-valide') {
      updater.emit('update-downloaded', { version: '1.0.3', downloadedFile: fichier, cometSignature: signature });
      await tour();
      await tour();
    },
    nettoyer: () => rmSync(dossier, { recursive: true, force: true }),
  };
}

describe("Renommage Crymios : identité Windows de l'app installée", () => {
  // Electron déduit l'identité (nom de l'entrée Run du démarrage automatique, groupe de la
  // barre des tâches) du nom du produit. Elle doit rester « electron.app.Comet » après le
  // passage à « Crymios », sinon la mise à jour laisse une entrée de démarrage orpheline.
  it('garde electron.app.Comet sous Windows', async () => {
    const f = await applicationFictive({ plateforme: 'win32' });
    try { expect(f.app.identiteWindows).toBe('electron.app.Comet'); } finally { f.nettoyer(); }
  });
  it('ne touche à rien ailleurs', async () => {
    const f = await applicationFictive({ plateforme: 'linux' });
    try { expect(f.app.identiteWindows).toBeUndefined(); } finally { f.nettoyer(); }
  });
});

describe('F-A1B345 : câblage main Electron / updater fictif', () => {
  it('autorise le fichier signé et sélectionné sans lancer de binaire réel', async () => {
    const f = await applicationFictive();
    try {
      await f.notifier(f.a);
      expect(f.installer()).toBe(true);
      expect(f.updater.manualInstalls).toBe(1);
    } finally { f.nettoyer(); }
  });

  it('refuse une installation IPC et à la fermeture après substitution du fichier', async () => {
    const f = await applicationFictive();
    try {
      await f.notifier(f.a);
      f.updater.installerPath = f.b;
      f.updater.downloadedUpdateHelper.file = f.b;
      expect(f.installer()).toBe(false);
      f.app.emit('quit', {}, 0);
      expect(f.updater.manualInstalls).toBe(0);
      expect(f.updater.quitInstalls).toBe(0);
    } finally { f.nettoyer(); }
  });

  it('ignore le résultat A tardif quand un téléchargement B non signé arrive', async () => {
    const f = await applicationFictive();
    try {
      let libererA;
      f.signatureDifferee((fichier) => fichier === f.a
        ? new Promise((resolve) => { libererA = resolve; })
        : f.vraiHash(fichier));
      await f.notifier(f.a);
      f.updater.installerPath = f.b;
      f.updater.downloadedUpdateHelper.file = f.b;
      await f.notifier(f.b, 'sig-invalide');
      libererA(await f.vraiHash(f.a));
      await tour();
      await tour();
      expect(f.installer()).toBe(false);
      expect(f.updater.manualInstalls).toBe(0);
    } finally { f.nettoyer(); }
  });
});
