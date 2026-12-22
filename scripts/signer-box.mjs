// Signe le code de la box maison à la version du dépôt (voir server/box/maj-signee.js).
//
//   node scripts/signer-box.mjs [--cle <fichier.pem>] [--sortie <fichier.json>] [--publier]
//
// Calcule la liste des fichiers de la box (services/contenu-box.js, la même que celle du
// central) avec leur empreinte, la signe avec la clé de publication et revérifie la signature
// avec la clé publique du dépôt (desktop/cle-mises-a-jour.pem) : une clé secrète qui ne lui
// correspond pas arrête tout, sinon chaque box refuserait la mise à jour.
//
// Version = le commit (`git rev-parse HEAD`), série = l'heure du commit (`git log -1 %ct`) :
// une box refuse toute série inférieure ou égale à la sienne (pas de retour arrière).
//
// --publier dépose `<commit>.json` sur la branche `box-signatures` du dépôt (API GitHub,
// variables GH_TOKEN et GITHUB_REPOSITORY), où le central le lit pour le relayer à ses box.
//
// Clé secrète : variable COMET_UPDATE_SIGNING_KEY (contenu PEM), ou --cle <fichier>.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signerManifeste, verifierManifeste } from '../server/box/maj-signee.js';
import { listeSignable } from '../server/src/services/contenu-box.js';

const racine = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (nom) => { const i = args.indexOf(nom); return i >= 0 ? args[i + 1] : null; };
const arreter = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };
const git = (...a) => execFileSync('git', a, { cwd: racine, encoding: 'utf8' }).trim();

const clePrivee = option('--cle') ? fs.readFileSync(option('--cle'), 'utf8') : (process.env.COMET_UPDATE_SIGNING_KEY || '');
if (!clePrivee.includes('PRIVATE KEY')) arreter('aucune clé de signature (COMET_UPDATE_SIGNING_KEY ou --cle).');
const clePublique = fs.readFileSync(option('--cle-publique') || path.join(racine, 'desktop', 'cle-mises-a-jour.pem'), 'utf8');

// Un arbre modifié ne correspond à aucun commit : sa signature ne servirait à aucune box.
if (git('status', '--porcelain', '--untracked-files=no')) arreter('l\'arbre de travail diffère du commit : rien n\'est signé.');
const version = git('rev-parse', 'HEAD');
const serie = Number(git('log', '-1', '--format=%ct'));

const manifeste = signerManifeste({ version, serie, fichiers: listeSignable(racine) }, clePrivee);
const verdict = verifierManifeste(manifeste, clePublique);
if (!verdict.ok) arreter(`la clé secrète ne correspond pas à la clé publique du dépôt (${verdict.raison}).`);
const texte = `${JSON.stringify(manifeste)}\n`;
console.log(`✓ box ${version.slice(0, 7)} signée (série ${serie}, ${manifeste.fichiers.length} fichiers)`);

if (option('--sortie')) {
  fs.writeFileSync(option('--sortie'), texte);
  console.log(`✓ écrite dans ${option('--sortie')}`);
}

if (args.includes('--publier')) {
  const jeton = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const depot = process.env.GITHUB_REPOSITORY;
  const branche = process.env.COMET_BOX_SIGNATURES_BRANCHE || 'box-signatures';
  if (!jeton || !depot) arreter('--publier demande GH_TOKEN et GITHUB_REPOSITORY.');
  const api = async (methode, route, corps) => {
    const r = await fetch(`https://api.github.com/repos/${depot}/${route}`, {
      method: methode,
      headers: { Authorization: `Bearer ${jeton}`, Accept: 'application/vnd.github+json', 'User-Agent': 'comet-signer-box' },
      body: corps ? JSON.stringify(corps) : undefined,
    });
    const json = r.status === 204 ? null : await r.json().catch(() => null);
    return { status: r.status, json };
  };
  const contenu = Buffer.from(texte).toString('base64');
  const message = `Signature de la box ${version.slice(0, 7)}`;
  const ref = await api('GET', `git/ref/heads/${branche}`);
  if (ref.status === 404) {
    // Première signature : la branche naît orpheline, sans rien du code (juste les signatures).
    const arbre = await api('POST', 'git/trees', { tree: [{ path: `${version}.json`, mode: '100644', type: 'blob', content: texte }] });
    const commit = await api('POST', 'git/commits', { message, tree: arbre.json?.sha, parents: [] });
    const cree = await api('POST', 'git/refs', { ref: `refs/heads/${branche}`, sha: commit.json?.sha });
    if (cree.status !== 201) arreter(`création de la branche ${branche} impossible (${cree.status}).`);
  } else {
    const existe = await api('GET', `contents/${version}.json?ref=${branche}`);
    const r = await api('PUT', `contents/${version}.json`, {
      message, content: contenu, branch: branche, ...(existe.status === 200 ? { sha: existe.json?.sha } : {}),
    });
    if (![200, 201].includes(r.status)) arreter(`dépôt de la signature refusé (${r.status}) : ${r.json?.message || ''}`);
  }
  console.log(`✓ publiée sur la branche ${branche}`);
}
