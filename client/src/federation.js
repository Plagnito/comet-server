// Fédération — ce que l'APPAREIL vérifie et retient des autres serveurs Comet.
//
// Notre serveur nous relaie la clé de Dominique (serveur-b.fr) avec une attestation signée
// par serveur-b.fr, et la clé de serveur-b.fr. On vérifie l'attestation, puis on retient la
// clé de serveur-b.fr sur cet appareil (premier contact). Ensuite, si notre propre serveur
// présentait une AUTRE clé pour serveur-b.fr — sans rotation signée par l'ancienne —
// l'envoi est refusé : il faudrait soit une rotation légitime, soit une substitution.
import { verifierEnregistrementCle, verifierEnregistrementCleV2, suivreRotationsServeur } from './crypto.js';
import { tr } from './i18n.js';

const CLE_SERVEURS = 'comet.fed.serveurs';   // domaine → clé Ed25519 retenue
const CLE_VERIFIES = 'comet.fed.verifies';   // « adresse|clé » → date de vérification

const lire = (k) => { try { return JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch { return {}; } };
const ecrire = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage indisponible */ } };

/**
 * @param {object[]} destinataires  entrées de /users/recipients portant `federe`
 * @returns {Promise<{ erreurs: string[], avertissements: string[] }>}
 */
export async function verifierDestinatairesFederes(destinataires) {
  const erreurs = []; const avertissements = [];
  const serveurs = lire(CLE_SERVEURS);
  for (const r of destinataires) {
    const f = r.federe;
    const domaine = String(f.domaine || '').toLowerCase(); // sous une autre casse, un serveur connu passerait pour un premier contact
    // Le domaine annoncé doit être celui de l'adresse : sinon un serveur quelconque pourrait attester
    // une clé à lui pour l'adresse d'un autre.
    if (!domaine || !String(r.email || '').toLowerCase().endsWith(`@${domaine}`)) {
      erreurs.push(tr("{email} : attestation de clé incomplète.", { email: r.email })); continue;
    }
    const cleServeur = f.serveur?.cle;
    if (!cleServeur || !f.enregistrement || f.enregistrement.cle !== r.publicKey || f.enregistrement.adresse !== r.email) {
      erreurs.push(tr("{email} : attestation de clé incomplète.", { email: r.email })); continue;
    }
    const retenue = serveurs[domaine];
    if (retenue && retenue !== cleServeur) {
      // Toutes les rotations connues de notre serveur, plus la dernière au format d'origine
      // (sans `nouvelle`) : l'appareil remonte lui-même de sa clé retenue à la clé actuelle.
      const etapes = [...(f.serveur.rotations || [])];
      if (f.serveur.rotation) etapes.push({ ...f.serveur.rotation, nouvelle: cleServeur });
      const n = await suivreRotationsServeur(domaine, retenue, cleServeur, etapes);
      if (n > 0) {
        avertissements.push(n > 1
          ? tr("Le serveur {domaine} a changé {n} fois de clé depuis votre dernier échange (chaque changement signé par la clé précédente).", { domaine, n })
          : tr("Le serveur {domaine} a changé de clé (rotation signée par l'ancienne).", { domaine }));
      } else {
        erreurs.push(tr("La clé du serveur {domaine} n'est plus celle que cet appareil connaît, sans preuve de rotation. Envoi bloqué : vérifiez auprès de votre administrateur.", { domaine }));
        continue;
      }
    }
    if (!(await verifierEnregistrementCle(f.enregistrement, cleServeur))) {
      erreurs.push(tr("{email} : la clé n'est pas attestée par {domaine}. Envoi bloqué.", { email: r.email, domaine })); continue;
    }
    // Clé de signature (attestation v2) : notre serveur ne la relaie que vérifiée. Présente
    // mais fausse ici, c'est lui qui l'a altérée en route. verifierClesDestinataires s'appuie
    // ensuite sur elle pour contrôler le certificat de la clé de chiffrement.
    if (f.enregistrement.signature2 !== undefined && !(await verifierEnregistrementCleV2(f.enregistrement, cleServeur))) {
      erreurs.push(tr("{email} : la clé d'identité n'est pas attestée par {domaine}. Envoi bloqué.", { email: r.email, domaine })); continue;
    }
    serveurs[domaine] = cleServeur;
    if (f.cleChangeeLe && !estVerifie(r.email, r.publicKey)) {
      avertissements.push(tr("La clé de {email} a changé ({v2}). Comparez votre numéro de sécurité avant d'écrire quelque chose de sensible.", { email: r.email, v2: new Date(f.cleChangeeLe + 'Z').toLocaleString() }));
    }
  }
  ecrire(CLE_SERVEURS, serveurs);
  return { erreurs, avertissements };
}

// Clés de SIGNATURE retenues sur cet appareil, par adresse (docs/signature-auteur.md §4) :
// la première clé vue avec un message valide, puis plus aucune autre sans accord explicite.
const CLE_SIGNATURES = 'comet.signatures.retenues';
export const cleSignatureRetenue = (adresse) => lire(CLE_SIGNATURES)[String(adresse || '').toLowerCase()] || null;
export function retenirCleSignature(adresse, cle, { remplacer = false } = {}) {
  if (!adresse || !cle) return;
  const t = lire(CLE_SIGNATURES);
  const k = String(adresse).toLowerCase();
  if (t[k] && !remplacer) return;
  t[k] = cle;
  ecrire(CLE_SIGNATURES, t);
}

// Adresses dont cet appareil a déjà vu la clé de chiffrement CERTIFIÉE par l'identité
// (docs/confidentialite-persistante.md §2) : si le certificat disparaît ensuite, c'est
// suspect, et l'envoi demande confirmation.
const CLE_CERTIFIEES = 'comet.cles.certifiees';
export const estCertifiee = (adresse) => !!lire(CLE_CERTIFIEES)[String(adresse || '').toLowerCase()];
export function marquerCertifiee(adresse) {
  if (!adresse) return;
  const t = lire(CLE_CERTIFIEES);
  const k = String(adresse).toLowerCase();
  if (t[k]) return;
  t[k] = new Date().toISOString();
  ecrire(CLE_CERTIFIEES, t);
}

// Adresses pour qui cet appareil a déjà chiffré avec une clé post-quantique (X-Wing)
// certifiée : si elle disparaît ensuite, l'envoi le dit avant de repartir en RSA seul.
const CLE_PQ_VUES = 'comet.cles.pq.vues';
export const aClePQVue = (adresse) => !!lire(CLE_PQ_VUES)[String(adresse || '').toLowerCase()];
export function marquerClePQVue(adresse) {
  if (!adresse) return;
  const t = lire(CLE_PQ_VUES);
  const k = String(adresse).toLowerCase();
  if (t[k]) return;
  t[k] = new Date().toISOString();
  ecrire(CLE_PQ_VUES, t);
}

export const estVerifie = (adresse, cle) => !!lire(CLE_VERIFIES)[`${String(adresse).toLowerCase()}|${cle}`];
export function marquerVerifie(adresse, cle, oui = true) {
  const v = lire(CLE_VERIFIES);
  const k = `${String(adresse).toLowerCase()}|${cle}`;
  if (oui) v[k] = new Date().toISOString(); else delete v[k];
  ecrire(CLE_VERIFIES, v);
}
