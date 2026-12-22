// Écran d'entrée de Comet : « Connectez-vous » (nom d'utilisateur + mot de passe), puis, selon
// le compte, la vérification en deux étapes ; ou la connexion avec Atlas suivie du mot de
// passe Comet ; ou la création d'un compte. Un refus a sa page, dans le même dessin.
// Après une création, App.jsx passe par « Protégez votre compte » (Protection.jsx).
import { useEffect, useState } from 'react';
import { useAuth } from '../auth.jsx';
import { api } from '../api.js';
import { normalizeEmail } from '../crypto.js';
import { useFond } from '../fonds.js';
import EcranConnexion, { useEtapes, Actions, Continuer, Signe } from '../components/EcranConnexion.jsx';
import Solidite, { evaluerMotDePasse } from '../components/Solidite.jsx';
import { MIN_LEN } from '../motdepasse.js';
import { passkeysPossibles, messagePasskey } from '../passkey.js';
import { SuiviDemenagement } from '../components/Demenagement.jsx';
import { tr } from '../i18n.js';

const CODE_OU_SECOURS = /^(\d{6}|[0-9a-f]{5}-?[0-9a-f]{5})$/i;

/** La phrase d'un refus de connexion : ce qui ne va pas, sans dire si le compte existe. */
function raisonConnexion(err) {
  if (err instanceof TypeError) return tr("Le serveur est injoignable. Vérifiez votre connexion, puis réessayez.");
  if (err?.status === 429) return tr("Trop de tentatives depuis cet appareil. Patientez un quart d’heure, puis réessayez.");
  if (err?.status === 401 || err?.status === 400) return tr("Le nom d’utilisateur ou le mot de passe est incorrect. Vérifiez-les et réessayez.");
  return err?.message || tr("Connexion impossible. Réessayez.");
}

// Ce serveur crée-t-il ses comptes AILLEURS (identifiant central) quand il ferme l'inscription ?
const CREATION_EXTERNE = false;

// L7 (docs/stockage-et-fichiers.md) : sur un serveur qui l'impose, on le dit avant l'inscription.
const AVIS_HORS_SERVEUR = tr("Sur ce serveur, votre courrier se garde sur vos appareils : vous aurez 14 jours pour installer l’application de bureau ou Android. Le navigateur ne garde rien.");

