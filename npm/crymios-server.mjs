#!/usr/bin/env node
// Crymios — votre propre serveur, en une commande.
//
//   npx @plagnito/crymios-server init       crée le dossier du serveur et ses réglages
//   npx @plagnito/crymios-server start      démarre le serveur
//   npx @plagnito/crymios-server code       affiche le code d'installation (premier administrateur)
//   sudo crymios-server install-service     le démarre avec la machine (Linux, installation globale)
//
// Le paquet ne garde RIEN chez lui : base, pièces jointes, secrets et réglages vivent dans
// le dossier du serveur (~/crymios-server par défaut, ou --dossier). Le paquet peut donc être
// mis à jour ou réinstallé sans rien perdre.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAQUET = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const META = JSON.parse(readFileSync(path.join(PAQUET, 'package.json'), 'utf8'));
const NOM_SERVICE = 'crymios-server';
// Comment l'utilisateur relance une commande : par npx, ou par la commande installée.
const LANCEUR = /[\\/]_npx[\\/]/.test(PAQUET) ? 'npx @plagnito/crymios-server' : 'crymios-server';
const avecDossier = (c) => `${LANCEUR} ${c}${options.dossier ? ` --dossier "${path.resolve(options.dossier)}"` : ''}`;

// ── Arguments ───────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const options = {};
const positionnels = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') options.aide = true;
  else if (a === '-v' || a === '--version') options.version = true;
  else if (a.startsWith('--')) {
    const [cle, valeurEgale] = a.slice(2).split(/=(.*)/s);
    const drapeau = ['force', 'desinstaller'].includes(cle);
    options[cle] = drapeau ? true : (valeurEgale ?? argv[++i]);
    if (!drapeau && options[cle] === undefined) echec(`--${cle} attend une valeur.`);
  } else positionnels.push(a);
}
const commande = positionnels[0] || (options.version ? 'version' : 'aide');

function echec(msg, code = 1) { console.error(`\n✗ ${msg}\n`); process.exit(code); }
const dire = (msg = '') => console.log(msg);

const dossier = path.resolve(options.dossier || process.env.CRYMIOS_DOSSIER || path.join(homedir(), 'crymios-server'));
const fichierEnv = path.join(dossier, '.env');

// Lecture simple d'un .env (CLE=valeur) : pour connaître le port et le dossier de données.
function lireEnv() {
  if (!existsSync(fichierEnv)) return null;
  const env = {};
  for (const ligne of readFileSync(fichierEnv, 'utf8').split(/\r?\n/)) {
    const m = ligne.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}
const donneesDe = (env) => path.resolve(dossier, env?.COMET_DATA_DIR || 'data');

function verifierNode() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  // node:sqlite est disponible sans option à partir de Node 22.13.
  if (maj < 22 || (maj === 22 && min < 13)) {
    echec(`Crymios demande Node 22.13 ou plus récent (vous avez ${process.versions.node}). https://nodejs.org/`);
  }
}

