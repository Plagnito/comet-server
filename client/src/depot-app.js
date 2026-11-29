// Dépôt opaque dans l'application (box maison, étape 3, livraison 3).
//
// Trois gestes, tous sur l'appareil :
//
//   1. ÉMETTRE (propriétaire d'une box). Quand j'écris à UNE personne, ma box me prépare une
//      paire de boîtes pour elle (`depot:preparer`, par le canal chiffré) ; je signe le
//      descripteur avec mon identité et je le glisse DANS le contenu chiffré et signé du
//      message. Le serveur ne le voit pas passer.
//   2. RETENIR (correspondant). En lisant un message dont la signature d'auteur est
//      confirmée, l'appareil vérifie le descripteur avec CETTE identité-là et le garde.
//   3. DÉPOSER (correspondant, à l'envoi suivant). Le message est scellé pour la box du
//      destinataire et déposé chez ses relais ; le serveur ne le remet pas une seconde fois
//      (`deposes`). Si le relais de la box est fermé (box retirée ou remplacée), le
//      descripteur est oublié et le message part comme avant.
//
// Seulement entre deux personnes : un descripteur est un droit d'écrire, il ne se montre
// pas aux autres lecteurs d'un message de groupe. Et seulement pour un envoi immédiat, sans
// autodestruction, adresse d'envoi particulière ni fichier volumineux : ce que la box sait
// recevoir aujourd'hui. Les pièces jointes ordinaires passent : chiffrées de bout en bout,
// elles vont au secours du serveur pour chaque destinataire servi par dépôt
// (adressesParDepot), comme pour un destinataire hors ligne, et s'y effacent une fois
// récupérées.

import { requeteBox, etatCanalBox } from './boxcanal-app.js';
import { signerDescripteur, verifierDescripteur, deposerPour } from './depot.js';
import { carnetInvite, descripteurInvite } from './invite-app.js';

const CLE_EMIS = 'comet.depots.emis';
const CLE_RECUS = (moi) => `comet.depots.recus:${String(moi || '').toLowerCase()}`;
const JOUR = 86_400_000;
/** Un descripteur émis resservit tant qu'il lui reste au moins ce délai. */
const MARGE_REEMISSION = 30 * JOUR;

const lire = (cle) => { try { return JSON.parse(localStorage.getItem(cle) || '{}') || {}; } catch { return {}; } };
const ecrire = (cle, v) => { try { localStorage.setItem(cle, JSON.stringify(v)); } catch { /* stockage plein ou interdit */ } };
const min = (x) => String(x || '').trim().toLowerCase();

// ── 1. Émettre ──────────────────────────────────────────────────────────────
/**
 * Le descripteur à glisser dans un message pour `pour`, ou null (pas de box, canal fermé,
 * dépôt désactivé sur la box…). Ne lève jamais : un envoi ne doit pas échouer pour ça.
 */
export async function descripteurAEmettre({ pour, identite, moi = null, maintenant = Date.now() }) {
  const adresse = min(pour);
  if (!adresse || !identite?.privee) return null;
  const cleBox = etatCanalBox()?.box?.cleCanal || null;
  // Pas de box à soi, mais une invitation acceptée sur cet appareil (étape 4) : les boîtes sont
  // chez le proche, et c'est la clé de CET appareil que le descripteur porte.
  if (!cleBox && moi && carnetInvite(moi)) return descripteurInvite({ pour: adresse, identite, moi, maintenant });
  const emis = lire(CLE_EMIS);
  const deja = emis[adresse];
  if (deja && cleBox && deja.cle === cleBox && Date.parse(deja.expire) - maintenant > MARGE_REEMISSION) return deja;
  try {
    const r = await requeteBox('depot:preparer', { pour: adresse });
    if (!r?.ok || !r.depots) return null;
    const d = await signerDescripteur({ identite, pour: r.pour, cle: r.cle, depots: r.depots, maintenant: new Date(maintenant) });
    emis[adresse] = d;
    ecrire(CLE_EMIS, emis);
    return d;
  } catch {
    return null;
  }
}

/**
 * RENOUVELER les droits d'un correspondant (un droit a fuité). La box remplace d'un bloc les
 * droits de ses deux boîtes ; l'appareil signe le nouveau descripteur, qui partira dans le
 * prochain message écrit à cette personne. D'ici là, elle n'a plus de droit valide : son
 * appareil l'oublie au premier refus, et ses messages passent par le serveur.
 */
export async function renouvelerDepot({ pour, identite, maintenant = Date.now() }) {
  const adresse = min(pour);
  const r = await requeteBox('depot:renouveler', { pour: adresse });
  const d = await signerDescripteur({ identite, pour: r.pour, cle: r.cle, depots: r.depots, maintenant: new Date(maintenant) });
  const emis = lire(CLE_EMIS);
  emis[adresse] = d;
  ecrire(CLE_EMIS, emis);
  return d;
}

/** Les correspondants qui ont un droit de dépôt chez la box : [{ adresse, creeLe, renouveleLe }]. */
export async function listeDepots() {
  return (await requeteBox('depot:liste')).correspondants || [];
}

