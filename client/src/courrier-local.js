// Remise directe (docs/remise-directe.md) — la copie du courrier gardée sur cet appareil.
//
// Avec la remise directe, le serveur efface un message dès que les appareils du compte
// l'ont confirmé. L'app de bureau est l'un de ces appareils, et l'ordre ne se discute pas :
//
//   1. demander au serveur ce qui attend CET appareil (`/appareils/elements`) — une lecture
//      qui ne marque rien lu et ne détruit rien ;
//   2. sceller chaque élément pour la clé publique du compte : le dossier du PC ne contient
//      jamais rien de lisible, même le courrier qui était arrivé en clair ;
//   3. l'écrire, le RELIRE, comparer l'empreinte, puis le ROUVRIR avec la clé privée ;
//   4. seulement alors, accuser réception — c'est l'accusé qui déclenche l'effacement.
//
// Ce qui n'est PAS gardé : un message éphémère (son expéditeur a voulu qu'il disparaisse ;
// il reste sur le serveur sous sa propre échéance), et, pendant au plus un jour, un courrier
// du dehors dont une pièce jointe est encore en route. Ni l'un ni l'autre n'est accusé.
// Rien de déchiffré ne repart vers le serveur (loi E2EE-COMPUTE).
import { api, getToken } from './api.js';
import { encryptMessage, decryptMessage, normalizeEmail } from './crypto.js';
import { tr } from './i18n.js';

