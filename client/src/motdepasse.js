import { tr } from './i18n.js';
// Politique de mot de passe, appliquée SUR L'APPAREIL.
//
// Avec la connexion protégée (KDF v2, cf. crypto.js), le serveur ne voit plus jamais le
// mot de passe : il ne peut donc plus refuser un mot de passe faible. Le contrôle est
// fait ici, avec la MÊME règle que server/src/util/password.js (10 caractères minimum,
// score zxcvbn ≥ 2, en pénalisant l'adresse et le nom). Un client modifié pourrait
// l'ignorer ; il n'affaiblirait que son propre compte.
//
// zxcvbn (et son dictionnaire, ~800 ko) n'est chargé qu'au moment d'en avoir besoin :
// création de compte, premier mot de passe, réinitialisation — jamais à l'ouverture.
export const MIN_LEN = 10;
export const MIN_SCORE = 2;

export async function verifierForceMotDePasse(motDePasse, indices = []) {
  const pw = String(motDePasse || '');
  if (pw.length < MIN_LEN) throw new Error(tr("Mot de passe : {MIN_LEN} caractères minimum", { MIN_LEN }));
  const { default: zxcvbn } = await import('zxcvbn');
  const { score } = zxcvbn(pw, indices.filter(Boolean).map((x) => String(x)));
  if (score < MIN_SCORE) {
    throw new Error(tr("Mot de passe trop faible (trop courant ou prévisible). Variez les caractères et évitez les mots, noms et dates évidents."));
  }
}
