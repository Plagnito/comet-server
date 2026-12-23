#!/usr/bin/env node
// Vérifie que chaque texte de l'interface passé à tr() a sa traduction anglaise.
//
//   node scripts/verifier-langues.mjs              rapport ; code 1 si une traduction est fausse
//                                                  (variables, balises, espaces) ou si un module
//                                                  du serveur ou de la box importe i18n.js
//   node scripts/verifier-langues.mjs --strict     code 1 aussi s'il manque une traduction
//   node scripts/verifier-langues.mjs --manquants f.json   écrit les textes sans traduction,
//                                                  groupés par fichier (pour traduire par lots)
//   node scripts/verifier-langues.mjs --cles f.json        écrit tous les textes utilisés
//
// Contrôles : traduction présente et non vide ; mêmes {variables} ; mêmes espaces en tête et
// en fin (« Bonjour » + nom + « ! » se recolle) ; mêmes retours à la ligne. Les clés de
// en.json qui ne servent plus sont signalées (pas bloquantes).
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ici = dirname(fileURLToPath(import.meta.url));
const SRC = join(ici, '..', 'src');
const EN = join(SRC, 'langues', 'en.json');
const tous = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  return statSync(p).isDirectory() ? tous(p) : /\.(jsx?)$/.test(n) ? [p] : [];
});