// ── 2. Retenir ──────────────────────────────────────────────────────────────
/**
 * À la lecture d'un message. `niveau` vient de etatSignature : seul un message dont l'auteur
 * est confirmé (« signe ») peut nous donner un droit de dépôt, et le descripteur doit être
 * signé par la MÊME identité que le message. Rend true si le descripteur est retenu.
 */
export async function retenirDescripteur({ de, descripteur, niveau, cleAuteur, mesAdresses, maintenant = new Date() }) {
  if (!descripteur || niveau !== 'signe' || !cleAuteur || !de) return false;
  const moi = (mesAdresses || []).map(min).find((a) => a === min(descripteur.pour));
  if (!moi) return false;
  const v = await verifierDescripteur(descripteur, { identitePublique: cleAuteur, moi, maintenant });
  if (!v.ok) return false;
  const cle = CLE_RECUS(moi);
  const recus = lire(cle);
  const actuel = recus[min(de)];
  // Le plus récent gagne : un message ancien relu ne remet pas un descripteur périmé.
  if (actuel && Date.parse(actuel.emis) >= Date.parse(descripteur.emis)) return false;
  recus[min(de)] = descripteur;
  ecrire(cle, recus);
  return true;
}

/** Le descripteur valide que `adresse` nous a donné, ou null. */
export function descripteurRecu(adresse, moi, maintenant = Date.now()) {
  const d = lire(CLE_RECUS(moi))[min(adresse)];
  return d && Date.parse(d.expire) > maintenant ? d : null;
}

function oublierDescripteur(adresse, moi) {
  const cle = CLE_RECUS(moi);
  const recus = lire(cle);
  delete recus[min(adresse)];
  ecrire(cle, recus);
}

// ── 3. Déposer ──────────────────────────────────────────────────────────────
/**
 * Prépare la partie « dépôt » d'un envoi (Compose), sans rien envoyer : quels destinataires
 * recevront par dépôt, et l'enveloppe commune. Rend null si personne n'est concerné.
 */
/** Les destinataires qui recevront par dépôt chez leur box (ils nous ont donné un droit). */
export function adressesParDepot({ moi, destinataires }) {
  return destinataires.filter((r) => !r.federe && min(r.email) !== min(moi) && descripteurRecu(r.email, moi)).map((r) => min(r.email));
}

export function planDepot({ moi, nom, cleRsa, cleSignature, destinataires, a, cc, simple, parent = null }) {
  if (!simple) return null;
  const pour = adressesParDepot({ moi, destinataires });
  if (!pour.length) return null;
  return {
    id: `comet:${crypto.randomUUID()}@${min(moi).split('@')[1]}`,
    pour,
    de: { adresse: min(moi), nom: nom || min(moi), cle: cleRsa, ...(cleSignature ? { cleSignature } : {}) },
    a: a.map(min), cc: cc.map(min),
    // Réponse : le numéro du message d'origine sur le central, que la box a recopié tel quel.
    ...(Number.isSafeInteger(Number(parent)) && Number(parent) > 0 ? { parent: Number(parent) } : {}),
  };
}

/**
 * Juste avant le POST /mail (outbox.js) : dépose pour chaque destinataire du plan, et rend
 * la charge à envoyer au serveur, avec `deposes` = ceux qui ont reçu par dépôt. Un nouvel
 * essai après une coupure redépose sous un autre numéro d'objet : la box reconnaît le
 * message à son identifiant (`plan.id`) et ne l'écrit qu'une fois.
 */
export async function appliquerDepots(payload, { fetchImpl } = {}) {
  const { depot: plan, ...reste } = payload || {};
  if (!plan?.pour?.length) return reste;
  const moi = plan.de.adresse;
  const deposes = [];
  for (const adresse of plan.pour) {
    const descripteur = descripteurRecu(adresse, moi);
    const cle = payload.keys?.[adresse] ?? Object.entries(payload.keys || {}).find(([k]) => min(k) === adresse)?.[1];
    if (!descripteur || !cle) continue;
    const enveloppe = {
      v: 1, id: plan.id, enReponseA: null, ...(plan.parent ? { parent: plan.parent } : {}), de: plan.de, a: plan.a, cc: plan.cc,
      envoyeLe: new Date().toISOString(),
      chiffre: { ciphertext: payload.ciphertext, iv: payload.iv },
      cles: { [adresse]: cle },
    };
    const r = await deposerPour({ descripteur, enveloppe, ...(fetchImpl ? { fetchImpl } : {}) });
    if (r.ferme) { oublierDescripteur(adresse, moi); continue; }
    // Aucun relais n'a accepté, et l'un a répondu « introuvable » : le droit a été renouvelé
    // (ou la boîte fermée). Le garder ferait échouer chaque envoi ; le nouveau viendra avec
    // le prochain message de cette personne.
    if (!r.ok && r.resultats.some((x) => x.statut === 404)) { oublierDescripteur(adresse, moi); continue; }
    if (r.ok) deposes.push(adresse);
  }
  return deposes.length ? { ...reste, deposes } : reste;
}