export default function Login({ onBack, intention = 'connexion' }) {
  useFond(); // le fond choisi dès l'écran de connexion (Paramètres → Apparence)
  const { login, register, verify2fa, verify2faPasskey } = useAuth();
  const { etape, aller, sortie } = useEtapes('identifiants');
  // Inscription : proposée seulement si CE serveur l'a ouverte (COMET_INSCRIPTION).
  const [inscription, setInscription] = useState(false);
  const [bootstrapRequired, setBootstrapRequired] = useState(false);
  const [horsServeur, setHorsServeur] = useState(false); // L7 : à dire AVANT de créer le compte
  // Venu de « Créer un compte » : le formulaire si ce serveur l'a ouvert, sinon l'écran qui
  // dit comment obtenir un compte (jamais « Connectez-vous », qui laissait sans réponse).
  useEffect(() => { api.get('/auth/options').then((r) => {
    setInscription(!!r?.inscription); setBootstrapRequired(!!r?.bootstrapRequired); setHorsServeur(!!r?.courrierHorsServeur);
    if (intention === 'creer') changer(r?.inscription || r?.bootstrapRequired ? 'creer' : 'nouveau');
  }).catch(() => { if (intention === 'creer') changer('nouveau'); }); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [name, setName] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [code, setCode] = useState('');
  const [tmpToken, setTmpToken] = useState(null);
  const [passkey, setPasskey] = useState(false); // le compte a une passkey utilisable ici
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState(''); // refus « sur place » d'un formulaire (création)

  const changer = (nom, garder = {}) => { setErreur(''); setBusy(false); aller(nom, garder); };
  const refus = (raison, reprendre, titre = tr("Connexion refusée")) => { setBusy(false); aller('refus', { raison, reprendre, titre }); };

  // ── Se connecter ──────────────────────────────────────────────────────────
  async function connecter(e) {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setBusy(true);
    try {
      const r = await login(normalizeEmail(email), password);
      if (r?.twoFactorRequired) { setTmpToken(r.tmpToken); setPasskey(!!r.passkey && passkeysPossibles()); setCode(''); changer('deux-etapes'); }
      // Sinon la session est ouverte : App remplace cet écran par la boîte de réception.
    } catch (err) {
      setPassword('');
      refus(raisonConnexion(err), 'identifiants');
    }
  }

  async function verifierCode(e) {
    e.preventDefault();
    let c = code.trim();
    if (!CODE_OU_SECOURS.test(c)) return;
    if (/^[0-9a-f]{10}$/i.test(c)) c = `${c.slice(0, 5)}-${c.slice(5)}`; // code de secours tapé sans tiret
    setBusy(true);
    try {
      await verify2fa(tmpToken, c.toUpperCase(), password);
    } catch (err) {
      setCode('');
      if (err?.status === 401 && /expir|invalide/i.test(err.brut || err.message || '')) {
        setPassword('');
        refus(tr("La connexion a pris trop de temps. Recommencez depuis le début."), 'identifiants');
      } else if (err?.status === 401) {
        refus(tr("Ce code n’est pas le bon, ou il a expiré. Les codes changent toutes les 30 secondes : réessayez avec le suivant, ou utilisez un code de secours."), 'deux-etapes');
      } else refus(raisonConnexion(err), 'deux-etapes');
    }
  }

  async function verifierPasskey() {
    setBusy(true);
    try {
      await verify2faPasskey(tmpToken, password);
    } catch (err) {
      if (err?.status === 401 && /expir|invalide/i.test(err.brut || err.message || '')) {
        setPassword('');
        refus(tr("La connexion a pris trop de temps. Recommencez depuis le début."), 'identifiants');
      } else if (err?.status === 401) {
        refus(tr("Cette passkey n’a pas été acceptée. Réessayez, ou entrez le code de votre application d’authentification."), 'deux-etapes');
      } else if (err?.status || err instanceof TypeError) refus(raisonConnexion(err), 'deux-etapes');
      else refus(messagePasskey(err), 'deux-etapes', tr("Passkey non utilisée"));
    }
  }

  // ── Créer un compte (si ce serveur l'a ouvert) ────────────────────────────
  async function creer(e) {
    e.preventDefault();
    setErreur('');
    if (password !== confirmation) { setErreur(tr("Les deux mots de passe ne sont pas identiques.")); return; }
    setBusy(true);
    const ev = await evaluerMotDePasse(password, [email, name]).catch(() => null);
    if (ev && !ev.suffisant) {
      setBusy(false);
      setErreur(ev.court ? tr("Mot de passe : {MIN_LEN} caractères au moins.", { MIN_LEN }) : tr("Ce mot de passe est trop facile à deviner : il protège tout votre courrier. Allongez-le, ou ajoutez des mots."));
      return;
    }
    try {
      await register(normalizeEmail(email), name.trim(), password, bootstrapToken || undefined);
      setBootstrapToken('');
      // Compte créé : App affiche « Protégez votre compte ».
    } catch (err) {
      setBusy(false);
      if (err instanceof TypeError) refus(raisonConnexion(err), 'creer', tr("Création impossible"));
      else setErreur(err?.message || tr("Création impossible. Réessayez."));
    }
  }


  const accueil = onBack ? <button type="button" className="cx-lien" onClick={onBack}>{tr("← Accueil")}</button> : null;
  const n = etape.nom;
  let contenu;

  if (n === 'deux-etapes') {
    contenu = (
      <form onSubmit={verifierCode} noValidate>
        <h1>{tr("Vérification en deux étapes")}</h1>
        <p className="cx-sous">{tr("Entrez le code à 6 chiffres de votre application d’authentification, ou l’un de vos codes de secours.")}</p>
        <div className="cx-champ">
          <label htmlFor="cx-code">{tr("Code")}</label>
          <input id="cx-code" className="cx-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\s/g, '').slice(0, 11))}
            autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} placeholder="000000" autoFocus disabled={busy} />
        </div>
        <Actions occupe={busy}><Continuer pret={CODE_OU_SECOURS.test(code.trim())} /></Actions>
        {passkey && (<>
          <div className="cx-ou">{tr("ou")}</div>
          <button type="button" className="cx-btn cx-second" onClick={verifierPasskey} disabled={busy}>{tr("Utiliser une passkey")}</button>
        </>)}
        <div className="cx-liens"><button type="button" className="cx-lien" onClick={() => { setPassword(''); changer('identifiants'); }}>{tr("← Changer de compte")}</button></div>
      </form>
    );
  } else if (n === 'creer') {
    contenu = (
      <form onSubmit={creer} noValidate>
        <h1>{tr("Créez votre compte")}</h1>
        <p className="cx-sous">{tr("Votre courrier, chiffré de bout en bout : même le serveur ne peut pas le lire.")}</p>
        {horsServeur && <p className="cx-aide">{AVIS_HORS_SERVEUR}</p>}
        <div className="cx-champ">
          <label htmlFor="cx-nom">{tr("Nom affiché")}</label>
          <input id="cx-nom" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder={tr("Camille Martin")} autoFocus disabled={busy} />
        </div>
        <div className="cx-champ">
          <label htmlFor="cx-ident">{tr("Nom d’utilisateur")}</label>
          <div className="cx-saisie">
            <input id="cx-ident" className={email.includes('@') ? '' : 'cx-avec-suffixe'} value={email} onChange={(e) => setEmail(e.target.value.trim())}
              autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder={tr("camille")} disabled={busy} />
            {!email.includes('@') && <span className="cx-suffixe">@crymios.mail</span>}
          </div>
        </div>
        {bootstrapRequired && (
          <div className="cx-champ">
            <label htmlFor="cx-boot">{tr("Code d’installation")}</label>
            <input id="cx-boot" type="password" value={bootstrapToken} onChange={(e) => setBootstrapToken(e.target.value)} autoComplete="off" disabled={busy} />
            <div className="cx-aide">{tr("Pour le premier administrateur uniquement : il se trouve dans le fichier .bootstrap_token du serveur.")}</div>
          </div>
        )}
        <div className="cx-champ">
          <label htmlFor="cx-nouveau">{tr("Mot de passe")}</label>
          <input id="cx-nouveau" type="password" value={password} onChange={(e) => { setPassword(e.target.value); setErreur(''); }}
            autoComplete="new-password" placeholder={tr("Une phrase de quelques mots")} disabled={busy} />
          <Solidite motDePasse={password} indices={[email, name]} texteVide={tr("Il chiffre aussi votre courrier : s’il est perdu, le courrier l’est aussi.")} />
        </div>
        <div className="cx-champ">
          <label htmlFor="cx-confirmation">{tr("Confirmez le mot de passe")}</label>
          <input id="cx-confirmation" type="password" value={confirmation} onChange={(e) => { setConfirmation(e.target.value); setErreur(''); }}
            autoComplete="new-password" placeholder="••••••••" disabled={busy} />
          {erreur && <div className="cx-aide cx-erreur" role="alert">{erreur}</div>}
        </div>
        <Actions occupe={busy} attente={tr("Création du compte…")}>
          <Continuer pret={!!(name.trim() && email.trim() && password && confirmation && (!bootstrapRequired || bootstrapToken))} />
        </Actions>
        <div className="cx-liens"><button type="button" className="cx-lien" onClick={() => { setPassword(''); setConfirmation(''); changer('identifiants'); }}>{tr("Déjà un compte ? <1>Se connecter</1>", null, [<b />])}</button></div>
      </form>
    );
  } else if (n === 'nouveau') {
    contenu = (
      <>
        <h1>{CREATION_EXTERNE ? tr("Créez votre compte") : tr("Pas d’inscription ici")}</h1>
        {!CREATION_EXTERNE && (
          <p className="cx-sous">{tr("Ce serveur n’ouvre pas d’inscription : demandez un compte à son administrateur.")}</p>
        )}
        <div className="cx-liens"><button type="button" className="cx-lien" onClick={() => changer('identifiants')}>{tr("Déjà un compte ? <1>Se connecter</1>", null, [<b />])}</button></div>
      </>
    );
  } else if (n === 'refus') {
    contenu = (
      <>
        <Signe genre="refus" />
        <h1>{etape.titre}</h1>
        <p className="cx-sous">{etape.raison}</p>
        <div className="cx-actions">
          <button type="button" className="cx-btn" autoFocus onClick={() => changer(etape.reprendre || 'identifiants')}>
            {tr("Réessayer <1>→</1>", null, [<span className="cx-fleche" aria-hidden="true" />])}
          </button>
        </div>
      </>
    );
  } else {
    contenu = (
      <form onSubmit={connecter} noValidate>
        <h1>{tr("Connectez-vous")}</h1>
        <p className="cx-sous">{tr("Avec votre nom d’utilisateur Crymios.")}</p>
        <div className="cx-champ">
          <label htmlFor="cx-utilisateur">{tr("Nom d’utilisateur")}</label>
          <input id="cx-utilisateur" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username"
            autoCapitalize="none" spellCheck={false} placeholder={tr("prenom ou prenom@crymios.mail")} autoFocus={!email} disabled={busy} />
        </div>
        <div className="cx-champ">
          <label htmlFor="cx-motdepasse">{tr("Mot de passe")}</label>
          <input id="cx-motdepasse" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password" placeholder="••••••••" autoFocus={!!email} disabled={busy} />
        </div>
        <Actions occupe={busy}><Continuer pret={!!(email.trim() && password)} /></Actions>
        {inscription && (<>
          <div className="cx-liens"><button type="button" className="cx-lien" onClick={() => { setPassword(''); setConfirmation(''); changer('creer'); }}>Nouveau sur Crymios ? <b>Créer un compte</b></button></div>
        </>)}
      </form>
    );
  }

  return <EcranConnexion etape={etape} sortie={sortie} haut={accueil}>{etape.nom === 'identifiants' && <SuiviDemenagement />}{contenu}</EcranConnexion>;
}
