// Archivage du courrier sur clé USB (docs/archive-usb.md) — la logique, côté page.
//
// Le courrier ancien part sur une clé que l'utilisateur a désignée, puis le serveur oublie sa
// copie. L'ordre est la garantie, et il ne se discute pas :
//
//   1. lire une page du courrier à archiver (le chiffré tel qu'il est stocké ; le courrier
//      venu du dehors en clair, avec ses pièces jointes) ;
//   2. tout mettre dans un LOT, chiffré pour la clé publique du compte : la clé USB ne
//      contient jamais rien de lisible, même le courrier qui était arrivé en clair ;
//   3. écrire le lot sur la clé, le RELIRE, comparer l'empreinte, puis le DÉCHIFFRER pour
//      s'assurer qu'il s'ouvre avec la clé privée de l'appareil ;
//   4. seulement alors, demander au serveur d'oublier ces éléments-là.
//
// Un élément dont une pièce jointe n'est pas encore arrivée reste sur le serveur : on ne
// l'archive pas à moitié. Rien de déchiffré ne repart vers le serveur (loi E2EE-COMPUTE).
import { api, getToken } from './api.js';
import { encryptMessage, decryptMessage, normalizeEmail, verifierContenu } from './crypto.js';
import { tr } from './i18n.js';

export const FORMAT = 'crymios-archive/1';
export const DELAIS = [7, 30, 90, 365];
export const DELAI_DEFAUT = 30;
const te = new TextEncoder();
const td = new TextDecoder();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const empreinte = async (octets) => hex(await crypto.subtle.digest('SHA-256', octets));

/** Dossier du compte sur la clé : une empreinte, pour que l'adresse ne s'y lise pas en clair. */
export async function dossierCompte(email) {
  return (await empreinte(te.encode(`crymios-archive|${normalizeEmail(email)}`))).slice(0, 32);
}

