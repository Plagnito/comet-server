// Restauration d'une sauvegarde faite par scripts/sauvegarde.mjs (audit C-28).
//
//   node scripts/restauration.mjs <dossier-de-sauvegarde> [--remplacer] [--port 4800]
//
// 1. vérifie chaque fichier contre le manifeste (taille et SHA-256) : une sauvegarde
//    altérée ou incomplète est refusée avant de toucher à quoi que ce soit ;
// 2. refuse si le serveur répond encore sur son port (arrêtez-le d'abord) ;
// 3. refuse d'écraser des données existantes, sauf avec --remplacer ;
// 4. remet la base et les pièces jointes aux emplacements que le serveur utilise.
// Remettez aussi server/.env avec les MÊMES secrets qu'au moment de la sauvegarde.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, lstatSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emplacements } from './emplacements-donnees.mjs';
import { VERSION_MANIFESTE } from './sauvegarde.mjs';

const empreinte = (chemin) => createHash('sha256').update(readFileSync(chemin)).digest('hex');
const nonVide = (d) => existsSync(d) && statSync(d).isDirectory() && readdirSync(d).length > 0;

export function verifierSauvegarde(source) {
  if (!source) throw new Error('Indiquez le dossier de sauvegarde.');
  const chemin = join(source, 'manifeste.json');
  if (!existsSync(chemin)) throw new Error('Pas de manifeste dans ' + source + ' : ce n’est pas une sauvegarde Comet.');
  if (!lstatSync(chemin).isFile()) throw new Error('Le manifeste doit être un fichier ordinaire.');
  const m = JSON.parse(readFileSync(chemin, 'utf8'));
  if (m.version !== VERSION_MANIFESTE || !Array.isArray(m.fichiers)) throw new Error('Manifeste illisible ou d’une version inconnue.');

  // Le manifeste n'est pas une signature d'authenticité : il vérifie la cohérence
  // d'une sauvegarde, pas l'identité de celui qui l'a produite.
  // N'accepter que des chemins relatifs portables sous nos deux dossiers ou comet.db.
  // Les chemins avec antislash sont dangereux sur Windows (..\\ passe la vérification
  // fondée uniquement sur les séparateurs /).
  const declares = new Set();
  for (const f of m.fichiers) {
    if (!f || typeof f.chemin !== 'string') throw new Error('Chemin refusé dans le manifeste.');
    const segments = f.chemin.split('/');
    if (f.chemin.includes('\\') || f.chemin.startsWith('/') ||
        segments.some((s) => !s || s === '.' || s === '..' || s.includes(':') || s.includes('\0')) ||
        !(f.chemin === 'comet.db' || (segments.length >= 2 && ['pieces-jointes', 'pieces-externes'].includes(segments[0])))) {
      throw new Error('Chemin refusé dans le manifeste : ' + f.chemin);
    }
    if (declares.has(f.chemin)) throw new Error('Chemin en double dans le manifeste : ' + f.chemin);
    if (!Number.isSafeInteger(f.taille) || f.taille < 0 || typeof f.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(f.sha256)) {
      throw new Error('Métadonnées invalides dans le manifeste : ' + f.chemin);
    }
    declares.add(f.chemin);
  }
  if (!declares.has('comet.db')) throw new Error('La sauvegarde ne contient pas de base.');

  // Ne pas copier aveuglément les dossiers : cpSync copierait aussi des fichiers
  // absents du manifeste (et des liens symboliques non vérifiés). Vérifier d'abord
  // l'inventaire complet, y compris les répertoires intermédiaires.
  const presents = new Set();
  const parcourir = (dossier, prefixe) => {
    for (const entree of readdirSync(dossier, { withFileTypes: true })) {
      const p = join(dossier, entree.name);
      const relatif = prefixe + '/' + entree.name;
      const st = lstatSync(p);
      if (st.isDirectory()) parcourir(p, relatif);
      else if (st.isFile()) presents.add(relatif);
      else throw new Error('Entrée non autorisée dans la sauvegarde : ' + relatif);
    }
  };
  for (const entree of readdirSync(source, { withFileTypes: true })) {
    const p = join(source, entree.name);
    const st = lstatSync(p);
    if (entree.name === 'manifeste.json') {
      if (!st.isFile()) throw new Error('Manifeste non ordinaire.');
    } else if (entree.name === 'comet.db') {
      if (!st.isFile()) throw new Error('La base doit être un fichier ordinaire.');
      presents.add('comet.db');
    } else if (['pieces-jointes', 'pieces-externes'].includes(entree.name) && st.isDirectory()) {
      parcourir(p, entree.name);
    } else {
      throw new Error('Entrée non autorisée dans la sauvegarde : ' + entree.name);
    }
  }
  for (const f of m.fichiers) {
    if (!presents.has(f.chemin)) throw new Error('Fichier manquant : ' + f.chemin);
    const p = join(source, ...f.chemin.split('/'));
    const st = lstatSync(p);
    if (!st.isFile() || st.size !== f.taille || empreinte(p) !== f.sha256) {
      throw new Error('Fichier altéré : ' + f.chemin + ' (empreinte différente du manifeste)');
    }
  }
  for (const p of presents) {
    if (!declares.has(p)) throw new Error('Fichier non déclaré dans le manifeste : ' + p);
  }
  return m;
}

async function serveurRepond(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    // Même un HTTP 401/503 prouve qu'un serveur répond sur ce port.
    return true;
  } catch { return false; }
}

export async function restaurer({ source, remplacer = false, port = process.env.PORT || 4800, env = process.env }) {
  const manifeste = verifierSauvegarde(source);
  if (await serveurRepond(port)) throw new Error(`Un serveur Comet répond sur le port ${port} : arrêtez-le avant de restaurer.`);
  const lieux = emplacements(env);
  const occupe = (existsSync(lieux.base) && statSync(lieux.base).size > 0) || nonVide(lieux.piecesJointes) || nonVide(lieux.piecesExternes);
  if (occupe && !remplacer) throw new Error('Des données existent déjà à cet emplacement : relancez avec --remplacer pour les écraser.');

  // La base : on retire aussi son journal WAL, qui appartiendrait à l'ancienne base.
  for (const s of ['', '-wal', '-shm']) rmSync(lieux.base + s, { force: true });
  mkdirSync(dirname(lieux.base), { recursive: true });
  copyFileSync(join(source, 'comet.db'), lieux.base);

  for (const [nom, cible] of [['pieces-jointes', lieux.piecesJointes], ['pieces-externes', lieux.piecesExternes]]) {
    const d = join(source, nom);
    if (remplacer) rmSync(cible, { recursive: true, force: true });
    if (existsSync(d)) cpSync(d, cible, { recursive: true });
  }
  return manifeste;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const iPort = args.indexOf('--port');
  const source = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
  try {
    const m = await restaurer({ source, remplacer: args.includes('--remplacer'), port: iPort >= 0 ? args[iPort + 1] : undefined });
    console.log(`✓ Sauvegarde du ${m.creeLe} restaurée (${m.fichiers.length} fichier(s) vérifiés).`);
    console.log('  Remettez server/.env avec les secrets d’origine, puis démarrez le serveur.');
  } catch (e) { console.error(`✗ ${e.message}`); process.exit(1); }
}
