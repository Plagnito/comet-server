import { createContext, useContext, useEffect, useState } from 'react';
import { api, getToken, setToken } from './api.js';
import { utiliserPasskey } from './passkey.js';
import {
  generateKeyPair, exportPublicKey, wrapPrivateKey, unwrapPrivateKey, normalizeEmail,
  nouveauKdf, kdfAcceptable, deriverCles, envelopperClePriveeV2, deballerClePriveeV2,
  creerIdentiteSignature, ouvrirIdentiteSignature, certifierCle, verifierCertificat,
} from './crypto.js';
import { verifierForceMotDePasse } from './motdepasse.js';
import { chargeConnexion, kdfPourDeverrouiller } from './session-cles.js';
import { variantes } from './domaines.js';

const AuthCtx = createContext(null);
export const useAuth = () => useContext(AuthCtx);

const PRIV_CACHE = 'comet.privkey';

// Épinglage de la connexion protégée (KDF v2), par adresse et par navigateur. Une fois
// qu'un compte s'est connecté en v2 ici, on refuse qu'un serveur lui repropose l'ancien
// mode — qui lui ferait envoyer le mot de passe lui-même. Ne protège pas d'un serveur
// qui servirait un autre code client : c'est la limite de tout chiffrement servi par le web.
const EPINGLE_KDF = 'comet.kdf-v2:';
const epinglerKdf = (email) => { try { localStorage.setItem(EPINGLE_KDF + normalizeEmail(email), '1'); } catch { /* stockage indisponible */ } };
// Sous l'une ou l'autre écriture maison (@crymios.mail = @comet.mail) : un compte d'avant, épinglé
// sous @comet.mail, reste protégé quand on tape son nom nu ou son adresse @crymios.mail.
const kdfEpingle = (email) => { try { return variantes(normalizeEmail(email)).some((v) => localStorage.getItem(EPINGLE_KDF + v) === '1'); } catch { return false; } };

const MSG_MDP_INCORRECT = 'Mot de passe incorrect. Saisissez le mot de passe Crymios qui chiffre votre courrier.';

/**
 * Paramètres de dérivation du compte, demandés avant la connexion. `null` = ancien mode
 * (le mot de passe part au serveur, une dernière fois, puis le compte est migré).
 */