// ── init ────────────────────────────────────────────────────────────────────
function init() {
  verifierNode();
  if (existsSync(fichierEnv)) {
    echec(`${fichierEnv} existe déjà : ce dossier est déjà un serveur Crymios.\n  Pour changer un réglage, modifiez ce fichier puis redémarrez. Rien n'a été écrasé.`);
  }
  const port = Number(options.port || 4800);
  if (!Number.isInteger(port) || port < 1 || port > 65535) echec('--port attend un numéro de port (1 à 65535).');
  const inscription = options.inscription || 'ouverte';
  if (!['ouverte', 'fermee'].includes(inscription)) echec('--inscription vaut « ouverte » ou « fermee ».');
  let adresse = '';
  if (options.adresse) {
    try { const u = new URL(options.adresse); if (!/^https?:$/.test(u.protocol)) throw new Error(); adresse = u.origin; }
    catch { echec('--adresse attend une adresse comme https://crymios.exemple.fr'); }
  }
  const ecoute = options.ecoute || '127.0.0.1';

  mkdirSync(path.join(dossier, 'data'), { recursive: true, mode: 0o700 });
  const contenu = [
    '# Crymios — réglages de ce serveur (écrits par « crymios-server init »).',
    '# Modifiez-les ici, puis redémarrez le serveur.',
    '',
    'NODE_ENV=production',
    `PORT=${port}`,
    '# 127.0.0.1 : joignable de cette machine seulement (derrière un tunnel ou un proxy HTTPS).',
    '# 0.0.0.0 : joignable depuis le réseau.',
    `HOST=${ecoute}`,
    '',
    '# Se faire trouver par l\'app de bureau Crymios sur le réseau local (avec HOST=0.0.0.0).',
    '# COMET_ANNONCE_LOCALE=1',
    '# COMET_ANNONCE_NOM=Serveur de la maison',
    '',
    '# Signe les sessions. Le changer déconnecte tout le monde ; le perdre aussi.',
    `JWT_SECRET=${randomBytes(48).toString('hex')}`,
    'JWT_EXPIRE=30d',
    '',
    '# ouverte : chacun peut créer un compte. Le PREMIER compte demande le code',
    `# d'installation (${avecDossier('code')}) et devient administrateur. Une fois vos`,
    '# comptes créés, passez à « fermee ».',
    `COMET_INSCRIPTION=${inscription}`,
    '',
    '# Adresse publique HTTPS du serveur (liens de partage, connexion Gmail/Outlook…).',
    adresse ? `COMET_BASE_URL=${adresse}` : '# COMET_BASE_URL=https://crymios.exemple.fr',
    '',
    '# Derrière un proxy ou un tunnel sur CETTE machine (Caddy, nginx, cloudflared) :',
    '# COMET_TRUST_PROXY=loopback',
    '',
    '# Écrire aux autres serveurs Crymios (fédération) : le nom de domaine qui sert ce',
    '# serveur en HTTPS. Les adresses deviennent nom@ce-domaine.',
    '# COMET_DOMAINE=crymios.exemple.fr',
    '',
  ].join('\n');
  writeFileSync(fichierEnv, contenu, { mode: 0o600 });
  try { chmodSync(fichierEnv, 0o600); } catch { /* Windows */ }

  dire(`\n✓ Serveur Crymios créé dans ${dossier}`);
  dire(`  Réglages : ${fichierEnv}`);
  dire('\nEnsuite :');
  dire(`  1. ${avecDossier('start')}`);
  dire(`  2. Ouvrez http://localhost:${port} et créez le premier compte : il demande le code`);
  dire(`     affiché par « ${avecDossier('code')} » et devient administrateur.`);
  dire('  3. Pour l\'utiliser hors de cette machine, il faut une adresse HTTPS (tunnel ou proxy) :');
  dire('     voir https://github.com/Plagnito/comet-server#reach-your-server-from-the-internet\n');
}

// ── start ───────────────────────────────────────────────────────────────────
function start() {
  verifierNode();
  const env = lireEnv();
  if (!env) echec(`Aucun serveur dans ${dossier}. Lancez d'abord : ${avecDossier('init')}`);
  const donnees = donneesDe(env);
  mkdirSync(donnees, { recursive: true, mode: 0o700 });
  const commit = META.crymios?.commit ? String(META.crymios.commit).slice(0, 12) : null;
  const enfantEnv = {
    ...process.env,
    // Tout ce qui s'écrit va dans le dossier du serveur, jamais dans le paquet.
    COMET_DATA_DIR: donnees,
    COMET_ATTACHMENTS_DIR: env.COMET_ATTACHMENTS_DIR ? path.resolve(dossier, env.COMET_ATTACHMENTS_DIR) : path.join(donnees, 'attachments'),
    COMET_VERSION: commit ? `${META.version}+${commit}` : META.version,
    // La mise à jour par git du serveur central n'a pas de sens ici : on met à jour le paquet.
    AUTO_UPDATE: '0',
  };
  const port = env.PORT || '4800';
  dire(`Crymios ${META.version} — dossier ${dossier}`);
  dire(`Adresse locale : http://localhost:${port}   (premier compte : « ${avecDossier('code')} »)`);
  // Le serveur lit le .env du dossier courant : on le lance DEPUIS le dossier du serveur.
  const enfant = spawn(process.execPath, [path.join(PAQUET, 'server', 'src', 'server.js')], { cwd: dossier, env: enfantEnv, stdio: 'inherit' });
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => enfant.kill(s));
  enfant.on('exit', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
}

// ── code ────────────────────────────────────────────────────────────────────
function code() {
  const env = lireEnv();
  if (!env) echec(`Aucun serveur dans ${dossier}.`);
  const f = path.join(donneesDe(env), '.bootstrap_token');
  if (!existsSync(f)) echec(`Pas encore de code : le serveur le crée à son premier démarrage (${avecDossier('start')}).`);
  dire('\nCode d\'installation (création du premier administrateur seulement) :\n');
  dire(`  ${readFileSync(f, 'utf8').trim()}\n`);
  dire('Ne le partagez pas : qui le connaît peut devenir administrateur tant qu\'il n\'y en a aucun.\n');
}

