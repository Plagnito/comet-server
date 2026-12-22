// Juste après la création d'un compte : « Protégez votre compte ». La double authentification
// est proposée tout de suite, plutôt que cachée dans les Paramètres — la même activation que
// celle des Paramètres (/auth/2fa/setup puis /auth/2fa/enable), avec ses codes de secours.
// « Plus tard » mène à la boîte de réception ; tout reste faisable depuis Paramètres → Sécurité.
//
// La preuve du mot de passe que l'activation exige vient de la création elle-même
// (auth.jsx, `nouveauCompte`) : rien n'est redemandé, et le mot de passe n'est pas gardé.
import { useEffect, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import { useAuth } from '../auth.jsx';
import { api } from '../api.js';
import { useFond } from '../fonds.js';
import Icon from '../components/Icon.jsx';
import { copierCodesSecours, telechargerCodesSecours } from '../codes-secours.js';
import EcranConnexion, { useEtapes, Actions, Continuer, Signe } from '../components/EcranConnexion.jsx';
import { tr } from '../i18n.js';

export default function Protection() {
  useFond();
  const { user, nouveauCompte, finirNouveauCompte, acceptSession } = useAuth();
  const { etape, aller, sortie } = useEtapes('choix');
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState('');
  const [setup, setSetup] = useState(null); // { secret, otpauth, setupToken }
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState([]);
  const [copie, setCopie] = useState(false);
  const qrRef = useRef(null);
  const prenom = (user?.displayName || '').trim().split(/\s+/)[0] || user?.email || '';

  async function commencerTotp() {
    setErreur(''); setBusy(true);
    try {
      const r = await api.post('/auth/2fa/setup', { currentPassword: nouveauCompte?.preuve });
      acceptSession(r); // l'activation renouvelle la session
      setSetup({ secret: r.secret, otpauth: r.otpauth, setupToken: r.setupToken });
      setCode(''); setBusy(false);
      aller('totp');
    } catch (err) {
      setBusy(false);
      setErreur(err?.message || tr("La double authentification n’a pas pu démarrer. Réessayez, ou activez-la plus tard depuis les Paramètres."));
    }
  }

  useEffect(() => {
    if (etape.nom !== 'totp' || !setup?.otpauth || !qrRef.current) return;
    try {
      const qr = qrcode(0, 'M'); qr.addData(setup.otpauth); qr.make();
      qrRef.current.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0 });
      const sv = qrRef.current.querySelector('svg');
      if (sv) { sv.removeAttribute('width'); sv.removeAttribute('height'); sv.style.width = '100%'; sv.style.height = '100%'; sv.style.display = 'block'; }
    } catch { /* La clé reste disponible à la main. */ }
  }, [etape, setup]);

  async function activer(e) {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) return;
    setErreur(''); setBusy(true);
    try {
      const r = await api.post('/auth/2fa/enable', { code, setupToken: setup.setupToken });
      acceptSession(r);
      setCodes(r.recoveryCodes || []);
      setSetup(null); setBusy(false);
      aller('secours');
    } catch (err) {
      setBusy(false); setCode('');
      setErreur(err?.status === 403
        ? tr("Ce code ne correspond pas. Vérifiez que l’heure de votre téléphone est juste, puis entrez le code affiché maintenant.")
        : (err?.message || tr("Activation impossible. Réessayez.")));
    }
  }

  async function copier() {
    try { await copierCodesSecours(codes); setCopie(true); } catch { /* sélection manuelle */ }
  }

  let contenu;
  if (etape.nom === 'totp' && setup) {
    contenu = (
      <form onSubmit={activer} noValidate>
        <h1>{tr("Activez la double authentification")}</h1>
        <p className="cx-sous">{tr("Scannez ce code avec votre application d’authentification (Google Authenticator, Aegis, 2FAS…), puis entrez le code qu’elle affiche.")}</p>
        <div className="cx-qr-ligne">
          <div className="cx-qr" ref={qrRef} role="img" aria-label={tr("Code QR de la double authentification")} />
          <div className="cx-secret">{tr("Pas d’appareil photo ? Saisissez cette clé :{el1}<1>{v2}</1>", { el1: <br />, v2: setup.secret.replace(/(.{4})/g, '$1 ').trim() }, [<code />])}</div>
        </div>
        <div className="cx-champ">
          <label htmlFor="cx-code2">{tr("Code à 6 chiffres")}</label>
          <input id="cx-code2" className="cx-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000"
            value={code} onChange={(e) => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setErreur(''); }} autoFocus disabled={busy} />
          {erreur && <div className="cx-aide cx-erreur" role="alert">{erreur}</div>}
        </div>
        <Actions occupe={busy} attente={tr("Activation…")}><Continuer pret={/^\d{6}$/.test(code)}>{tr("Activer")}</Continuer></Actions>
        <div className="cx-liens"><button type="button" className="cx-lien" onClick={() => { setErreur(''); aller('choix'); }}>{tr("← Retour")}</button></div>
      </form>
    );
  } else if (etape.nom === 'secours') {
    contenu = (
      <>
        <h1>{tr("Gardez vos codes de secours")}</h1>
        <p className="cx-sous">{tr("Si vous perdez votre téléphone, chacun de ces codes remplace une fois le code à 6 chiffres. Notez-les dans un endroit sûr : ils ne seront plus affichés.")}</p>
        <div className="cx-codes">{codes.map((c) => <span key={c}>{c}</span>)}</div>
        <div className="cx-actions">
          <button type="button" className="cx-btn" onClick={finirNouveauCompte}>{tr("J’ai noté mes codes <1>→</1>", null, [<span className="cx-fleche" aria-hidden="true" />])}</button>
          <button type="button" className="cx-btn cx-discret" onClick={copier}>{copie ? tr("Copiés") : tr("Copier")}</button>
          <button type="button" className="cx-btn cx-discret" onClick={() => telechargerCodesSecours(codes, user?.email)}>{tr("Télécharger")}</button>
        </div>
      </>
    );
  } else {
    contenu = (
      <>
        <Signe icone="shield" />
        <h1>{tr("Protégez votre compte")}</h1>
        <p className="cx-sous">{tr("Compte créé")}{prenom ? <>, <b>{prenom}</b></> : null}{tr(". Ajoutez une seconde protection : même avec votre mot de passe, personne ne pourra se connecter sans elle.")}</p>
        <div className="cx-choix">
          <button type="button" className="cx-carte" onClick={commencerTotp} disabled={busy}>
            <span className="cx-carte-ico"><Icon name="lock" size={19} /></span>
            <span>
              <span className="cx-carte-t">{tr("Application d’authentification <1>Recommandé</1>", null, [<span className="cx-badge" />])}</span>
              <span className="cx-carte-d">{tr("Un code à 6 chiffres qui change toutes les 30 secondes, sur votre téléphone. Des codes de secours vous sont donnés en cas de perte.")}</span>
            </span>
          </button>
        </div>
        {erreur && <div className="cx-aide cx-erreur" role="alert">{erreur}</div>}
        {busy && <Actions occupe attente={tr("Préparation…")} />}
        <div className="cx-liens"><button type="button" className="cx-lien" onClick={finirNouveauCompte}>{tr("Plus tard")}</button></div>
      </>
    );
  }

  return <EcranConnexion etape={etape} sortie={sortie}>{contenu}</EcranConnexion>;
}