async function parametresConnexion(email) {
  let kdf = null;
  try {
    kdf = (await api.post('/auth/prelogin', { email: normalizeEmail(email) }))?.kdf ?? null;
  } catch (e) {
    // Serveur antérieur à cette route : ancien mode. Toute autre erreur remonte.
    if (e?.status !== 404) throw e;
  }
  if (kdf && !kdfAcceptable(kdf)) {
    throw new Error('Paramètres de connexion refusés : ils affaibliraient la protection de votre mot de passe.');
  }
  if (!kdf && kdfEpingle(email)) {
    throw new Error('Ce serveur propose l’ancienne connexion à un compte déjà protégé : elle lui enverrait votre mot de passe. Connexion refusée par sécurité.');
  }
  return kdf;
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [privateKey, setPrivateKey] = useState(null);
  // Paramètres KDF v2 du compte connecté (null = ancien mode). Servent à transformer un
  // mot de passe ressaisi en preuve (2FA, réinitialisation) sans l'envoyer.
  const [kdfCompte, setKdfCompte] = useState(null);
  // Identité de signature de l'auteur (docs/signature-auteur.md) : ouverte dès que la clé
  // privée est déverrouillée, créée et publiée si le compte n'en a pas encore. Sans elle,
  // les messages partent non signés — jamais bloqués.
  const [signIdentity, setSignIdentity] = useState(null);
  // Compte TOUT JUSTE créé (par adresse, ou premier mot de passe Comet après Atlas) : l'écran
  // « Protégez votre compte » passe avant la boîte de réception. Garde la PREUVE du mot de
  // passe (la clé de connexion dérivée, celle qui part déjà au serveur), jamais le mot de
  // passe : activer la double authentification l'exige. En mémoire seulement, oubliée dès
  // que l'écran est passé.
  const [nouveauCompte, setNouveauCompte] = useState(null);
  const [signErreur, setSignErreur] = useState(null);
  useEffect(() => {
    setSignIdentity(null); setSignErreur(null);
    if (!privateKey || !user?.id) return undefined;
    let actif = true;
    (async () => {
      const me = await api.get('/auth/me');
      const cleRsa = me.user?.publicKey || null;
      let id;
      if (me.signPublicKey && me.encSignKey) id = await ouvrirIdentiteSignature(me.encSignKey, privateKey, me.signPublicKey);
      else {
        const neuve = await creerIdentiteSignature(privateKey);
        try {
          await api.post('/users/cle-signature', {
            publicKey: neuve.publicKey, enveloppe: neuve.enveloppe,
            ...(cleRsa ? { certificat: await certifierCle(neuve, cleRsa) } : {}),
          });
          return neuve;
        } catch (e) {
          // Un autre appareil vient de publier la sienne : c'est elle qui fait foi.
          if (e?.data?.code === 'cle_signature_existe' && e.data.encSignKey) id = await ouvrirIdentiteSignature(e.data.encSignKey, privateKey, e.data.signPublicKey);
          else throw e;
        }
      }
      // Certificat de la clé de chiffrement (docs/confidentialite-persistante.md §2) : posé
      // par le premier appareil à jour qui ouvre ce compte. Sans lui, les correspondants
      // ne peuvent pas vérifier que la clé vient bien de nous.
      if (cleRsa && !(await verifierCertificat(id.publicKey, cleRsa, me.certificatCle))) {
        try { await api.put('/users/certificat-cle', { certificat: await certifierCle(id, cleRsa) }); }
        catch (e) { console.warn('Certificat de clé non publié', e); }
      }
      return id;
    })().then((id) => { if (actif) setSignIdentity(id); })
      .catch((e) => { if (actif) setSignErreur(String(e?.message || e)); });
    return () => { actif = false; };
  }, [privateKey, user?.id]);

  useEffect(() => {
    try { localStorage.removeItem(PRIV_CACHE); sessionStorage.removeItem(PRIV_CACHE); } catch {}
    setLoading(false);
    const expired = () => { setUser(null); setPrivateKey(null); };
    window.addEventListener('comet:auth-expired', expired);
    return () => window.removeEventListener('comet:auth-expired', expired);
  }, []);


  // Ancien compte → connexion protégée, juste après une connexion réussie à l'ancienne.
  // Au mieux : un échec (réseau, serveur ancien) laisse le compte tel quel, la connexion
  // en cours n'en souffre pas, et la migration sera retentée la fois suivante.
  async function migrerVersKdfV2(password, priv, u) {
    if (u.passwordSet === false) return null;
    try {
      const kdf = nouveauKdf();
      const c = await deriverCles(password, kdf);
      const r = await api.post('/auth/kdf-upgrade', {
        currentPassword: password, kdf, authKey: c.authKey, encPrivateKey: await envelopperClePriveeV2(priv, c.wrapKey),
      });
      epinglerKdf(u.email);
      return r?.kdf || kdf;
    } catch (e) {
      console.warn('Connexion protégée : migration reportée —', e?.message || e);
      return null;
    }
  }

  // Déverrouille (ou provisionne) la clé privée à partir du mot de passe saisi.
  // `r` = réponse d'authentification { encPrivateKey, user, kdf } ; `cles` = clés déjà
  // dérivées pour ce mot de passe (évite de refaire PBKDF2), sinon recalculées.
  async function establishKeys(password, r, cles = null) {
    const u = r.user;
    const encPrivateKey = r.encPrivateKey;
    let priv, publicKey = u.publicKey;
    // Un chemin qui aurait perdu `kdf` alors que l'enveloppe est en v2 : on le redemande au
    // serveur plutôt que d'échouer sur un « mot de passe incorrect » trompeur.
    let kdf = await kdfPourDeverrouiller(r, () => api.get('/auth/me'));
    if (kdf) {
      const c = cles || await deriverCles(password, kdf);
      if (encPrivateKey) {
        try { priv = await deballerClePriveeV2(encPrivateKey, c.wrapKey); } catch { throw new Error(MSG_MDP_INCORRECT); }
      } else {
        const kp = await generateKeyPair();
        publicKey = await exportPublicKey(kp);
        const k = await api.post('/auth/keys', { publicKey, encPrivateKey: await envelopperClePriveeV2(kp.privateKey, c.wrapKey), currentPassword: c.authKey });
        if (k.token) setToken(k.token);
        priv = kp.privateKey;
      }
      epinglerKdf(u.email);
    } else {
      if (encPrivateKey) {
        try {
          priv = await unwrapPrivateKey(encPrivateKey, password);
        } catch {
          // AES-GCM lève un OperationError au message VIDE quand le mot de passe est faux.
          // Sans ce garde, la couche appelante faisait setError(err.message) = '' → aucune
          // alerte affichée → le bouton « Déverrouiller » semblait « ne rien faire ». On
          // remonte donc un message explicite et actionnable.
          throw new Error(MSG_MDP_INCORRECT);
        }
      } else {
        const kp = await generateKeyPair();
        publicKey = await exportPublicKey(kp);
        const k = await api.post('/auth/keys', { publicKey, encPrivateKey: await wrapPrivateKey(kp, password), currentPassword: password });
        if (k.token) setToken(k.token);
        priv = kp.privateKey;
      }
      kdf = await migrerVersKdfV2(password, priv, u);
    }
    setKdfCompte(kdf);
    setPrivateKey(priv);
    return { ...u, publicKey };
  }

  // La preuve « mot de passe actuel » attendue par le serveur : la clé d'authentification
  // pour un compte protégé, le mot de passe lui-même pour un compte ancien.
  const preuveMotDePasse = async (password) => (
    kdfCompte && password ? (await deriverCles(password, kdfCompte)).authKey : password
  );

  const login = async (email, password) => {
    const kdf = await parametresConnexion(email);
    const cles = kdf ? await deriverCles(password, kdf) : null;
    // `protocole: 2` dit au serveur que ce client connaît la connexion protégée.
    const r = await api.post('/auth/login', { email, password: cles ? cles.authKey : password, protocole: 2 });
    if (r.twoFactorRequired) return { twoFactorRequired: true, tmpToken: r.tmpToken, passkey: !!r.passkey };
    setToken(r.token);
    setUser(await establishKeys(password, r, cles));
    return { ok: true };
  };

  const verify2fa = async (tmpToken, code, password) => {
    const r = await api.post('/auth/2fa/verify', { tmpToken, code });
    setToken(r.token);
    setUser(await establishKeys(password, r));
  };

  // Seconde étape par passkey : défi du serveur, Windows Hello (ou le téléphone), réponse.
  // Le mot de passe, lui, reste nécessaire pour déverrouiller la clé du courrier.
  const verify2faPasskey = async (tmpToken, password) => {
    const { options } = await api.post('/auth/2fa/passkey/options', { tmpToken });
    const reponse = await utiliserPasskey(options);
    const r = await api.post('/auth/2fa/passkey/verify', { tmpToken, reponse });
    setToken(r.token);
    setUser(await establishKeys(password, r));
  };

  const refreshUser = async () => {
    const r = await api.get('/auth/me');
    setUser(r.user);
  };

  const register = async (email, displayName, password, bootstrapToken) => {
    // Le serveur ne voit plus le mot de passe : c'est ici qu'on vérifie sa force.
    await verifierForceMotDePasse(password, [email, displayName]);
    const kdf = nouveauKdf();
    const c = await deriverCles(password, kdf);
    const kp = await generateKeyPair();
    const publicKey = await exportPublicKey(kp);
    const encPrivateKey = await envelopperClePriveeV2(kp.privateKey, c.wrapKey);
    const r = await api.post('/auth/register', { email, displayName, password: c.authKey, kdf, publicKey, encPrivateKey, bootstrapToken, protocole: 2 });
    setToken(r.token);
    epinglerKdf(email);
    setKdfCompte(kdf);
    setPrivateKey(kp.privateKey);
    setNouveauCompte({ preuve: c.authKey });
    setUser(r.user);
  };

  // ── Réinitialisation DESTRUCTIVE du mot de passe Comet (E2EE) ──────────────
  // À utiliser quand le mot de passe Comet est OUBLIÉ : sa clé privée (enveloppée par
  // l'ancien mot de passe) est irrécupérable → on génère une clé NEUVE scellée par le
  // nouveau mot de passe. Le serveur purge alors la boîte devenue illisible (les mails
  // sont chiffrés pour l'ancienne clé). Irréversible → l'appelant DOIT avoir recueilli
  // une confirmation explicite avant d'appeler ceci. Voir routes/auth.js.
  const resetPassword = async (newPassword, { currentPassword, currentCode, confirm = false } = {}) => {
    await verifierForceMotDePasse(newPassword, [user?.email, user?.displayName]);
    const kdf = nouveauKdf();
    const c = await deriverCles(newPassword, kdf);
    const kp = await generateKeyPair();
    const publicKey = await exportPublicKey(kp);
    const encPrivateKey = await envelopperClePriveeV2(kp.privateKey, c.wrapKey);
    const preuve = await preuveMotDePasse(currentPassword);
    const r = await api.post('/auth/reset-password', {
      newPassword: c.authKey, kdf, publicKey, encPrivateKey, currentPassword: preuve, currentCode, confirm,
    });
    if (r.token) setToken(r.token);
    setKdfCompte(kdf);
    setPrivateKey(kp.privateKey);
    if (r.user) { epinglerKdf(r.user.email); setUser(r.user); }
    return r; // { ok, purged, user }
  };

  const logout = () => {
    if (getToken()) api.post('/auth/logout').catch(() => {});
    setToken(null);
    try { localStorage.removeItem(PRIV_CACHE); } catch {}
    setUser(null);
    setPrivateKey(null);
    setKdfCompte(null);
    setNouveauCompte(null);
  };
  const acceptSession = (r) => { if (r.token) setToken(r.token); if (r.user) setUser(r.user); };
  const finirNouveauCompte = () => setNouveauCompte(null);

  return (
    <AuthCtx.Provider value={{ user, loading, privateKey, signIdentity, signErreur, myPublicKey: user?.publicKey || null, login, register, logout, verify2fa, verify2faPasskey, refreshUser, resetPassword, acceptSession, preuveMotDePasse, nouveauCompte, finirNouveauCompte }}>
      {children}
    </AuthCtx.Provider>
  );
}
