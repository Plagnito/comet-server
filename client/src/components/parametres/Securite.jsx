// Paramètres → Sécurité : double authentification, passkeys, clé de chiffrement (avec le
// sous-flux qui prend tout l'écran), verrou de l'application, empreinte, appareils connectés.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import qrcode from 'qrcode-generator';
import { api } from '../../api.js';
import { useAuth } from '../../auth.jsx';
import { keyFingerprint } from '../../crypto.js';
import { hasPIN, setPIN, removePIN, getTimeoutMin, setTimeoutMin } from '../../lock.js';
import { passkeysPossibles, creerPasskey, preuvePasskey, messagePasskey } from '../../passkey.js';
import { copierCodesSecours, telechargerCodesSecours } from '../../codes-secours.js';
import Icon from '../Icon.jsx';
import { groupDigits, deviceLabel, fmtWhen } from './outils.js';
import { tr } from '../../i18n.js';

/**
 * 2FA, passkeys et remplacement de la clé. Quand un sous-flux est ouvert (`step` ≠ idle), il
 * prend tout l'écran : `onFlux(true)` demande au panneau de se masquer, et le sous-flux est
 * rendu par-dessus (portail), comme quand il remplaçait le panneau entier.
 */
export default function Securite({ passkeys, loadPasskeys, onClose, onFlux }) {
  const { user, resetPassword, acceptSession, preuveMotDePasse } = useAuth();
  const [step, setStep] = useState('idle'); // idle | setup | recovery | disable
  const [secret, setSecret] = useState('');
  const [otpauth, setOtpauth] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [currentCode, setCurrentCode] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPasswordAgain, setNewPasswordAgain] = useState('');
  const [resetConfirmed, setResetConfirmed] = useState(false);
  const [recovery, setRecovery] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  // Passkeys (second facteur, à côté du code) : la preuve par passkey déjà faite pour
  // l'étape en cours, le nom de la nouvelle et celle qu'on supprime.
  const [preuvePk, setPreuvePk] = useState(null);
  const [nomPk, setNomPk] = useState('');
  const [ciblePk, setCiblePk] = useState(null);
  const passkeyIci = passkeys.some((p) => p.ici) && passkeysPossibles();
  // Bibliothèque incluse dans le build : aucun script tiers sur cet écran secret.
  const qrRef = useRef(null);
  useEffect(() => {
    if (step !== 'setup' || !otpauth) return;
    if (!qrRef.current) return;
    try {
        const qr = qrcode(0, 'M'); qr.addData(otpauth); qr.make();
        qrRef.current.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
        const sv = qrRef.current.querySelector('svg');
        if (sv) { sv.style.width = '180px'; sv.style.height = '180px'; sv.style.display = 'block'; }
    } catch { /* La clé reste disponible manuellement. */ }
  }, [step, otpauth]);

  useEffect(() => { onFlux?.(step !== 'idle'); }, [step]);

  const enabled = user.twoFactorEnabled;

  async function startSetup() {
    setError(''); setBusy(true);
    try {
      // Compte protégé : la preuve est la clé d'authentification, jamais le mot de passe.
      const r = await api.post('/auth/2fa/setup', { currentPassword: await preuveMotDePasse(password), currentCode, currentPasskey: preuvePk || undefined });
      acceptSession(r); setSetupToken(r.setupToken); setSecret(r.secret); setOtpauth(r.otpauth);
      setPassword(''); setCurrentCode(''); setPreuvePk(null); setStep('setup');
    }
    catch (e) { setPreuvePk(null); setError(e.message); }
    setBusy(false);
  }
  async function confirmEnable() {
    setError(''); setBusy(true);
    try {
      const r = await api.post('/auth/2fa/enable', { code, setupToken }); acceptSession(r);
      setRecovery(r.recoveryCodes); setStep('recovery'); setCode(''); setSetupToken(''); setSecret(''); setOtpauth('');
    }
    catch (e) { setError(e.message); }
    setBusy(false);
  }
  async function disable() {
    setError(''); setBusy(true);
    try { const r = await api.post('/auth/2fa/disable', { currentCode: code, currentPassword: await preuveMotDePasse(password) }); acceptSession(r); cancelSecurity(); }
    catch (e) { setError(e.message); }
    setBusy(false);
  }
  function cancelSecurity() {
    setStep('idle'); setError(''); setCode(''); setPassword(''); setCurrentCode('');
    setSetupToken(''); setSecret(''); setOtpauth(''); setRecovery([]);
    setNewPassword(''); setNewPasswordAgain(''); setResetConfirmed(false);
    setPreuvePk(null); setNomPk(''); setCiblePk(null);
  }

  // La passkey comme preuve du second facteur, à la place du code.
  async function prouverParPasskey() {
    setError('');
    try { setPreuvePk(await preuvePasskey()); setCurrentCode(''); }
    catch (e) { setError(e?.status ? e.message : messagePasskey(e)); }
  }
  async function ajouterPasskey() {
    setError(''); setBusy(true);
    try {
      const preuve = await preuveMotDePasse(password);
      const { options } = await api.post('/auth/passkeys/options-ajout');
      const reponse = await creerPasskey(options);
      const r = await api.post('/auth/passkeys', { reponse, nom: nomPk.trim() || undefined, currentPassword: preuve, currentCode, currentPasskey: preuvePk || undefined });
      acceptSession(r); cancelSecurity(); loadPasskeys();
    } catch (e) {
      // Une preuve par passkey ne sert qu'une fois : après un échec, il faut la refaire.
      setPreuvePk(null);
      setError(e?.status ? e.message : messagePasskey(e));
    }
    setBusy(false);
  }
  async function supprimerPasskey() {
    setError(''); setBusy(true);
    try {
      const r = await api.post('/auth/passkeys/supprimer', { id: ciblePk?.id, currentPassword: await preuveMotDePasse(password), currentCode, currentPasskey: preuvePk || undefined });
      acceptSession(r); cancelSecurity(); loadPasskeys();
    } catch (e) { setPreuvePk(null); setError(e?.status ? e.message : messagePasskey(e)); }
    setBusy(false);
  }
  async function replaceIdentity() {
    setError(''); setBusy(true);
    try {
      if (newPassword !== newPasswordAgain || !resetConfirmed) throw new Error(tr("Confirmez le nouveau mot de passe et l’effacement."));
      await resetPassword(newPassword, { currentPassword: password, currentCode, confirm: resetConfirmed });
      cancelSecurity(); window.alert(tr("Votre identité de chiffrement a été remplacée et votre courrier personnel effacé. Les anciennes sessions sont révoquées."));
    } catch (error) { setError(error.message); }
    setBusy(false);
  }

  // Le second facteur d'une preuve : code (ou code de secours), ou passkey de cet appareil.
  const facteur = preuvePk
    ? <div className="setting-desc" style={{ marginTop: 10 }}>{tr("Passkey vérifiée.")} <button type="button" className="btn ghost" style={{ marginLeft: 6 }} onClick={() => setPreuvePk(null)}>{tr("Utiliser un code")}</button></div>
    : (<>
      <input className="input" value={currentCode} onChange={(e) => setCurrentCode(e.target.value)} placeholder={tr("Code 2FA actuel ou code de récupération")} style={{ marginTop: 10 }} />
      {passkeyIci && <button type="button" className="btn ghost" style={{ marginTop: 8 }} disabled={busy} onClick={prouverParPasskey}>{tr("Utiliser une passkey à la place")}</button>}
    </>);
  const facteurPret = !!(preuvePk || currentCode);

  // Sous-flux 2FA (prend tout l'écran)
  const flux = step !== 'idle' && createPortal(
      <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="modal" style={{ maxWidth: 520 }}>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="shield" size={18} /> {step === 'reset' ? tr("Remplacer l’identité de chiffrement") : step === 'passkey-ajout' ? tr("Ajouter une passkey") : step === 'passkey-suppr' ? tr("Supprimer une passkey") : tr("Double authentification")}</h3>
          {error && <div className="alert" style={{ marginTop: 14 }}>{error}</div>}

          {step === 'reauth' && (<>
            <p className="setting-desc">{tr("Confirmez votre identité avant de préparer l’authentificateur. Le facteur actuel reste actif jusqu’à validation du nouveau.")}</p>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" />
            {enabled && facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button><button className="btn" disabled={busy || !password || (enabled && !facteurPret)} onClick={startSetup}>{tr("Continuer")}</button></div>
          </>)}

          {step === 'passkey-ajout' && (<>
            <p className="setting-desc">{tr("Une passkey remplace le code à 6 chiffres à la connexion : Windows Hello, l’empreinte ou le visage de votre téléphone, ou une clé de sécurité. Votre mot de passe reste nécessaire, car c’est lui qui déverrouille votre courrier.")}</p>
            <p className="setting-desc">{tr("Le code de votre application d’authentification reste actif : certains téléphones ne savent pas utiliser une passkey.")}</p>
            <input className="input" value={nomPk} onChange={(e) => setNomPk(e.target.value.slice(0, 60))} placeholder={tr("Nom de la passkey (facultatif, ex. PC du bureau)")} />
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" style={{ marginTop: 10 }} />
            {facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button><button className="btn" disabled={busy || !password || !facteurPret} onClick={ajouterPasskey}>{busy ? tr("En attente de la passkey…") : tr("Créer la passkey")}</button></div>
          </>)}

          {step === 'passkey-suppr' && ciblePk && (<>
            <p className="setting-desc">{tr("La passkey « {nom} » ne servira plus à vous connecter. Confirmez avec votre mot de passe et votre second facteur.", { nom: ciblePk.nom })}</p>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" />
            {facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button><button className="btn" style={{ background: 'var(--danger)' }} disabled={busy || !password || !facteurPret} onClick={supprimerPasskey}>{tr("Supprimer")}</button></div>
          </>)}

          {step === 'reset' && (<>
            <p className="setting-desc">{tr("<1>Cette opération efface définitivement votre courrier personnel et remplace votre clé.</1> Elle ne sert pas à changer un mot de passe tout en conservant le courrier.", null, [<b />])}</p>
            <p className="setting-desc">{enabled ? tr("Confirmez avec votre facteur actuel ou un code de récupération à usage unique.") : tr("Votre mot de passe actuel est requis. Sans lui et sans facteur indépendant déjà configuré, aucune récupération autonome n’est possible.")}</p>
            {enabled
              ? <input className="input" value={currentCode} onChange={(e) => setCurrentCode(e.target.value)} placeholder={tr("Code 2FA actuel ou code de récupération")} />
              : <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" />}
            <input className="input" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder={tr("Nouveau mot de passe")} autoComplete="new-password" style={{ marginTop: 10 }} />
            <input className="input" type="password" value={newPasswordAgain} onChange={(e) => setNewPasswordAgain(e.target.value)} placeholder={tr("Répétez le nouveau mot de passe")} autoComplete="new-password" style={{ marginTop: 10 }} />
            <label style={{ display: 'flex', gap: 8, marginTop: 14 }}><input type="checkbox" checked={resetConfirmed} onChange={(e) => setResetConfirmed(e.target.checked)} /> {tr("Je confirme la perte définitive de mon courrier.")}</label>
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button><button className="btn" style={{ background: 'var(--danger)' }} disabled={busy || !resetConfirmed || !newPassword || newPassword !== newPasswordAgain || (enabled ? !currentCode : !password)} onClick={replaceIdentity}>{tr("Effacer et remplacer")}</button></div>
          </>)}

          {step === 'setup' && (<>
            <p className="setting-desc">{tr("1. Scannez ce QR code avec votre application d'authentification, ou ajoutez la clé manuellement (ou le lien <1>otpauth://</1>) :", null, [<code />])}</p>
            <div ref={qrRef} style={{ background: '#fff', borderRadius: 12, padding: 10, display: 'inline-block', marginBottom: 12 }} />
            <div className="secret-box">{groupDigits(secret)}</div>
            <textarea className="otpauth" readOnly value={otpauth} onFocus={(e) => e.target.select()} />
            <p className="setting-desc">{tr("2. Saisissez le code à 6 chiffres généré :")}</p>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" inputMode="numeric" autoFocus />
            <div className="modal-foot">
              <button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button>
              <button className="btn" disabled={busy || code.length < 6} onClick={confirmEnable}>{tr("Confirmer l'activation")}</button>
            </div>
          </>)}

          {step === 'recovery' && (<>
            <p className="setting-desc">{tr("2FA activée. <1>Conservez ces codes de récupération</1> (usage unique) :", null, [<b />])}</p>
            <div className="recovery-grid">{recovery.map((c) => <code key={c}>{c}</code>)}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn ghost" onClick={() => copierCodesSecours(recovery).then(() => { setCopied('codes-secours'); setTimeout(() => setCopied(''), 1500); }).catch(() => {})}>{copied === 'codes-secours' ? tr("Copiés") : tr("Copier")}</button>
              <button className="btn ghost" onClick={() => telechargerCodesSecours(recovery, user.email)}>{tr("Télécharger (.txt)")}</button>
            </div>
            <div className="modal-foot"><button className="btn" onClick={cancelSecurity}>{tr("J'ai noté mes codes")}</button></div>
          </>)}

          {step === 'disable' && (<>
            {passkeys.length > 0 && <div className="alert" style={{ marginTop: 10 }}>{tr("Supprimez d’abord vos passkeys : elles s’ajoutent au code, elles ne le remplacent pas encore.")}</div>}
            <p className="setting-desc">{tr("Confirmez avec votre mot de passe actuel et un code 2FA (ou de récupération) :")}</p>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder={tr("Code à 6 chiffres")} style={{ marginBottom: 10 }} inputMode="numeric" />
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={tr("Mot de passe")} />
            <div className="modal-foot">
              <button className="btn ghost" onClick={cancelSecurity}>{tr("Annuler")}</button>
              <button className="btn" style={{ background: 'var(--danger)' }} disabled={busy} onClick={disable}>{tr("Désactiver la 2FA")}</button>
            </div>
          </>)}
        </div>
      </div>,
      document.body,
  );

  return (
    <>
        {flux}

        {/* 2FA */}
        <div className="setting-row ss-section ss-securite">
          <div>
            <div className="setting-title">{tr("Double authentification (2FA)")}</div>
            <div className="setting-desc">{tr("Un code temporel en plus du mot de passe à la connexion.")}</div>
          </div>
          <span className={`badge ${enabled ? 'on' : ''}`}>{enabled ? tr("Activée") : tr("Désactivée")}</span>
          {enabled
            ? <button className="btn ghost" style={{ marginLeft: 10 }} onClick={() => setStep('disable')}>{tr("Désactiver")}</button>
            : <button className="btn" style={{ marginLeft: 10 }} disabled={busy} onClick={() => setStep('reauth')}>{tr("Activer")}</button>}
        </div>

        {/* Passkeys */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title">{tr("Passkeys")}</div>
          <div className="setting-desc">{enabled
            ? tr("À la connexion, une passkey remplace le code à 6 chiffres : Windows Hello, l’empreinte ou le visage de votre téléphone, une clé de sécurité. Le mot de passe reste demandé : c’est lui qui déverrouille votre courrier.")
            : tr("Activez d’abord la double authentification : une passkey s’ajoute au code, elle ne le remplace pas encore (certains téléphones n’ont que le code).")}</div>
          {passkeys.map((p) => (
            <div key={p.id} className="setting-row" style={{ padding: '8px 0' }}>
              <div>
                <div className="setting-title" style={{ fontSize: 14 }}>{p.nom}{p.sauvegardee && <span className="badge" style={{ marginLeft: 8 }}>{tr("synchronisée")}</span>}</div>
                <div className="setting-desc">{tr("Ajoutée le {v1}{v2}{v3}", { v1: new Date(`${p.creee}Z`).toLocaleDateString(), v2: p.derniereUtilisation ? tr(" · utilisée le {v1}", { v1: new Date(`${p.derniereUtilisation}Z`).toLocaleDateString() }) : tr(" · jamais utilisée"), v3: !p.ici && tr(" · pour {domaine} seulement", { domaine: p.domaine }) })}</div>
              </div>
              <button className="btn ghost" style={{ marginLeft: 'auto' }} onClick={() => { cancelSecurity(); setCiblePk(p); setStep('passkey-suppr'); }}>{tr("Supprimer")}</button>
            </div>
          ))}
          {enabled && (passkeysPossibles()
            ? <button className="btn" style={{ marginTop: 8 }} onClick={() => { cancelSecurity(); setStep('passkey-ajout'); }}>{tr("Ajouter une passkey")}</button>
            : <div className="setting-desc">{tr("Ce navigateur ne sait pas créer de passkey.")}</div>)}
        </div>

        {/* Clé de chiffrement et connexion */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title">{tr("Clé de chiffrement et connexion")}</div>
          <p className="setting-desc">{tr("Le jeton et la clé déverrouillée restent uniquement dans cette fenêtre. Recharger ou fermer demande une reconnexion.")}</p>
          {enabled && <button className="btn ghost" onClick={() => { cancelSecurity(); setStep('reauth'); }}>{tr("Remplacer l’authentificateur")}</button>}
          <button className="btn ghost" style={{ marginLeft: enabled ? 10 : 0 }} onClick={() => { cancelSecurity(); setStep('reset'); }}>{tr("Remplacer la clé et effacer mon courrier…")}</button>
        </div>
    </>
  );
}

/** Verrou de l'application par code PIN (local à cet appareil). */
export function VerrouApplication() {
  const [pin1, setPin1] = useState('');
  const [pin2, setPin2] = useState('');
  const [pinSet, setPinSet] = useState(hasPIN());
  const [lockMin, setLockMin] = useState(getTimeoutMin());
  const [pinErr, setPinErr] = useState('');
  async function enablePIN() {
    setPinErr('');
    if (pin1.length < 4) return setPinErr('4 chiffres minimum.');
    if (pin1 !== pin2) return setPinErr(tr("Les codes ne correspondent pas."));
    await setPIN(pin1); setTimeoutMin(lockMin); setPinSet(true); setPin1(''); setPin2('');
  }
  function disablePIN() { removePIN(); setPinSet(false); }
  function changeLockMin(m) { setLockMin(m); setTimeoutMin(m); }
  return (
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="lock" size={16} /> {tr("Verrou de l'application")}</div>
          <div className="setting-desc">{tr("Protège l'accès par un code PIN (verrouillage après inactivité ou à la demande).")}</div>
          {pinErr && <div className="alert" style={{ marginTop: 8 }}>{pinErr}</div>}
          {!pinSet ? (
            <>
              <div className="row2" style={{ marginTop: 8 }}>
                <div className="field"><label>{tr("Code PIN")}</label><input type="password" inputMode="numeric" value={pin1} onChange={(e) => setPin1(e.target.value)} placeholder="••••" /></div>
                <div className="field"><label>{tr("Confirmer")}</label><input type="password" inputMode="numeric" value={pin2} onChange={(e) => setPin2(e.target.value)} placeholder="••••" /></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
                <label className="setting-desc" style={{ margin: 0 }}>{tr("Verrouiller après")} <select value={lockMin} onChange={(e) => setLockMin(Number(e.target.value))} style={{ marginLeft: 6 }}><option value={0}>{tr("jamais")}</option><option value={1}>{tr("1 min")}</option><option value={5}>{tr("5 min")}</option><option value={15}>{tr("15 min")}</option></select></label>
                <button className="btn" style={{ marginLeft: 'auto' }} onClick={enablePIN}>{tr("Activer le verrou")}</button>
              </div>
            </>
          ) : (
            <div className="setting-row">
              <div><div className="setting-title">{tr("Verrou actif")}</div><div className="setting-desc">{tr("Verrouillage {v1}.", { v1: lockMin > 0 ? tr("après {lockMin} min d'inactivité", { lockMin }) : 'manuel uniquement' })}</div></div>
              <select value={lockMin} onChange={(e) => changeLockMin(Number(e.target.value))}><option value={0}>{tr("jamais")}</option><option value={1}>{tr("1 min")}</option><option value={5}>{tr("5 min")}</option><option value={15}>{tr("15 min")}</option></select>
              <button className="btn ghost" style={{ marginLeft: 8 }} onClick={disablePIN}>{tr("Retirer")}</button>
            </div>
          )}
        </div>
  );
}

/** Empreinte de sécurité de sa propre clé, à comparer avec ses correspondants. */
export function Empreinte() {
  const { myPublicKey } = useAuth();
  const [fp, setFp] = useState('');
  useEffect(() => { keyFingerprint(myPublicKey).then(setFp); }, [myPublicKey]);
  return (
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="badge" size={16} /> {tr("Empreinte de sécurité")}</div>
          <div className="setting-desc">{tr("Comparez ce nombre avec vos correspondants (par un autre canal) pour vérifier qu'aucune clé n'a été substituée (anti-MITM).")}</div>
          <div className="secret-box" style={{ fontSize: 15, letterSpacing: 1 }}>{fp}</div>
        </div>
  );
}

/** Sessions ouvertes sur le compte, révocables. */
export function Appareils() {
  const [sessions, setSessions] = useState([]);
  const loadSessions = () => api.get('/auth/sessions').then((r) => setSessions(r.sessions)).catch(() => {});
  useEffect(() => { loadSessions(); }, []);
  async function revokeSession(s) { await api.del(`/auth/sessions/${s.id}`); loadSessions(); }
  async function revokeOthers() { await api.post('/auth/sessions/revoke-others'); loadSessions(); }
  return (
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="logout" size={16} /> {tr("Appareils connectés")}</div>
          <div className="setting-desc">{tr("Sessions ouvertes sur votre compte. Révoquez celles que vous ne reconnaissez pas.")}</div>
          <div className="card" style={{ marginTop: 10 }}>
            {sessions.length === 0 && <div className="empty" style={{ padding: 22 }}>{tr("Aucune session active.")}</div>}
            {sessions.map((s) => (
              <div key={s.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{deviceLabel(s.userAgent)} {s.current && <span style={{ color: '#16a34a', fontSize: 11, fontWeight: 700 }}>{tr("· cet appareil")}</span>}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{tr("{v1} · vu le {v2}", { v1: s.ip || 'IP inconnue', v2: fmtWhen(s.lastSeen) })}</div>
                </div>
                {!s.current && <button className="icon-btn" onClick={() => revokeSession(s)}>{tr("Révoquer")}</button>}
              </div>
            ))}
          </div>
          {sessions.length > 1 && <button className="btn ghost" style={{ marginTop: 10 }} onClick={revokeOthers}>{tr("Déconnecter les autres appareils")}</button>}
        </div>
  );
}
