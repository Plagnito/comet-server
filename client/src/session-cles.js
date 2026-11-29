// Ce qu'il faut pour DÉVERROUILLER la clé privée après une connexion, quel qu'en soit le
// chemin (mot de passe, second facteur, compte externe).
//
// Pourquoi ce fichier existe : depuis la connexion protégée (KDF v2, 21/11/2026), la clé
// privée d'un compte migré est scellée par une clé DÉRIVÉE du mot de passe, avec les
// paramètres `kdf` du compte. Le retour de connexion par compte externe ne gardait que trois champs de
// la réponse du serveur et jetait `kdf` : l'appareil croyait le compte encore « ancien »,
// tentait l'ancien déverrouillage sur une enveloppe v2, et affichait « mot de passe
// incorrect » à quelqu'un qui tapait le bon. Le serveur, lui, envoyait bien `kdf`.

/** La réponse d'une connexion par compte externe, telle que l'application doit la garder : `kdf` compris. */
export const chargeConnexion = (d) => ({
  token: d.token,
  user: d.user,
  encPrivateKey: d.encPrivateKey || null,
  kdf: d.kdf ?? null,
});

/** Une enveloppe de clé privée au format v2 (`{v:2, iv, data}`) ? */
export function estEnveloppeV2(enveloppe) {
  try { return JSON.parse(enveloppe)?.v === 2; } catch { return false; }
}

/**
 * Les paramètres de dérivation à utiliser pour déverrouiller. Si la réponse n'en porte pas
 * alors que l'enveloppe est en v2 (un chemin qui les aurait perdus), on les redemande au
 * serveur (`lireMe` = GET /auth/me) plutôt que de tenter l'ancien déverrouillage, voué à
 * l'échec. Rend null pour un compte réellement ancien.
 */
export async function kdfPourDeverrouiller(r, lireMe) {
  if (r?.kdf) return r.kdf;
  if (r?.encPrivateKey && estEnveloppeV2(r.encPrivateKey)) {
    const me = await lireMe();
    if (me?.kdf) return me.kdf;
  }
  return null;
}
