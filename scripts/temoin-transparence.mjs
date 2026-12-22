#!/usr/bin/env node
// =============================================================================
//  Témoin du journal de transparence des clés (docs/transparence-cles.md)
// -----------------------------------------------------------------------------
//  À lancer chez soi, chez un ami, sur une autre instance — n'importe où SAUF sur le
//  serveur surveillé, régulièrement (une tâche planifiée toutes les heures suffit) :
//
//    node scripts/temoin-transparence.mjs https://crymios.exemple [--etat fichier.json] [--complet]
//
//  À chaque passage il :
//   1. lit la tête du journal et vérifie sa signature (clé d'identité du serveur) ;
//   2. vérifie qu'elle PROLONGE la dernière tête vue (preuve de cohérence RFC 9162) ;
//   3. avec --complet, recopie toutes les entrées et recalcule la racine lui-même.
//
//  Si le serveur a réécrit son passé ou rétréci son journal, le témoin s'arrête avec le
//  code 2 et affiche les DEUX têtes signées : ensemble, elles sont la preuve publique que
//  le serveur a menti, que n'importe qui peut revérifier. Le code 1 signale une panne
//  (serveur injoignable, réponse illisible) : rien n'est conclu.
//  Aucun compte n'est nécessaire : tête, entrées et preuves de cohérence sont publiques.
//
//  Revérifier une preuve d'ÉQUIVOQUE copiée depuis une application Crymios (lot 2 : deux
//  têtes signées par le même serveur qui ne se prolongent pas) :
//
//    node scripts/temoin-transparence.mjs --preuve preuve.json [https://serveur]
//
//  Deux têtes de même taille et de racines différentes se suffisent à elles-mêmes. Pour deux
//  tailles différentes, le serveur est interrogé : il doit prouver que la plus petite est un
//  préfixe de la plus grande, et il ne le peut pas s'il a montré deux journaux.
// =============================================================================

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import { racine, hacheFeuille, verifierCoherence, texteTete } from '../client/src/transparence.js';