const b64 = (octets) => { let s = ''; const u = new Uint8Array(octets); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

/** Nom d'un lot : trié dans l'ordre d'écriture, unique même pour deux lots dans la même seconde. */
export function nomLot(date = new Date(), suffixe = Math.random().toString(36).slice(2, 8)) {
  return `lot-${date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${suffixe}.crya`;
}

/** Les octets du fichier d'un lot. `cles` : { adresse → clé publique } (le compte lui-même). */
export async function fabriquerLot(enregistrements, cles) {
  const enc = await encryptMessage({ format: FORMAT, enregistrements }, cles);
  const cle = Object.values(enc.keys)[0];
  if (!cle) throw new Error(tr("Clé publique du compte introuvable."));
  // Pas d'adresse dans l'en-tête : qui trouve la clé ne doit pas apprendre à qui elle est.
  return te.encode(JSON.stringify({ format: FORMAT, iv: enc.iv, cle, chiffre: enc.ciphertext }));
}

/** Ouvre un lot (octets du fichier) avec la clé privée du compte. */
export async function ouvrirLot(octets, privateKey) {
  const f = JSON.parse(td.decode(octets));
  if (f.format !== FORMAT) throw new Error(tr("Format d’archive inconnu."));
  const contenu = await decryptMessage(f.chiffre, f.iv, f.cle, privateKey);
  if (contenu.format !== FORMAT || !Array.isArray(contenu.enregistrements)) throw new Error(tr("Lot illisible."));
  return contenu.enregistrements;
}

// Pièces jointes du courrier venu du dehors : seules les « presente » se téléchargent ; une
// « attendue » arrivera plus tard (l'élément attend avec elle) ; les autres n'arriveront jamais.
async function piecesDe(item, telecharger) {
  const out = [];
  for (const p of item.pieces || []) {
    if (p.etat === 'attendue') return null;
    if (p.etat !== 'presente') { out.push({ nom: p.nom, type: p.type, taille: p.taille, absente: p.etat }); continue; }
    const octets = await telecharger(item.itemId, p.index);
    out.push({ nom: p.nom, type: p.type, taille: octets.byteLength, donnees: b64(octets) });
  }
  return out;
}

async function telechargerPiece(itemId, index) {
  const r = await fetch(`/api/mail/${itemId}/attachment/${index}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!r.ok) throw new Error(tr("pièce jointe {index} : {status}", { index, status: r.status }));
  return r.arrayBuffer();
}

/**
 * Archive tout ce qui dépasse `jours` sur la clé `racine`. Rend un bilan ; ne lève que si
 * rien n'a pu commencer. Un lot qui échoue arrête le passage : ce qui reste attend le suivant.
 * Dépendances injectables pour les tests (pont de bureau, réseau).
 */
export async function archiver({
  racine, email, publicKey, privateKey, jours = DELAI_DEFAUT, surProgres,
  pont = globalThis.window?.cometDesktop?.archive, reseau = api, telecharger = telechargerPiece,
  limite = 25,
}) {
  if (!pont) throw new Error(tr("L’archivage sur clé USB demande l’application de bureau."));
  if (!privateKey || !publicKey) throw new Error(tr("Déverrouillez d’abord votre courrier."));
  const compte = await dossierCompte(email);
  const adresse = normalizeEmail(email);
  const bilan = { archives: 0, octets: 0, lots: 0, enAttente: 0, refuses: 0, erreur: null };
  let apres = 0;
  for (;;) {
    let p;
    try { p = await reseau.get(`/archive/page?jours=${jours}&apres=${apres}&limite=${limite}`); } catch (e) { bilan.erreur = e.message; break; }
    if (!p.items.length) break;
    const enregistrements = [];
    for (const it of p.items) {
      if (it.chiffre) { enregistrements.push(it); continue; }
      let pieces;
      try { pieces = await piecesDe(it, telecharger); } catch { pieces = null; }
      if (!pieces) { bilan.enAttente++; continue; }
      const { pieces: _meta, ...reste } = it;
      enregistrements.push({ ...reste, pieces });
    }
    if (enregistrements.length) {
      try {
        const octets = await fabriquerLot(enregistrements, { [adresse]: publicKey });
        const attendu = await empreinte(octets);
        const nom = nomLot();
        const ecrit = await pont.ecrire(racine, compte, nom, octets);
        if (ecrit.sha256 !== attendu) throw new Error(tr("la copie relue sur la clé ne correspond pas"));
        // Relire ET ouvrir : un fichier intègre mais illisible avec cette clé privée ne vaut rien.
        const relus = await ouvrirLot(await pont.lire(racine, compte, nom), privateKey);
        const ids = relus.map((e) => e.itemId);
        if (ids.length !== enregistrements.length || !enregistrements.every((e, i) => e.itemId === ids[i])) throw new Error(tr("le lot relu ne contient pas ce qui a été écrit"));
        const o = await reseau.post('/archive/oublier', { itemIds: ids, jours });
        bilan.archives += o.oublies; bilan.refuses += o.refuses; bilan.octets += octets.byteLength; bilan.lots++;
        surProgres?.({ ...bilan });
      } catch (e) {
        bilan.erreur = tr("Archivage interrompu : {v1}. Rien n’a été effacé du serveur pour ce lot.", { v1: e.message || e });
        break;
      }
    }
    if (!p.suite) break;
    apres = p.suite;
  }
  return bilan;
}

/** Relit toute l'archive d'un compte sur une clé, déchiffrée sur l'appareil. */
export async function lireArchive({ racine, email, privateKey, pont = globalThis.window?.cometDesktop?.archive }) {
  const compte = await dossierCompte(email);
  const messages = [];
  let illisibles = 0;
  for (const nom of await pont.lister(racine, compte)) {
    if (!nom.endsWith('.crya')) continue;
    let enregistrements;
    try { enregistrements = await ouvrirLot(await pont.lire(racine, compte, nom), privateKey); } catch { illisibles++; continue; }
    for (const e of enregistrements) {
      if (!e.chiffre) { messages.push({ ...e, attachments: (e.pieces || []).map((p) => ({ filename: p.nom })) }); continue; }
      try {
        const v = await verifierContenu(await decryptMessage(e.ciphertext, e.iv, e.encKey, privateKey));
        messages.push({
          itemId: e.itemId, folder: e.folder, sentAt: e.sentAt, from: e.from, to: e.to, cc: e.cc,
          subject: v.objet.subject, body: v.objet.body, attachments: v.objet.attachments,
          signature: v.statut === 'valide' ? `ed25519 ${v.cle}` : null,
        });
      } catch { illisibles++; }
    }
  }
  messages.sort((a, b) => String(b.sentAt).localeCompare(String(a.sentAt)));
  return { messages, illisibles };
}
