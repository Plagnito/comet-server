// Paramètres de dérivation du mot de passe (« KDF v2 ») — le serveur les GARDE, il ne
// les UTILISE jamais.
//
// POURQUOI. Jusqu'ici le même mot de passe servait à deux choses : s'authentifier (il
// partait tel quel dans POST /auth/login) ET dériver la clé qui enveloppe la clé privée
// E2EE, enveloppe stockée… sur ce serveur. Un serveur compromis, un journal de requêtes
// ou un intermédiaire qui termine le TLS voyait donc passer de quoi déballer la clé
// privée et lire tout le courrier « chiffré de bout en bout ».
//
// LE SCHÉMA v2, appliqué par chaque client (web, Android, …) :
//
//     maître      = PBKDF2-SHA256(mot de passe UTF-8, sel, itérations)      32 octets
//     authKey     = HKDF-SHA256(maître, sel « comet-kdf-v2 », info « comet/v2/auth »)
//     cléEnveloppe = HKDF-SHA256(maître, sel « comet-kdf-v2 », info « comet/v2/wrap »)
//
// Seule `authKey` (base64) part vers le serveur, qui la hache avec bcrypt comme il
// hachait le mot de passe. HKDF étant à sens unique, connaître `authKey` ne donne pas
// `cléEnveloppe`. Le serveur ne voit plus jamais le mot de passe.
//
// CE QUE ÇA NE RÈGLE PAS — à dire honnêtement :
//  • l'attaque HORS LIGNE par l'opérateur du serveur reste possible (il détient le
//    haché et l'enveloppe) ; elle coûte une dérivation PBKDF2 complète par essai, d'où
//    le plancher d'itérations ci-dessous. Seul un PAKE asymétrique (OPAQUE) l'empêcherait ;
//  • un serveur ACTIVEMENT malveillant qui sert le client WEB peut lui servir un code
//    qui renvoie le mot de passe. La protection est réelle pour les clients installés
//    (Android, bureau empaqueté), qui épinglent aussi la v2 contre un retour en arrière.
import { createHmac } from 'node:crypto';
import { AppError } from './errors.js';
import { JWT_SECRET } from '../config.js';

export const KDF_VERSION = 2;
export const KDF_ALG = 'PBKDF2-SHA256';
// Plancher OWASP 2023 pour PBKDF2-HMAC-SHA256. Les clients refusent eux aussi moins :
// un serveur ne doit pas pouvoir AFFAIBLIR la dérivation d'un client en lui servant
// des paramètres au rabais.
export const KDF_MIN_ITER = 600_000;
export const KDF_MAX_ITER = 10_000_000;

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const octetsB64 = (s) => (typeof s === 'string' && B64.test(s) ? Buffer.from(s, 'base64').length : -1);

const invalide = (quoi) => new AppError(`Paramètres de dérivation invalides : ${quoi}.`, { status: 400, code: 'kdf_invalid' });

/** Valide puis normalise un objet KDF v2 venu d'un client. Rend la forme canonique. */
export function validerKdf(kdf) {
  if (!kdf || typeof kdf !== 'object' || Array.isArray(kdf)) throw invalide('objet attendu');
  if (kdf.v !== KDF_VERSION) throw invalide('version');
  if (kdf.alg !== KDF_ALG) throw invalide('algorithme');
  if (!Number.isInteger(kdf.iter) || kdf.iter < KDF_MIN_ITER || kdf.iter > KDF_MAX_ITER) throw invalide('itérations');
  const n = octetsB64(kdf.salt);
  if (n < 16 || n > 64) throw invalide('sel');
  return { v: KDF_VERSION, alg: KDF_ALG, iter: kdf.iter, salt: kdf.salt };
}

/** La clé d'authentification v2 : exactement 32 octets en base64 (44 caractères). */
export function validerAuthKey(authKey) {
  if (typeof authKey !== 'string' || authKey.length !== 44 || octetsB64(authKey) !== 32) {
    throw new AppError('Clé d\'authentification invalide.', { status: 400, code: 'auth_key_invalid' });
  }
  return authKey;
}

/**
 * Une enveloppe de clé privée doit correspondre au schéma du compte : v2 (`{v:2,iv,data}`,
 * scellée par la clé dérivée HKDF) pour un compte v2, v1 (`{salt,iv,data}`) sinon.
 * Accepter un mélange rendrait le compte indéchiffrable à la connexion suivante.
 */
export function verifierEnveloppe(enveloppe, kdfActif) {
  let e;
  try { e = JSON.parse(enveloppe); } catch { e = null; }
  const v2 = !!e && e.v === 2 && typeof e.iv === 'string' && typeof e.data === 'string';
  // Compte ancien : l'enveloppe reste opaque pour le serveur, comme elle l'a toujours été
  // — on refuse seulement ce qui est reconnaissablement une enveloppe v2, que le client
  // ancien ne saurait pas ouvrir. Compte v2 : seule une enveloppe v2 convient.
  if (kdfActif ? !v2 : v2) {
    throw new AppError('Enveloppe de clé privée incompatible avec le mode de connexion du compte.', { status: 400, code: 'envelope_mismatch' });
  }
}

/** L'enveloppe porte-t-elle la graine X-Wing du compte (docs/post-quantique.md) ? */
export function enveloppePorteGrainePQ(enveloppe) {
  try { const e = JSON.parse(enveloppe); return !!e?.pq && typeof e.pq.iv === 'string' && typeof e.pq.data === 'string'; } catch { return false; }
}

/**
 * Un compte qui a publié une clé X-Wing ne doit pas recevoir une enveloppe qui l'a perdue
 * (appareil ancien qui re-scelle seulement la clé RSA) : ce qui lui a été chiffré deviendrait
 * illisible sur tous ses appareils. On refuse, et l'appareil ancien doit être mis à jour.
 */
export function garderGrainePQ(user, enveloppe) {
  if (user?.pq_public_key && !enveloppePorteGrainePQ(enveloppe)) {
    throw new AppError('Cet appareil ne connaît pas encore la clé post-quantique du compte : mettez l’application à jour avant de changer le mot de passe.', { status: 400, code: 'pq_manquant' });
  }
}

export const lireKdf = (user) => {
  if (!user?.kdf) return null;
  try { return validerKdf(JSON.parse(user.kdf)); } catch { return null; }
};

/**
 * Paramètres rendus AVANT la connexion, pour une adresse donnée.
 *
 * Une adresse inconnue reçoit une réponse déterministe et plausible, tirée d'un HMAC
 * secret : même réponse à chaque demande, et rien qui la distingue d'un vrai compte
 * — sinon cette route deviendrait un annuaire. Pendant la migration, une moitié des
 * adresses inconnues paraît « ancienne » (null), l'autre « v2 » avec un sel stable, comme
 * le mélange réel des comptes.
 */
export function kdfAvantConnexion(email, user) {
  if (user && !user.distant_domaine && !user.is_box && user.password_set !== 0) return lireKdf(user);
  const h = createHmac('sha256', JWT_SECRET).update(`comet-prelogin\n${email}`).digest();
  if ((h[0] & 1) === 0) return null;
  return { v: KDF_VERSION, alg: KDF_ALG, iter: KDF_MIN_ITER, salt: h.subarray(1, 17).toString('base64') };
}
