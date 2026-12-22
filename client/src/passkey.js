// Passkeys côté navigateur (et app de bureau : Electron charge le serveur, Windows Hello
// répond comme dans Chrome). Étape 1 : la passkey est un SECOND FACTEUR, à la place du code
// à 6 chiffres. Elle ne déverrouille pas le courrier : le mot de passe le fait toujours.
import { startRegistration, startAuthentication, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { api } from './api.js';
import { tr } from './i18n.js';

export const passkeysPossibles = () => {
  try { return browserSupportsWebAuthn(); } catch { return false; }
};

/** Crée une passkey à partir des options du serveur ; rend la réponse à lui renvoyer. */
export const creerPasskey = (options) => startRegistration({ optionsJSON: options });

/** Utilise une passkey existante ; rend la réponse à renvoyer au serveur. */
export const utiliserPasskey = (options) => startAuthentication({ optionsJSON: options });

/** Preuve par passkey avant un changement sensible : à envoyer en `currentPasskey`. */
export async function preuvePasskey() {
  const { options } = await api.post('/auth/passkeys/options-preuve');
  return utiliserPasskey(options);
}

/** Une phrase pour un échec de passkey (annulation, appareil déjà inscrit…). */
export function messagePasskey(err) {
  const nom = err?.name || err?.cause?.name;
  if (nom === 'NotAllowedError' || err?.code === 'ERROR_CEREMONY_ABORTED') {
    return tr("La passkey n’a pas été utilisée : la demande a été annulée ou a pris trop de temps.");
  }
  if (nom === 'InvalidStateError' || err?.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return tr("Cet appareil a déjà une passkey pour ce compte.");
  }
  if (nom === 'SecurityError') return tr("Les passkeys ne sont pas utilisables à cette adresse.");
  return err?.message || tr("La passkey n’a pas pu être utilisée.");
}