// ── install-service (Linux, systemd) ────────────────────────────────────────
function installService() {
  if (process.platform !== 'linux') {
    echec('install-service ne sait faire que Linux (systemd) pour l\'instant.\n  Ailleurs, lancez « crymios-server start » au démarrage avec l\'outil du système\n  (Planificateur de tâches sous Windows, launchd sous macOS).');
  }
  try { execFileSync('systemctl', ['--version'], { stdio: 'ignore' }); } catch { echec('systemd est introuvable sur cette machine.'); }
  if (typeof process.getuid === 'function' && process.getuid() !== 0) echec('À lancer avec sudo : la commande écrit un service systemd.');
  const unite = `/etc/systemd/system/${NOM_SERVICE}.service`;

  if (options.desinstaller) {
    try { execFileSync('systemctl', ['disable', '--now', NOM_SERVICE], { stdio: 'ignore' }); } catch { /* déjà arrêté */ }
    try { execFileSync('rm', ['-f', unite]); execFileSync('systemctl', ['daemon-reload']); } catch { /* */ }
    dire(`\n✓ Service retiré. Le dossier du serveur (${dossier}) est gardé : il contient vos données.\n`);
    return;
  }
  // Lancé par npx, le paquet vit dans un cache que npm peut vider : le service casserait.
  if (/[\\/]_npx[\\/]/.test(PAQUET)) {
    echec('Installez d\'abord le paquet pour de bon (le cache de npx peut être vidé) :\n  sudo npm install -g @plagnito/crymios-server\n  puis : sudo crymios-server install-service --dossier <dossier> --utilisateur <compte>');
  }
  const utilisateur = options.utilisateur || process.env.SUDO_USER;
  if (!utilisateur) echec('Précisez le compte qui fera tourner le serveur : --utilisateur <compte> (pas root).');
  if (utilisateur === 'root') echec('Le serveur ne doit pas tourner en root : --utilisateur <compte ordinaire>.');
  if (!options.dossier) echec('Précisez le dossier du serveur : --dossier <chemin absolu> (celui créé par init).');
  if (!lireEnv()) echec(`Aucun serveur dans ${dossier} : lancez d'abord « crymios-server init --dossier ${dossier} » sous le compte ${utilisateur}.`);

  const contenu = `[Unit]
Description=Crymios (serveur)
Wants=network-online.target
After=network-online.target

[Service]
User=${utilisateur}
ExecStart=${process.execPath} ${path.join(PAQUET, 'bin', 'crymios-server.mjs')} start --dossier ${dossier}
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=${dossier}

[Install]
WantedBy=multi-user.target
`;
  writeFileSync(unite, contenu);
  execFileSync('systemctl', ['daemon-reload']);
  execFileSync('systemctl', ['enable', '--now', NOM_SERVICE], { stdio: 'inherit' });
  dire(`\n✓ Service « ${NOM_SERVICE} » installé et démarré (compte ${utilisateur}, dossier ${dossier}).`);
  dire(`  État : systemctl status ${NOM_SERVICE}    Journal : journalctl -u ${NOM_SERVICE} -f`);
  dire(`  Mise à jour : sudo npm install -g @plagnito/crymios-server@latest && sudo systemctl restart ${NOM_SERVICE}\n`);
}

function aide() {
  dire(`Crymios ${META.version} — votre propre serveur Crymios (courrier, équipe, agenda, coffre-fort chiffrés).

Commandes :
  init               crée le dossier du serveur et ses réglages (.env)
                       --dossier <chemin>   défaut : ~/crymios-server
                       --port <n>           défaut : 4800
                       --adresse <https://…> adresse publique du serveur
                       --ecoute <ip>        défaut : 127.0.0.1 (0.0.0.0 = tout le réseau)
                       --inscription ouverte|fermee
  start              démarre le serveur (--dossier)
  code               affiche le code d'installation du premier administrateur (--dossier)
  install-service    Linux : démarre le serveur avec la machine (sudo, installation globale)
                       --dossier <chemin> --utilisateur <compte>   ou   --desinstaller
  version            affiche la version

Documentation : https://github.com/Plagnito/comet-server`);
}

if (options.aide) { aide(); process.exit(0); }
switch (commande) {
  case 'init': init(); break;
  case 'start': start(); break;
  case 'code': code(); break;
  case 'install-service': installService(); break;
  case 'version': dire(META.version); break;
  case 'aide': case 'help': aide(); break;
  default: echec(`Commande inconnue : ${commande}. Voir « ${LANCEUR} --help ».`);
}
