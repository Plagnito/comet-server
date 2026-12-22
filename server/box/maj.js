#!/usr/bin/env node
// Mise à jour automatique de la box maison, vérifiée par signature.
//
// Lancé par le minuteur systemd `comet-box-maj.timer` (posé par deploy/installer-box.sh),
// en root, environ une fois par heure. Une passe :
//   1. demande au central sa version et la signature de son code (GET /api/box/maj) ;
//   2. rien à faire si la box l'a déjà ; rien non plus si la version n'est pas (encore)
//      signée — la construction signe quelques minutes après le déploiement ;
//   3. vérifie la signature avec la clé posée à l'installation, refuse un retour arrière
//      (numéro de série inférieur ou égal à celui installé) ;
//   4. télécharge le paquet, vérifie CHAQUE fichier contre le manifeste signé, écrit à côté
//      du code en place, installe les dépendances (sauf si package-lock.json n'a pas changé),
//      échange les deux dossiers et redémarre la box ;
//   5. si la box ne tient pas debout après le redémarrage, remet l'ancien code et ne retente
//      plus cette version.
//
//   node server/box/maj.js            une passe
//   node server/box/maj.js --verifier dit seulement s'il y a une mise à jour, n'installe rien
//
// Le pourquoi de la signature : server/box/maj-signee.js et docs/mises-a-jour-signees.md.
import {
  readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, existsSync, cpSync, openSync, closeSync, statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifierManifeste, lireTarGz, verifierContenu, empreinte, cheminSur } from './maj-signee.js';

const VERSION_BOX = 'server/box/VERSION';
const MANIFESTE_INSTALLE = 'server/box/MANIFESTE.json';
const VERROU_PERIME = 2 * 3600 * 1000;

const lireJson = (chemin) => { try { return JSON.parse(readFileSync(chemin, 'utf8')); } catch { return null; } };
const lireTexte = (chemin) => { try { return readFileSync(chemin, 'utf8').trim(); } catch { return null; } };

function ecrireJson(chemin, valeur) {
  mkdirSync(dirname(chemin), { recursive: true });
  const tmp = `${chemin}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(valeur, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, chemin);
}

// ── Ce qui touche au système : remplaçable dans les tests ──────────────────────
const NPM = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');

function npmCi(dossierServer) {
  execFileSync(existsSync(NPM) ? NPM : 'npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: dossierServer, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30 * 60 * 1000,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH || ''}` },
    shell: process.platform === 'win32',
  });
}

const systemctl = (...args) => execFileSync('systemctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const lireService = (service) => Object.fromEntries(
  systemctl('show', service, '-p', 'ActiveState', '-p', 'NRestarts').trim().split('\n').map((l) => l.split('=')),
);

/**
 * Redémarre la box et dit si elle tient : encore active au bout de 45 s, sans redémarrage
 * automatique entre-temps (une box qui plante au démarrage est relancée par systemd toutes les
 * 10 s — elle paraîtrait « active » à un instant donné).
 */
async function redemarrerEtVerifier(service) {
  systemctl('restart', service);
  const avant = lireService(service);
  await new Promise((r) => setTimeout(r, 45_000));
  const apres = lireService(service);
  return apres.ActiveState === 'active' && apres.NRestarts === avant.NRestarts;
}

const redemarrer = (service) => { try { systemctl('restart', service); } catch { /* journalisé par systemd */ } };

// ── Une passe ──────────────────────────────────────────────────────────────────
/**
 * @returns {Promise<{ action: string, raison?: string, version?: string }>}
 *   action : a-jour | reference | non-signee | refusee-avant | disponible | installee | refus | retour | erreur
 */
