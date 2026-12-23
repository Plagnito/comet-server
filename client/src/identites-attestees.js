// L'identité de signature d'une personne, telle que son propre serveur l'atteste. Sert à croire ce
// qu'elle signe (partages de fichiers, invitations d'agenda) sans croire le serveur de cet appareil.
import { verifierCertificat } from './crypto.js';
import { api } from './api.js';
import { verifierDestinatairesFederes } from './federation.js';

/** Ce que notre serveur dit d'un autre concerne-t-il bien le serveur de cette adresse ? */
export const duBonServeur = (d) => !!d?.federe?.domaine && String(d.email || '').toLowerCase().endsWith(`@${String(d.federe.domaine).toLowerCase()}`);

/**
 * Les identités attestées de ces adresses, par leur serveur : adresse → clé de signature.
 * `distantes` (vrai, ou une fonction de l'adresse) : ces personnes sont d'un autre serveur, dont l'attestation est alors exigée (le nôtre
 * pourrait sinon présenter une identité à lui comme celle d'un de ses membres).
 */
export async function identitesAttestees(adresses, { distantes = false } = {}) {
  const trouvees = new Map();
  const exigee = typeof distantes === 'function' ? distantes : () => distantes;
  for (let i = 0; i < adresses.length; i += 5) {
    await Promise.all(adresses.slice(i, i + 5).map(async (adresse) => {
      // Une adresse à la fois : le serveur peut la rendre sous un autre nom du même compte.
      const d = await api.get(`/users/recipients?emails=${encodeURIComponent(adresse)}`).then((r) => r.recipients?.[0], () => null);
      if (!d || (exigee(adresse) && !duBonServeur(d))) return;
      if (d.federe && String(d.email).toLowerCase() !== String(adresse).toLowerCase()) return; // bien attestée, mais quelqu'un d'autre
      let cle = d.signPublicKey; let certificat = d.certificat;
      if (d.federe) {
        if ((await verifierDestinatairesFederes([d])).erreurs.length) return;
        // `signature2` est la signature de l'AUTRE serveur sur cette identité : sans elle, le nôtre
        // pourrait y glisser la sienne. Présente, elle vient d'être vérifiée.
        if (typeof d.federe.enregistrement?.signature2 !== 'string') return;
        cle = d.federe.enregistrement.cleSignature; certificat = d.federe.enregistrement.certificat;
      }
      // L'identité doit avoir signé la clé de chiffrement de la même personne.
      if (cle && await verifierCertificat(cle, d.publicKey, certificat)) trouvees.set(adresse, cle);
    }));
  }
  return trouvees;
}
