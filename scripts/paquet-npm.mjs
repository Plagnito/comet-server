#!/usr/bin/env node
// Construit le paquet npm @plagnito/crymios-server depuis l'ÉDITION PUBLIQUE.
//
//   cd client && npm ci && npm run build && cd ..   (l'interface compilée part dans le paquet)
//   node scripts/paquet-npm.mjs [dossier-de-sortie]  (défaut : dist-npm)
//   node scripts/essai-paquet-npm.mjs [dossier]      (l'installe à part et le démarre)
//   npm publish <dossier> --access public
//
// Le paquet reprend l'arborescence du dépôt (server/, client/dist, deploy/), parce que le
// serveur s'y retrouve par chemins relatifs (interface, paquet de la box maison, script
// d'installation de la box). Il ne contient ni tests, ni données, ni secrets.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SORTIE = path.resolve(RACINE, process.argv[2] || 'dist-npm');
const echec = (m) => { console.error(`\n✗ ${m}\n`); process.exit(1); };

// Le dépôt PRIVÉ contient de quoi produire l'édition publique : on ne publie jamais depuis lui.
if (existsSync(path.join(RACINE, 'edition-publique', 'config.json'))) {
  echec('Ce dépôt est l\'édition PRIVÉE. Exportez d\'abord l\'édition publique\n  (node scripts/edition-publique.mjs <dossier>), puis lancez ce script DANS ce dossier.');
}
if (!existsSync(path.join(RACINE, 'client', 'dist', 'index.html'))) {
  echec('Interface non compilée : cd client && npm ci && npm run build');
}
if (SORTIE === RACINE || RACINE.startsWith(SORTIE + path.sep)) echec('La sortie ne peut pas contenir le dépôt.');

const modele = JSON.parse(readFileSync(path.join(RACINE, 'npm', 'paquet.json'), 'utf8'));
const serveur = JSON.parse(readFileSync(path.join(RACINE, 'server', 'package.json'), 'utf8'));

// Ce que le paquet emporte : [source dans le dépôt, destination dans le paquet].
const COPIES = [
  ['server/src', 'server/src'],
  ['server/box', 'server/box'],
  ['server/package.json', 'server/package.json'],
  ['server/package-lock.json', 'server/package-lock.json'],
  ['client/dist', 'client/dist'],
  // La box maison exécute ces trois fichiers du client (canal Noise, dépôts opaques).
  ['client/src/noise.js', 'client/src/noise.js'],
  ['client/src/hpke.js', 'client/src/hpke.js'],
  ['client/src/depot.js', 'client/src/depot.js'],
  // Le serveur importe celui-ci (journal de transparence) : sans lui, il ne démarre pas.
  ['client/src/transparence.js', 'client/src/transparence.js'],
  ['deploy/installer-box.sh', 'deploy/installer-box.sh'],
  ['npm/crymios-server.mjs', 'bin/crymios-server.mjs'],
  ['npm/README.md', 'README.md'],
  ['LICENSE', 'LICENSE'],
];
// Jamais dans le paquet, même s'ils traînaient dans un dossier copié.
const EXCLU = /(^|[\\/])(node_modules|data|test|\.env[^\\/]*)([\\/]|$)/;

rmSync(SORTIE, { recursive: true, force: true });
mkdirSync(SORTIE, { recursive: true });
for (const [de, vers] of COPIES) {
  const src = path.join(RACINE, de);
  if (!existsSync(src)) echec(`Fichier attendu absent : ${de}`);
  const dest = path.join(SORTIE, vers);
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, filter: (f) => !EXCLU.test(path.relative(src, f)) || f === src });
}

let commit = null;
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: RACINE, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* hors git */ }

const paquet = { ...modele };
delete paquet['_lisez-moi'];
paquet.dependencies = serveur.dependencies;
paquet.files = ['bin/', 'server/', 'client/', 'deploy/', 'README.md', 'LICENSE'];
if (commit) paquet.crymios = { commit };
writeFileSync(path.join(SORTIE, 'package.json'), `${JSON.stringify(paquet, null, 2)}\n`);

// Taille, pour voir d'un coup d'œil si quelque chose d'inattendu est parti avec.
const taille = (p) => { const s = statSync(p); if (!s.isDirectory()) return s.size; return execFileSync(process.execPath, ['-e', `
const fs=require('fs'),path=require('path');let t=0;(function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);e.isDirectory()?w(f):t+=fs.statSync(f).size}})(${JSON.stringify(p)});process.stdout.write(String(t))`]).toString() * 1; };
console.log(`✓ ${paquet.name} ${paquet.version} dans ${SORTIE}`);
console.log(`  ${(taille(SORTIE) / 1048576).toFixed(1)} Mo avant compression${commit ? `, commit ${commit.slice(0, 12)}` : ''}`);
console.log(`  Essai : node scripts/essai-paquet-npm.mjs ${path.relative(RACINE, SORTIE) || '.'}`);
console.log(`  Publication : npm publish ${path.relative(RACINE, SORTIE) || '.'} --access public`);