export async function mettreAJour({
  central, jeton, code, clePublique, etatDir, service = 'comet-box', verifierSeulement = false,
  fetch: f = globalThis.fetch, installerDependances = npmCi, redemarrerEtVerifier: rev = redemarrerEtVerifier,
  redemarrer: red = redemarrer, journal = console.log,
}) {
  const etatChemin = join(etatDir, 'etat.json');
  const etat = lireJson(etatChemin) || {};
  const installee = lireTexte(join(code, VERSION_BOX));
  const enregistrer = (maj) => ecrireJson(etatChemin, { ...etat, ...maj, derniere: new Date().toISOString() });
  const demander = async (route) => {
    const r = await f(`${central}/api/box/${route}`, { headers: { Authorization: `Bearer ${jeton}` }, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`le central répond ${r.status} à /api/box/${route}`);
    return r;
  };

  let annonce;
  try { annonce = await (await demander('maj')).json(); } catch (e) { return { action: 'erreur', raison: e.message }; }
  const { version, signature } = annonce || {};
  if (typeof version !== 'string' || !version) return { action: 'erreur', raison: 'réponse du central illisible' };

  if (version === installee) {
    // La box a déjà cette version. Si c'est l'installation à la main qui l'a posée, on retient
    // son numéro de série — à condition que les fichiers en place soient bien ceux signés :
    // c'est la référence contre un retour arrière.
    if (signature && etat.version !== installee && verifierManifeste(signature, clePublique).ok && signature.version === installee) {
      const surDisque = signature.fichiers.every(([chemin, sha]) => {
        try { return empreinte(readFileSync(join(code, chemin))) === sha; } catch { return false; }
      });
      if (surDisque) {
        enregistrer({ version: installee, serie: signature.serie });
        journal(`[maj] version ${installee.slice(0, 7)} reconnue comme signée (série ${signature.serie}).`);
        return { action: 'reference', version };
      }
    }
    return { action: 'a-jour', version };
  }

  if ((etat.refusees || []).includes(version)) return { action: 'refusee-avant', version };
  if (!signature) {
    journal(`[maj] le central propose ${version.slice(0, 7)}, pas encore signée : rien d'installé.`);
    return { action: 'non-signee', version };
  }

  const refuser = (raison) => {
    journal(`[maj] REFUS de ${version.slice(0, 7)} : ${raison}. La box reste en ${String(installee).slice(0, 7)}.`);
    enregistrer({ refusees: [...(etat.refusees || []), version].slice(-20) });
    return { action: 'refus', raison, version };
  };
  const v = verifierManifeste(signature, clePublique);
  if (!v.ok) return refuser(v.raison);
  if (signature.version !== version) return refuser('la signature est celle d\'une autre version');
  if (Number.isSafeInteger(etat.serie) && signature.serie <= etat.serie) {
    return refuser(`retour arrière (série ${signature.serie} ≤ ${etat.serie} installée)`);
  }
  if (verifierSeulement) return { action: 'disponible', version };

  // ── Le paquet, vérifié fichier par fichier ──
  let entrees;
  try {
    const r = await demander('paquet');
    const servie = r.headers.get('x-comet-box-version');
    if (servie && servie !== version) return { action: 'erreur', raison: `le central vient de changer de version (${servie.slice(0, 7)}) : prochaine passe` };
    entrees = lireTarGz(Buffer.from(await r.arrayBuffer()));
  } catch (e) { return { action: 'erreur', raison: `paquet illisible : ${e.message}` }; }
  const contenu = verifierContenu(entrees, signature);
  if (!contenu.ok) return refuser(contenu.raison);

  // ── Écrit à côté, prépare, échange ──
  const verrou = join(etatDir, 'maj.verrou');
  mkdirSync(etatDir, { recursive: true });
  try {
    if (existsSync(verrou) && Date.now() - statSync(verrou).mtimeMs > VERROU_PERIME) rmSync(verrou, { force: true });
    closeSync(openSync(verrou, 'wx'));
  } catch { return { action: 'erreur', raison: 'une autre mise à jour est en cours' }; }

  const nouveau = `${code}.nouveau`;
  const ancien = `${code}.ancien`;
  try {
    rmSync(nouveau, { recursive: true, force: true });
    for (const [chemin, octets] of contenu.fichiers) {
      if (!cheminSur(chemin)) return refuser(`chemin refusé : ${chemin}`); // déjà vérifié ; on ne relâche pas
      const cible = join(nouveau, chemin);
      mkdirSync(dirname(cible), { recursive: true, mode: 0o755 });
      writeFileSync(cible, octets, { mode: 0o644 });
    }
    writeFileSync(join(nouveau, VERSION_BOX), `${version}\n`, { mode: 0o644 });
    writeFileSync(join(nouveau, MANIFESTE_INSTALLE), `${JSON.stringify(signature)}\n`, { mode: 0o644 });

    // Dépendances : inchangées si package-lock.json l'est (cas le plus courant) — on recopie
    // celles en place, sans réseau ni plusieurs minutes de npm sur un Pi.
    const verrouNpm = 'server/package-lock.json';
    const lockNeuf = signature.fichiers.find(([c]) => c === verrouNpm)?.[1];
    let lockActuel = null;
    try { lockActuel = empreinte(readFileSync(join(code, verrouNpm))); } catch { /* première fois */ }
    const modulesActuels = join(code, 'server', 'node_modules');
    if (lockNeuf && lockNeuf === lockActuel && existsSync(modulesActuels)) {
      cpSync(modulesActuels, join(nouveau, 'server', 'node_modules'), { recursive: true, verbatimSymlinks: true });
    } else {
      journal('[maj] dépendances modifiées : npm ci (quelques minutes sur un Pi)…');
      installerDependances(join(nouveau, 'server'));
    }

    rmSync(ancien, { recursive: true, force: true });
    renameSync(code, ancien);
    renameSync(nouveau, code);
    journal(`[maj] ${String(installee).slice(0, 7)} → ${version.slice(0, 7)} installée, redémarrage de la box…`);

    // Un contrôle qui ne peut pas conclure (systemctl en panne…) vaut un échec : on revient.
    let tient = false;
    try { tient = await rev(service); } catch (e) { journal(`[maj] contrôle de la box impossible : ${e.message}`); }
    if (tient) {
      rmSync(ancien, { recursive: true, force: true });
      enregistrer({ version, serie: signature.serie });
      journal(`[maj] la box tourne en ${version.slice(0, 7)}.`);
      return { action: 'installee', version };
    }

    // Elle ne tient pas : retour à l'ancien code, et cette version n'est plus retentée.
    const refusee = `${code}.refusee`;
    rmSync(refusee, { recursive: true, force: true });
    renameSync(code, refusee);
    renameSync(ancien, code);
    red(service);
    enregistrer({ refusees: [...(etat.refusees || []), version].slice(-20) });
    journal(`[maj] la box ne démarre pas en ${version.slice(0, 7)} : retour en ${String(installee).slice(0, 7)} (code gardé dans ${refusee}).`);
    return { action: 'retour', version };
  } catch (e) {
    // Panne en cours de route : si l'échange a commencé sans aboutir, on remet l'ancien code.
    if (!existsSync(code) && existsSync(ancien)) { renameSync(ancien, code); red(service); }
    rmSync(nouveau, { recursive: true, force: true });
    return { action: 'erreur', raison: e.message };
  } finally {
    rmSync(verrou, { force: true });
  }
}

// ── En ligne de commande (le minuteur systemd) ─────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const central = (process.env.COMET_CENTRAL || '').replace(/\/+$/, '');
  const jeton = process.env.COMET_BOX_JETON || '';
  const cle = process.env.COMET_BOX_CLE_MAJ || '/etc/comet-box/cle-maj.pem';
  if (!central || !jeton) { console.error('[maj] COMET_CENTRAL et COMET_BOX_JETON sont requis (fichier /etc/comet-box/box.env).'); process.exit(1); }
  const clePublique = lireTexte(cle);
  if (!clePublique) {
    console.error(`[maj] pas de clé de vérification (${cle}) : mise à jour automatique impossible. Relancez l'installation pour la poser.`);
    process.exit(1);
  }
  const r = await mettreAJour({
    central, jeton, clePublique,
    code: process.env.COMET_BOX_CODE || join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
    etatDir: process.env.STATE_DIRECTORY || process.env.COMET_BOX_MAJ_ETAT || '/var/lib/comet-box-maj',
    service: process.env.COMET_BOX_SERVICE || 'comet-box',
    verifierSeulement: process.argv.includes('--verifier'),
  });
  if (r.action === 'erreur') console.error(`[maj] pas de mise à jour cette fois : ${r.raison}`);
  else if (!['installee', 'non-signee', 'refus', 'retour'].includes(r.action)) console.log(`[maj] ${r.action}${r.version ? ` (${r.version.slice(0, 7)})` : ''}`);
  // Un refus ou un retour arrière marque le service en échec : visible dans `systemctl status`.
  process.exit(r.action === 'refus' || r.action === 'retour' ? 2 : 0);
}