const args = process.argv.slice(2);
const serveur = args.find((a) => /^https?:\/\//.test(a))?.replace(/\/+$/, '');
const option = (nom) => { const i = args.indexOf(nom); return i >= 0 ? args[i + 1] : null; };
const complet = args.includes('--complet');
const fichierPreuve = option('--preuve');
if (!serveur && !fichierPreuve) {
  console.error('Usage : node scripts/temoin-transparence.mjs https://serveur [--etat fichier.json] [--complet]');
  process.exit(1);
}
const fichierEtat = option('--etat') || (serveur ? `temoin-${new URL(serveur).host.replace(/[^a-z0-9.-]/gi, '_')}.json` : null);

const panne = (m) => { console.error(`Panne : ${m}`); process.exit(1); };
const mensonge = (m, preuves) => {
  console.error(`\nLE SERVEUR A MENTI : ${m}\n`);
  console.error('Preuves (têtes signées par le serveur lui-même) :');
  console.error(JSON.stringify(preuves, null, 2));
  process.exit(2);
};

async function lire(chemin) {
  let r;
  try { r = await fetch(`${serveur}/api/transparence${chemin}`, { headers: { accept: 'application/json' } }); }
  catch (e) { panne(`${serveur} injoignable (${e.message}).`); }
  if (!r.ok) panne(`${chemin} a répondu ${r.status}.`);
  try { return await r.json(); } catch { panne(`${chemin} : réponse illisible.`); }
}

function signatureValide(t) {
  try {
    const cle = createPublicKey({ key: Buffer.from(t.cleServeur, 'base64'), format: 'der', type: 'spki' });
    if (cle.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, Buffer.from(texteTete(t), 'utf8'), cle, Buffer.from(t.signature, 'base64'));
  } catch { return false; }
}

if (fichierPreuve) {
  let p;
  try { p = JSON.parse(readFileSync(fichierPreuve, 'utf8')); } catch { panne(`${fichierPreuve} illisible.`); }
  const [a, b] = Array.isArray(p?.tetes) ? p.tetes : [];
  const forme = (t) => t && Number.isInteger(t.taille) && /^[0-9a-f]{64}$/.test(String(t.racine)) && typeof t.signature === 'string';
  if (p?.type !== 'crymios-equivoque-v1' || !forme(a) || !forme(b)) panne('ce fichier n’est pas une preuve d’équivoque Crymios.');
  if (a.cleServeur !== b.cleServeur || a.cleServeur !== p.cleServeur) panne('les deux têtes ne sont pas signées par la même clé : rien n’est prouvé.');
  if (!signatureValide(a) || !signatureValide(b)) panne('une des deux têtes n’est pas signée par cette clé : rien n’est prouvé.');
  const preuves = { cleServeur: p.cleServeur, tetes: [a, b] };
  if (a.taille === b.taille) {
    if (a.racine !== b.racine) mensonge('deux journaux de même taille et de contenus différents, signés par la même clé.', preuves);
    console.log('Pas d’équivoque : les deux têtes sont identiques.');
    process.exit(0);
  }
  if (!serveur) panne('tailles différentes : indiquez l’adresse du serveur pour lui demander la preuve de cohérence.');
  const [petite, grande] = a.taille < b.taille ? [a, b] : [b, a];
  let r;
  try { r = await fetch(`${serveur}/api/transparence/coherence?de=${petite.taille}&a=${grande.taille}`, { headers: { accept: 'application/json' } }); }
  catch (e) { panne(`${serveur} injoignable (${e.message}).`); }
  if (r.status === 400) mensonge(`le serveur a signé une tête de ${grande.taille} entrées mais refuse aujourd’hui de la relier à son journal : il l’a raccourci.`, preuves);
  if (!r.ok) panne(`/coherence a répondu ${r.status}.`);
  const { preuve } = await r.json().catch(() => ({}));
  const ok = Array.isArray(preuve) && await verifierCoherence({
    ancienneTaille: petite.taille, nouvelleTaille: grande.taille, ancienneRacine: petite.racine, nouvelleRacine: grande.racine, preuve,
  }).catch(() => false);
  if (!ok) mensonge('la plus petite tête n’est pas un préfixe de la plus grande : le serveur a montré deux journaux.', { ...preuves, preuve });
  console.log(`Pas d’équivoque : la tête de ${petite.taille} entrées est bien un préfixe de celle de ${grande.taille}.`);
  process.exit(0);
}

let avant = null;
try { avant = JSON.parse(readFileSync(fichierEtat, 'utf8')); } catch { /* premier passage */ }

const tete = await lire('/tete');
if (!Number.isInteger(tete.taille) || !/^[0-9a-f]{64}$/.test(String(tete.racine))) panne('tête illisible.');
if (!tete.signature || !tete.cleServeur) panne('la tête n’est pas signée (identité du serveur illisible) : rien ne peut être prouvé.');
if (!signatureValide(tete)) mensonge('la tête porte une signature fausse.', { tete });

if (avant) {
  if (avant.cleServeur !== tete.cleServeur) {
    // Une rotation d'identité est légitime ; elle ne change rien à la cohérence, qui suit.
    console.warn(`Note : la clé d'identité du serveur a changé depuis le ${avant.vuLe}.`);
  }
  if (tete.taille < avant.taille) mensonge(`le journal a rétréci (${avant.taille} → ${tete.taille}).`, { avant: avant.tete, apres: tete });
  if (tete.taille === avant.taille && tete.racine !== avant.racine) mensonge('même taille, racine différente : le journal a été réécrit.', { avant: avant.tete, apres: tete });
  if (tete.taille > avant.taille) {
    const { preuve } = await lire(`/coherence?de=${avant.taille}&a=${tete.taille}`);
    const ok = Array.isArray(preuve) && await verifierCoherence({
      ancienneTaille: avant.taille, nouvelleTaille: tete.taille, ancienneRacine: avant.racine, nouvelleRacine: tete.racine, preuve,
    }).catch(() => false);
    if (!ok) mensonge('la nouvelle tête ne prolonge pas l’ancienne : des entrées passées ont changé.', { avant: avant.tete, apres: tete, preuve });
  }
}

if (complet) {
  const haches = [];
  for (let debut = 0; debut < tete.taille; debut += 1000) {
    const { entrees } = await lire(`/entrees?debut=${debut}&fin=${Math.min(debut + 1000, tete.taille)}`);
    for (const e of entrees) {
      if (e.i !== haches.length) panne(`entrée ${haches.length} manquante.`);
      haches.push(await hacheFeuille(e.contenu));
    }
  }
  if (haches.length !== tete.taille) panne(`${haches.length} entrées reçues pour une tête de ${tete.taille}.`);
  if (await racine(haches) !== tete.racine) mensonge('les entrées publiées ne donnent pas la racine signée.', { tete });
}

const etat = { serveur, taille: tete.taille, racine: tete.racine, cleServeur: tete.cleServeur, vuLe: new Date().toISOString(), tete };
writeFileSync(`${fichierEtat}.tmp`, JSON.stringify(etat, null, 2));
renameSync(`${fichierEtat}.tmp`, fichierEtat);
console.log(`OK : ${serveur} — ${tete.taille} entrée(s), racine ${tete.racine.slice(0, 16)}…${avant ? `, prolonge la tête vue le ${avant.vuLe}` : ' (première visite)'}${complet ? ', racine recalculée' : ''}.`);
