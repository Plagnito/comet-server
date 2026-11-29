#!/usr/bin/env node
// Essaie le paquet npm comme un utilisateur : `npm pack`, installation dans un dossier
// neuf, puis init → start → premier administrateur → arrêt. Rien n'est publié.
//
//   node scripts/essai-paquet-npm.mjs [dossier-du-paquet] [--garder]   (défaut : dist-npm)

import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const PAQUET = path.resolve(RACINE, args.find((a) => !a.startsWith('--')) || 'dist-npm');
const GARDER = args.includes('--garder');
const WIN = process.platform === 'win32';
if (!existsSync(path.join(PAQUET, 'package.json'))) { console.error(`Pas de paquet dans ${PAQUET} (node scripts/paquet-npm.mjs d'abord).`); process.exit(2); }
const meta = JSON.parse(readFileSync(path.join(PAQUET, 'package.json'), 'utf8'));

const tmp = mkdtempSync(path.join(tmpdir(), 'crymios-npm-'));
const resultats = [];
let serveur = null;
const ok = (n, d = '') => { resultats.push(true); console.log(`OK    ${n}${d ? ` — ${d}` : ''}`); };
const ko = (n, d = '') => { resultats.push(false); console.log(`ÉCHEC ${n}${d ? ` — ${d}` : ''}`); };
const verifier = (n, c, d) => (c ? ok(n, d) : ko(n, d));
// Sous Windows, npm est un script .cmd : il passe par le shell, d'où une commande déjà citée
// (des arguments en tableau avec `shell` sont simplement concaténés, sans échappement).
const cite = (a) => (/^[\w@./:=-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);
const npm = (a, cwd) => (WIN
  ? execSync(`npm ${a.map(cite).join(' ')}`, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  : execFileSync('npm', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })).toString();
const portLibre = () => new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

try {
  // 1. Empaqueter et installer comme le ferait npm depuis le registre.
  // npm ≤ 11 rend un tableau, npm 12 un objet indexé par le nom du paquet.
  const brut = JSON.parse(npm(['pack', PAQUET, '--json', '--pack-destination', tmp], tmp));
  const pack = Array.isArray(brut) ? brut[0] : Object.values(brut)[0];
  const tgz = path.join(tmp, pack.filename);
  ok('npm pack', `${pack.filename}, ${(pack.size / 1048576).toFixed(1)} Mo, ${pack.files.length} fichiers`);
  const interdits = pack.files.map((f) => f.path).filter((p) => /(^|\/)(test|data|node_modules)\/|\.env($|\.)|\.bootstrap_token|\.jwt_secret/.test(p));
  verifier('Aucun test, donnée ou secret dans le paquet', interdits.length === 0, interdits.slice(0, 5).join(', '));

  const projet = path.join(tmp, 'projet');
  mkdirSync(projet);
  writeFileSync(path.join(projet, 'package.json'), '{ "name": "essai", "private": true }\n');
  npm(['install', tgz, '--no-audit', '--no-fund', '--loglevel=error'], projet);
  const installe = path.join(projet, 'node_modules', ...meta.name.split('/'));
  const bin = path.join(installe, 'bin', 'crymios-server.mjs');
  verifier('Installation', existsSync(bin));
  const cli = (a) => execFileSync(process.execPath, [bin, ...a], { cwd: projet, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

  // 2. init
  const dossier = path.join(tmp, 'serveur');
  const port = await portLibre();
  cli(['init', '--dossier', dossier, '--port', String(port)]);
  const env = readFileSync(path.join(dossier, '.env'), 'utf8');
  verifier('init écrit les réglages', /^JWT_SECRET=[0-9a-f]{96}$/m.test(env) && env.includes(`PORT=${port}`));
  let refuse = false;
  try { cli(['init', '--dossier', dossier]); } catch { refuse = true; }
  verifier('init refuse d\'écraser un serveur existant', refuse && readFileSync(path.join(dossier, '.env'), 'utf8') === env);

  // 3. start
  serveur = spawn(process.execPath, [bin, 'start', '--dossier', dossier], { cwd: projet, stdio: ['ignore', 'pipe', 'pipe'] });
  let journal = '';
  serveur.stdout.on('data', (d) => { journal += d; });
  serveur.stderr.on('data', (d) => { journal += d; });
  const base = `http://127.0.0.1:${port}`;
  let pret = false;
  for (let i = 0; i < 120 && !pret; i++) {
    try { pret = (await fetch(`${base}/api/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  verifier('Le serveur démarre', pret, pret ? '' : journal.slice(-600));
  if (!pret) throw new Error('arrêt');

  const page = await fetch(`${base}/`);
  const html = await page.text();
  verifier('L\'interface est servie', page.ok && html.includes('id="root"'));
  const version = (await (await fetch(`${base}/api/version`)).json()).commit;
  verifier('Version annoncée = celle du paquet', String(version).startsWith(meta.version), version);
  const script = await fetch(`${base}/api/box/installer.sh`);
  verifier('Script d\'installation de la box servi', script.ok && (await script.text()).startsWith('#!/usr/bin/env bash'));
  const avant = await (await fetch(`${base}/api/auth/options`)).json();
  verifier('Installation à faire', avant.bootstrapRequired === true);

  // 4. Premier administrateur avec le code d'installation.
  const code = cli(['code', '--dossier', dossier]).match(/^\s{2}(\S{32,})$/m)?.[1];
  verifier('code affiche le code d\'installation', !!code);
  const inscription = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'essai@crymios.mail', displayName: 'Essai', password: `Essai-${Date.now()}-paquet-npm!`, bootstrapToken: code }),
  });
  const corps = await inscription.json();
  verifier('Premier administrateur créé', inscription.status === 201 && corps.user?.isAdmin === true, `${inscription.status}`);
  const apres = await (await fetch(`${base}/api/auth/options`)).json();
  verifier('Installation terminée', apres.bootstrapRequired === false);

  // 5. Tout est écrit dans le dossier du serveur, rien dans le paquet.
  verifier('Base dans le dossier du serveur', existsSync(path.join(dossier, 'data', 'comet.db')));
  const ecritsDansLePaquet = ['server/data', 'data'].filter((d) => existsSync(path.join(installe, d)));
  verifier('Rien n\'est écrit dans le paquet', ecritsDansLePaquet.length === 0, ecritsDansLePaquet.join(', '));

  // 6. install-service refuse proprement hors de son cadre (ici : sans root, ou hors Linux).
  if (WIN || process.platform === 'darwin' || (process.getuid && process.getuid() !== 0)) {
    let message = '';
    try { cli(['install-service', '--dossier', dossier]); } catch (e) { message = e.stderr?.toString() || ''; }
    verifier('install-service refuse sans casser', /Linux|sudo/.test(message), message.trim().split('\n')[0]);
  }
} catch (e) {
  if (e.message !== 'arrêt') ko('Exception', e.stderr?.toString().slice(-400) || e.message);
} finally {
  if (serveur && serveur.exitCode === null) {
    const fini = new Promise((r) => serveur.once('exit', r));
    serveur.kill();
    await Promise.race([fini, new Promise((r) => setTimeout(r, 5000))]);
  }
  if (GARDER) console.log(`\nDossier gardé : ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
const echecs = resultats.filter((r) => !r).length;
console.log(`\n${resultats.length - echecs}/${resultats.length} vérifications réussies.`);
process.exit(echecs ? 1 : 0);