// tr("…") ou trd("…") avec une chaîne JSON littérale en premier argument.
const APPEL = /\btrd?\(\s*("(?:[^"\\]|\\.)*")/g;
const parFichier = new Map();
for (const f of tous(SRC)) {
  const s = readFileSync(f, 'utf8');
  const cles = [];
  for (const m of s.matchAll(APPEL)) cles.push(JSON.parse(m[1]));
  if (cles.length) parFichier.set(relative(SRC, f).replace(/\\/g, '/'), cles);
}
// Messages d'erreur du serveur : le client les passe à trServeur() avant de les afficher. Deux
// écritures : `error: …` dans une réponse, et le premier texte d'une erreur levée puis rendue.
// Un message ASSEMBLÉ (`Le serveur ${domaine} ne répond pas`) a pour clé le même texte où chaque
// partie variable devient {1}, {2}… : trServeur() le reconnaît à ses parties fixes.
const LEVEE = /\b(?:storageError\(\s*\d+\s*,|new (?:AppError|ErreurDistante|ErreurFederation|ErreurReseau|RefusDepot)\((?:\s*\d+\s*,)?|new Error\()\s*(?=['"`])/g;
// Jamais montrés à une personne : démarrage, protocole local, formats internes.
const INTERNES = /(?:^|\/)(?:config|db|annonce-locale|torrent|bencode|courrier-lent|updater)\.js$/;
const deChaine = (s) => s.replace(/\\(['"`\\])/g, '$1').replace(/\\n/g, '\n');
/** Le texte littéral qui commence en `i` (sur son délimiteur), en clé de traduction, et sa fin. */
function litteral(s, i) {
  const q = s[i];
  let cle = ''; let n = 0;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { cle += s[j] + s[j + 1]; j++; continue; }
    // `'Connexion impossible : ' + cause` : la suite est variable, comme dans un modèle.
    if (s[j] === q) return { cle: deChaine(cle) + (/^\s*\+/.test(s.slice(j + 1, j + 40)) ? `{${++n}}` : ''), fin: j + 1 };
    if (s[j] === '\n' && q !== '`') return null;
    if (q === '`' && s[j] === '$' && s[j + 1] === '{') {
      let p = 1; j += 2;
      for (; j < s.length && p; j++) p += s[j] === '{' ? 1 : s[j] === '}' ? -1 : 0;
      j--; cle += `{${++n}}`; continue;
    }
    cle += s[j];
  }
  return null;
}
/** Une phrase, pas un code ni un fragment : une majuscule, un espace, des mots hors variables. */
const phrase = (c) => /^[A-ZÀ-Þ«]/.test(c) && /\s/.test(c) && /[A-Za-zÀ-ÿ]{3}/.test(c.replace(/\{\d+\}/g, ''));
function messagesServeur(s) {
  const trouves = [];
  for (const m of s.matchAll(LEVEE)) { const l = litteral(s, m.index + m[0].length); if (l && phrase(l.cle)) trouves.push(l.cle); }
  // `error:` : tous les textes de l'expression, jusqu'à la fin de la ligne (`a ? 'x' : 'y'`).
  for (const m of s.matchAll(/\berror:\s*/g)) {
    let i = m.index + m[0].length; const direct = i;
    while (i < s.length && s[i] !== '\n' && s[i] !== '}') {
      if (!/['"`]/.test(s[i])) { i++; continue; }
      const l = litteral(s, i);
      if (!l) break;
      if (phrase(l.cle) || (i === direct && !/\{\d+\}/.test(l.cle) && !/^[a-z]+(?:_[a-z]+)+$/.test(l.cle) && /[A-Za-zÀ-ÿ]{2}/.test(l.cle))) trouves.push(l.cle);
      i = l.fin;
    }
  }
  return trouves;
}
const clesServeur = [];
for (const f of (function tous2(d) {
  return readdirSync(d).flatMap((n) => {
    if (n === 'node_modules' || n === 'test') return [];
    const p = join(d, n);
    return statSync(p).isDirectory() ? tous2(p) : /\.m?js$/.test(n) ? [p] : [];
  });
})(join(ici, '..', '..', 'server', 'src'))) {
  if (!INTERNES.test(f.replace(/\\/g, '/'))) clesServeur.push(...messagesServeur(readFileSync(f, 'utf8')));
}
if (clesServeur.length) parFichier.set('(serveur) messages d’erreur', [...new Set(clesServeur)]);
const utilisees = new Set([...parFichier.values()].flat());
const en = JSON.parse(readFileSync(EN, 'utf8'));

const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const bords = (s) => [s.match(/^\s*/)[0], s.match(/\s*$/)[0]];
const lignes = (s) => (s.match(/\n/g) || []).length;

const problemes = [];
const manquants = [];

// Le serveur et la box exécutent certains modules du client dans Node, sans Vite : ceux-là
// ne doivent pas atteindre i18n.js (qui importe un JSON et React). On suit leurs imports.
const SERVEUR = join(ici, '..', '..', 'server');
const tousServeur = (d) => readdirSync(d).flatMap((n) => {
  if (n === 'node_modules' || n === 'test') return [];
  const p = join(d, n);
  return statSync(p).isDirectory() ? tousServeur(p) : /\.(m?js)$/.test(n) ? [p] : [];
});
const partages = new Set();
for (const f of tousServeur(SERVEUR)) {
  for (const m of readFileSync(f, 'utf8').matchAll(/['"](?:\.\.\/)+client\/src\/([\w./-]+\.js)['"]/g)) partages.add(m[1]);
}
const vus = new Set();
const pile = [...partages];
while (pile.length) {
  const rel = pile.pop();
  if (vus.has(rel)) continue;
  vus.add(rel);
  let s;
  try { s = readFileSync(join(SRC, rel), 'utf8'); } catch { continue; }
  for (const m of s.matchAll(/(?:from|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const cible = relative(SRC, join(SRC, dirname(rel), m[1])).replace(/\\/g, '/');
    if (cible === 'i18n.js') problemes.push(`${rel} est exécuté par le serveur ou la box, il ne doit pas importer i18n.js`);
    else pile.push(cible);
  }
}
for (const cle of utilisees) {
  const v = en[cle];
  if (typeof v !== 'string' || !v.trim()) { manquants.push(cle); continue; }
  if (vars(cle) !== vars(v)) problemes.push(`variables différentes : ${JSON.stringify(cle)} → ${JSON.stringify(v)}`);
  const [a, b] = bords(cle); const [c, d] = bords(v);
  if (a !== c || b !== d) problemes.push(`espaces en tête/fin différents : ${JSON.stringify(cle)} → ${JSON.stringify(v)}`);
  if (lignes(cle) !== lignes(v)) problemes.push(`retours à la ligne différents : ${JSON.stringify(cle)}`);
}
const orphelines = Object.keys(en).filter((k) => !utilisees.has(k));

const iC = process.argv.indexOf('--cles');
if (iC > 0) writeFileSync(process.argv[iC + 1], JSON.stringify([...utilisees].sort(), null, 1));

const iM = process.argv.indexOf('--manquants');
if (iM > 0) {
  const vus = new Set();
  const groupes = [];
  for (const [f, cles] of parFichier) {
    const restantes = cles.filter((c) => manquants.includes(c) && !vus.has(c));
    restantes.forEach((c) => vus.add(c));
    if (restantes.length) groupes.push({ fichier: f, cles: restantes });
  }
  writeFileSync(process.argv[iM + 1], JSON.stringify(groupes, null, 1));
}

console.log(`${utilisees.size} textes dans ${parFichier.size} fichiers ; ${utilisees.size - manquants.length} traduits, ${manquants.length} manquants.`);
for (const p of problemes) console.log(`✗ ${p}`);
if (orphelines.length) console.log(`(info) ${orphelines.length} traduction(s) inutilisée(s) dans en.json.`);
// Une traduction manquante retombe sur le français : elle n'est bloquante qu'avec --strict.
const STRICT = process.argv.includes('--strict');
process.exit(problemes.length || (STRICT && manquants.length) ? 1 : 0);