export const FORMAT = 'crymios-local/1';
const te = new TextEncoder();
const td = new TextDecoder();
const ATTENTE_PIECE_MS = 24 * 3600_000; // au-delà, on garde le message sans la pièce manquante

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const empreinte = async (octets) => hex(await crypto.subtle.digest('SHA-256', octets));
const b64 = (octets) => { let s = ''; const u = new Uint8Array(octets); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

/** Dossier du compte : une empreinte, pour que l'adresse ne se lise pas sur le disque. */
export async function dossierCompte(email) {
  return (await empreinte(te.encode(`crymios-local|${normalizeEmail(email)}`))).slice(0, 32);
}
export const nomFichier = (itemId) => `m-${itemId}.cryl`;
const idDuNom = (nom) => { const m = /^m-(\d+)\.cryl$/.exec(nom); return m ? Number(m[1]) : null; };

/** Les octets du fichier d'un élément, scellé pour la clé publique du compte. */
export async function sceller(element, adresse, publicKey) {
  const enc = await encryptMessage({ format: FORMAT, element }, { [adresse]: publicKey });
  const cle = enc.keys[adresse];
  if (!cle) throw new Error(tr("Clé publique du compte introuvable."));
  // Pas d'adresse dans l'en-tête : le fichier seul ne dit pas à qui il appartient.
  return te.encode(JSON.stringify({ format: FORMAT, iv: enc.iv, cle, chiffre: enc.ciphertext }));
}

/** Ouvre un fichier (octets) avec la clé privée du compte. */
export async function ouvrir(octets, privateKey) {
  const f = JSON.parse(td.decode(octets));
  if (f.format !== FORMAT) throw new Error(tr("Format de copie locale inconnu."));
  const contenu = await decryptMessage(f.chiffre, f.iv, f.cle, privateKey);
  if (contenu.format !== FORMAT || !contenu.element || !Number.isSafeInteger(contenu.element.itemId)) throw new Error(tr("Copie locale illisible."));
  return contenu.element;
}

// ── Le cache des copies déchiffrées, par compte ─────────────────────────────────────
// Relire et rouvrir chaque fichier à chaque affichage de liste coûterait une opération RSA
// par message : on garde ce qui a été ouvert, et toute écriture tient le cache à jour.
const caches = new Map(); // compte → Map(itemId → élément)
export const signaler = () => globalThis.window?.dispatchEvent?.(new CustomEvent('crymios:courrier-local'));
export const pontLocal = () => globalThis.window?.cometDesktop?.courrierLocal;

/** Écrit un élément, le relit, le rouvre. Lève si la copie n'est pas EXACTEMENT celle envoyée. */
export async function ecrireVerifie({ pont, compte, element, adresse, publicKey, privateKey }) {
  const octets = await sceller(element, adresse, publicKey);
  const attendu = await empreinte(octets);
  const nom = nomFichier(element.itemId);
  const ecrit = await pont.ecrire(compte, nom, octets);
  if (ecrit.sha256 !== attendu) throw new Error(tr("la copie relue sur le disque ne correspond pas"));
  // Relire ET ouvrir : un fichier intègre mais illisible avec cette clé privée ne vaut rien.
  const relu = await ouvrir(await pont.lire(compte, nom), privateKey);
  if (relu.itemId !== element.itemId) throw new Error(tr("la copie relue n’est pas celle qui a été écrite"));
  caches.get(compte)?.set(relu.itemId, relu);
  return relu;
}

async function telechargerPiece(itemId, index) {
  const r = await fetch(`/api/mail/${itemId}/attachment/${index}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!r.ok) throw new Error(tr("pièce jointe {index} : {status}", { index, status: r.status }));
  return r.arrayBuffer();
}

// Les pièces du courrier venu du dehors vivent sur le serveur, qui va tout effacer : elles
// partent dans la copie. Une pièce « attendue » arrivera plus tard (on attend avec elle,
// au plus un jour) ; les autres états n'arriveront jamais et restent visibles comme tels.
async function piecesDe(it, telecharger, maintenant) {
  const out = [];
  const recuLe = Date.parse(`${String(it.recuLe || '').replace(' ', 'T')}Z`);
  const attendreEncore = !Number.isFinite(recuLe) || maintenant - recuLe < ATTENTE_PIECE_MS;
  for (const p of it.attachments || []) {
    if (p.etat === 'attendue' && attendreEncore) return null;
    if (p.etat !== 'presente') { out.push({ ...p, disponible: false, etat: p.etat === 'attendue' ? 'absente' : p.etat }); continue; }
    const octets = await telecharger(it.itemId, p.index);
    out.push({ ...p, size: octets.byteLength, disponible: true, donnees: b64(octets) });
  }
  return out;
}

/**
 * Relève ce qui attend cet appareil, le garde sur le disque, puis accuse réception.
 * Rend un bilan ; ne lève que si rien n'a pu commencer. Une écriture qui échoue arrête
 * le passage SANS accuser ce qui n'a pas été vérifié : ce qui reste attend le suivant.
 * Dépendances injectables pour les tests (pont de bureau, réseau, horloge).
 */
export async function relever({
  email, publicKey, privateKey, pont = pontLocal(), reseau = api, telecharger = telechargerPiece,
  maintenant = Date.now(), limite = 20,
}) {
  if (!pont) throw new Error(tr("Garder le courrier sur cet appareil demande l’application de bureau."));
  if (!privateKey || !publicKey) throw new Error(tr("Déverrouillez d’abord votre courrier."));
  const compte = await dossierCompte(email);
  const adresse = normalizeEmail(email);
  const { cle, nom } = await pont.identite();
  // Se présenter à chaque passage : idempotent côté serveur, et c'est ce qui tient « vu à »
  // à jour (un appareil muet 30 jours ne retient plus les purges).
  await reseau.post('/appareils', { cle, nom, plateforme: 'bureau' });

  const bilan = { gardes: 0, enAttente: 0, ephemeres: 0, erreur: null };
  let apres = 0;
  for (;;) {
    let p;
    try { p = await reseau.get(`/appareils/elements?cle=${encodeURIComponent(cle)}&apres=${apres}&limite=${limite}`); } catch (e) { bilan.erreur = e.message; break; }
    const accuses = [...(p.disparus || [])];
    let arret = false;
    for (const it of p.items) {
      if (it.isEphemeral) { bilan.ephemeres++; continue; }
      let element = it;
      if (!it.isEncrypted && (it.attachments || []).length) {
        let pieces;
        try { pieces = await piecesDe(it, telecharger, maintenant); } catch { pieces = null; }
        if (!pieces) { bilan.enAttente++; continue; }
        element = { ...it, attachments: pieces };
      }
      try {
        await ecrireVerifie({ pont, compte, element, adresse, publicKey, privateKey });
        accuses.push(it.itemId);
      } catch (e) {
        bilan.erreur = tr("Copie sur ce PC interrompue : {v1}. Le serveur garde ce message.", { v1: e.message || e });
        arret = true;
        break;
      }
    }
    if (accuses.length) {
      try {
        await reseau.post('/appareils/recu', { cle, items: accuses });
        bilan.gardes += accuses.length - (p.disparus || []).length;
      } catch (e) {
        // Rien de perdu : les copies sont sur le disque, le serveur garde les siennes et
        // les redonnera au prochain passage (réécrire le même fichier est sans effet).
        bilan.erreur = tr("Accusé de réception non envoyé : {v1}.", { v1: e.message || e });
        arret = true;
      }
    }
    if (bilan.gardes) signaler();
    const vus = [...p.items.map((i) => i.itemId), ...(p.disparus || [])];
    if (arret || !p.reste || !vus.length) break;
    apres = Math.max(...vus);
  }
  return bilan;
}

/** Toute la copie locale du compte (éléments ouverts), du plus récent au plus ancien. */
export async function lireCourrierLocal({ email, privateKey, pont = pontLocal() }) {
  if (!pont || !privateKey) return [];
  const compte = await dossierCompte(email);
  if (!caches.has(compte)) caches.set(compte, new Map());
  const cache = caches.get(compte);
  const noms = await pont.lister(compte);
  const presents = new Set();
  for (const nom of noms) {
    const id = idDuNom(nom);
    if (id == null) continue;
    presents.add(id);
    if (cache.has(id)) continue;
    try { cache.set(id, await ouvrir(await pont.lire(compte, nom), privateKey)); } catch { /* illisible : ignoré, jamais effacé */ }
  }
  for (const id of [...cache.keys()]) if (!presents.has(id)) cache.delete(id);
  return [...cache.values()].sort((a, b) => String(b.sentAt).localeCompare(String(a.sentAt)));
}

/** Change le dossier, le « lu » ou l'épingle d'une copie locale (réécrite, vérifiée). */
export async function modifierLocal({ email, publicKey, privateKey, itemId, changements, pont = pontLocal() }) {
  const compte = await dossierCompte(email);
  const actuel = caches.get(compte)?.get(itemId) || await ouvrir(await pont.lire(compte, nomFichier(itemId)), privateKey);
  const permis = {};
  for (const k of ['folder', 'isRead', 'isStarred']) if (k in changements) permis[k] = changements[k];
  const relu = await ecrireVerifie({ pont, compte, element: { ...actuel, ...permis }, adresse: normalizeEmail(email), publicKey, privateKey });
  signaler();
  return relu;
}

/**
 * Supprime une copie locale, comme le serveur : d'abord la corbeille, puis, depuis la
 * corbeille, pour de bon. Rend `'corbeille'` ou `'efface'`.
 */
export async function supprimerLocal({ email, publicKey, privateKey, itemId, pont = pontLocal() }) {
  const compte = await dossierCompte(email);
  const actuel = caches.get(compte)?.get(itemId) || await ouvrir(await pont.lire(compte, nomFichier(itemId)), privateKey);
  if (actuel.folder !== 'trash') {
    await modifierLocal({ email, publicKey, privateKey, itemId, changements: { folder: 'trash' }, pont });
    return 'corbeille';
  }
  await pont.supprimer(compte, nomFichier(itemId));
  caches.get(compte)?.delete(itemId);
  signaler();
  return 'efface';
}

/** Pour les tests : oublie les copies déchiffrées gardées en mémoire. */
export const viderCache = () => caches.clear();
