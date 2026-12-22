// L'app Android et les passkeys : quelles applications ce serveur reconnaît.
//
// Dans un navigateur, une passkey signe l'ORIGINE de la page (https://crymios.exemple). Dans une
// application Android, il n'y a pas de page : le système signe à la place l'empreinte du certificat
// qui a signé l'application (« android:apk-key-hash:… »). Deux choses en découlent :
//
//  - le téléphone n'accepte de proposer la passkey d'un domaine qu'à une application que CE domaine
//    déclare : c'est /.well-known/assetlinks.json (Digital Asset Links), servi ici ;
//  - la vérification WebAuthn doit admettre cette origine-là, EN PLUS de l'adresse du serveur. Un
//    navigateur ne peut pas l'écrire : il met toujours l'adresse de la page. Rien ne change pour lui.
//
//   COMET_ANDROID_APPS  applications reconnues, « paquet=EMPREINTE_SHA256 » séparées par des virgules.
//                       Absent ou vide : l'app officielle. Réglé : cette liste la REMPLACE (y remettre
//                       l'app officielle pour garder les deux). « non » : aucune application.
//
// L'empreinte d'un certificat est publique : elle se lit sur n'importe quel APK (apksigner verify
// --print-certs). La donner par défaut permet à l'app officielle de servir un serveur auto-hébergé
// sans que son administrateur ait rien à régler.
const OFFICIELLE = Object.freeze({
  paquet: 'com.plagnito.crymios',
  empreinte: '7e8ca8c336b1d1515dac12bde3a6ee153e0a60ae795f8f55807564ee61a55a93',
});
const PAQUET = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i;

const dejaSignalees = new Set();
function lire(entree) {
  const [paquet = '', empreinte = '', ...reste] = entree.split('=').map((s) => s.trim());
  const hexa = empreinte.replace(/:/g, '').toLowerCase();
  if (!reste.length && PAQUET.test(paquet) && /^[0-9a-f]{64}$/.test(hexa)) return { paquet, empreinte: hexa };
  // Une entrée mal écrite ne donne aucun droit, et ne se tait pas (une seule fois par entrée).
  if (!dejaSignalees.has(entree)) {
    dejaSignalees.add(entree);
    console.warn(`[passkeys] COMET_ANDROID_APPS : entrée ignorée « ${entree} » (attendu : paquet=EMPREINTE_SHA256).`);
  }
  return null;
}

/** Les applications Android reconnues : [{ paquet, empreinte }], empreinte en hexadécimal nu. */
export function applicationsAndroid() {
  const reglage = String(process.env.COMET_ANDROID_APPS || '').trim();
  if (!reglage) return [OFFICIELLE];
  if (reglage.toLowerCase() === 'non') return [];
  return reglage.split(',').map((s) => s.trim()).filter(Boolean).map(lire).filter(Boolean);
}

/** Leurs origines WebAuthn, telles que le système Android les signe. */
export const originesAndroid = () => [...new Set(applicationsAndroid()
  .map((a) => `android:apk-key-hash:${Buffer.from(a.empreinte, 'hex').toString('base64url')}`))];

/**
 * GET /.well-known/assetlinks.json. Public, sans redirection, en application/json : le gestionnaire
 * de passkeys du téléphone (ou le serveur de son éditeur) refuse le lien autrement.
 */
export function servirAssetLinks(req, res) {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(applicationsAndroid().map((a) => ({
    relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
    target: {
      namespace: 'android_app',
      package_name: a.paquet,
      sha256_cert_fingerprints: [a.empreinte.toUpperCase().match(/../g).join(':')],
    },
  })));
}
