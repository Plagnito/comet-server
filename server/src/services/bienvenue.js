// Message de bienvenue envoyé par le compte système à la création d'un compte.
//
// La langue vient du client (`langue` dans le corps de /auth/register : celle de son
// interface, choisie ou déduite du navigateur), à défaut de l'en-tête Accept-Language.
// Tout ce qui n'est pas reconnu retombe sur le français, la langue d'origine de Crymios.

const LANGUES = new Set(['fr', 'en']);

/** Langue du message : `fr` ou `en`. */
export function langueBienvenue(demandee, acceptLanguage) {
  const l = String(demandee || '').slice(0, 2).toLowerCase();
  if (LANGUES.has(l)) return l;
  // Accept-Language : « en-GB,en;q=0.9,fr;q=0.8 » — la première langue connue l'emporte,
  // dans l'ordre où le navigateur les donne (les poids q y sont déjà décroissants).
  for (const morceau of String(acceptLanguage || '').split(',')) {
    const code = morceau.trim().slice(0, 2).toLowerCase();
    if (LANGUES.has(code)) return code;
  }
  return 'fr';
}

/** { subject, body } du message de bienvenue, dans la langue donnée. */
export function messageBienvenue({ langue, displayName, email }) {
  if (langue === 'en') {
    return {
      subject: 'Welcome to Crymios',
      body:
        `Hello ${displayName},\n\n` +
        `Welcome to Crymios. Your address ${email} can only be used within the app.\n\n` +
        `Your messages between members are end-to-end encrypted: the server cannot read them.\n\n` +
        `The Crymios team`,
    };
  }
  return {
    subject: 'Bienvenue sur Crymios',
    body:
      `Bonjour ${displayName},\n\n` +
      `Bienvenue sur Crymios. Votre adresse ${email} est utilisable uniquement au sein de l'application.\n\n` +
      `Vos messages entre membres sont chiffrés de bout en bout : le serveur ne peut pas les lire.\n\n` +
      `L'équipe Crymios`,
  };
}
