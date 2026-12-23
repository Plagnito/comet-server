// Paramètres → Avancé : extension navigateur, comptes mail externes, assistant IA, boîtes
// partagées et connecteur d'organisation.
import { useEffect, useState } from 'react';
import { api, getToken } from '../../api.js';
import { useAuth } from '../../auth.jsx';
import { generateBoxIdentity, wrapKeyFor, normalizeEmail } from '../../crypto.js';
import Icon from '../Icon.jsx';
import { fmtWhen } from './outils.js';
import { tr, locale } from '../../i18n.js';

export default function Avance({ onAccountsChanged }) {
  const { user } = useAuth();
  const [conn, setConn] = useState(null);       // état du connecteur (admin)
  const [connKey, setConnKey] = useState('');   // clé affichée une seule fois
  const [storagePath, setStoragePath] = useState('');
  const [connCles, setConnCles] = useState([]);  // clés du connecteur (sans secret)
  const [connDroits, setConnDroits] = useState([]);
  const [cleForm, setCleForm] = useState({ label: '', droits: [], expire: '' });
  const [cleErr, setCleErr] = useState('');


  const chargerCles = () => api.get('/connector/keys').then((r) => { setConnCles(r.cles); setConnDroits(r.droits); }).catch(() => {});
  useEffect(() => {
    if (!user.isAdmin) return;
    api.get('/connector/status').then((s) => { setConn(s); setStoragePath(s.storage?.path || ''); }).catch(() => {});
    chargerCles();
  }, [user.isAdmin]);

  async function creerCleConnecteur(e) {
    e.preventDefault(); setCleErr('');
    try {
      const r = await api.post('/connector/keys', {
        label: cleForm.label.trim() || 'Connecteur', droits: cleForm.droits,
        expireLe: cleForm.expire ? new Date(`${cleForm.expire}T23:59:59`).toISOString() : null,
      });
      setConnKey(r.key); setCleForm({ label: '', droits: [], expire: '' });
      chargerCles(); api.get('/connector/status').then(setConn).catch(() => {});
    } catch (err) { setCleErr(err.message); }
  }
  async function revoquerCleConnecteur(c) {
    if (!window.confirm(tr("Révoquer la clé « {label} » ? Le connecteur qui l'utilise perdra aussitôt l'accès.", { label: c.label }))) return;
    await api.del(`/connector/keys/${c.id}`); chargerCles(); api.get('/connector/status').then(setConn).catch(() => {});
  }
  const basculerDroit = (d) => setCleForm((f) => ({ ...f, droits: f.droits.includes(d) ? f.droits.filter((x) => x !== d) : [...f.droits, d] }));
  async function saveStorage(enabled) { const r = await api.put('/connector/config', { enabled, path: storagePath }); setConn((c) => ({ ...c, storage: r.storage })); }
  async function downloadConnector() {
    const res = await fetch('/api/connector/download', { headers: { Authorization: `Bearer ${getToken()}` } });
    const text = await res.text();
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    const a = document.createElement('a'); a.href = url; a.download = 'comet-connector.mjs'; a.click(); URL.revokeObjectURL(url);
  }

  const [pairCode, setPairCode] = useState('');
  async function genPairCode() { const r = await api.post('/extension/pair-code', {}); setPairCode(r.code); }
  const [extensions, setExtensions] = useState([]);
  useEffect(() => { api.get('/extension/appareils').then((r) => setExtensions(r.appareils || [])).catch(() => {}); }, []);
  async function deconnecterExtensions() {
    if (!window.confirm(tr("Déconnecter l’extension de tous les navigateurs ? Il faudra un nouveau code d’appairage pour la relier."))) return;
    try { await api.del('/extension/appareils'); setExtensions([]); } catch (err) { window.alert(err.message); }
  }

  // ── Comptes mail externes (IMAP/SMTP) ──
  const MAIL_PRESETS = {
    gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
    outlook: { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 },
    yahoo: { imapHost: 'imap.mail.yahoo.com', imapPort: 993, smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465 },
    autre: { imapHost: '', imapPort: 993, smtpHost: '', smtpPort: 465 },
  };
  const [mailAccounts, setMailAccounts] = useState([]);
  const [acctForm, setAcctForm] = useState({ provider: 'gmail', email: '', password: '', label: '', ...MAIL_PRESETS.gmail });
  const [acctBusy, setAcctBusy] = useState(false);
  const [acctErr, setAcctErr] = useState('');
  useEffect(() => { api.get('/accounts').then((r) => setMailAccounts(r.accounts)).catch(() => {}); }, []);
  const reloadAccounts = () => api.get('/accounts').then((r) => { setMailAccounts(r.accounts); onAccountsChanged?.(); }).catch(() => {});
  function setProvider(p) { setAcctForm((f) => ({ ...f, provider: p, ...MAIL_PRESETS[p] })); }

  // OAuth (Gmail/Outlook) : popup de consentement + retour par postMessage
  const [oauthReady, setOauthReady] = useState([]);
  useEffect(() => { api.get('/accounts/oauth/providers').then((r) => setOauthReady(r.configured || [])).catch(() => {}); }, []);
  useEffect(() => {
    const h = (e) => { if (e.data && e.data.comet === 'oauth-done') reloadAccounts(); };
    window.addEventListener('message', h);
    return () => window.removeEventListener('message', h);
  }, []);
  async function startOAuth(provider) {
    try {
      const { url } = await api.get(`/accounts/oauth/${provider}/start`);
      window.open(url, 'comet-oauth', 'width=520,height=680');
    } catch (err) { setAcctErr(err.message); }
  }

  // ── Assistant IA (via le connecteur, désactivé par défaut) ──
  // On garde l'état COMPLET (moteur joignable ou non) : activer l'interrupteur ne
  // suffit pas à faire exister un assistant, l'admin doit le voir tout de suite.
  const [ai, setAi] = useState({ enabled: false, ready: false, state: 'off', reason: null });
  const aiEnabled = !!ai.enabled;
  useEffect(() => { api.get('/assistant/status').then(setAi).catch(() => {}); }, []);
  async function toggleAi(v) { try { setAi(await api.post('/assistant/status', { enabled: v })); } catch (err) { window.alert(err.message); } }
  async function addAccount(e) {
    e.preventDefault(); setAcctErr(''); setAcctBusy(true);
    try { const r = await api.post('/accounts', acctForm); setMailAccounts((a) => [...a.filter((x) => x.id !== r.account.id), r.account]); onAccountsChanged?.(); setAcctForm({ provider: 'gmail', email: '', password: '', label: '', ...MAIL_PRESETS.gmail }); }
    catch (err) { setAcctErr(err.message); }
    setAcctBusy(false);
  }
  async function delAccount(a) { if (!window.confirm(tr("Déconnecter {email} ?", { email: a.email }))) return; await api.del(`/accounts/${a.id}`); setMailAccounts((l) => l.filter((x) => x.id !== a.id)); onAccountsChanged?.(); }
  async function syncAccount(a) { try { await api.post(`/accounts/${a.id}/sync`, {}); reloadAccounts(); } catch {} }

  // ── Boîtes aux lettres partagées (E2EE) ──
  const [boxes, setBoxes] = useState([]);
  const [boxForm, setBoxForm] = useState({ name: '', address: '', members: '' });
  const [boxBusy, setBoxBusy] = useState(false);
  const [boxErr, setBoxErr] = useState('');
  useEffect(() => { api.get('/shared').then((r) => setBoxes(r.boxes)).catch(() => {}); }, []);
  async function createBox(e) {
    e.preventDefault(); setBoxErr('');
    if (!boxForm.name.trim() || !boxForm.address.trim()) { setBoxErr(tr("Nom et adresse requis")); return; }
    setBoxBusy(true);
    try {
      // Membres = créateur + adresses saisies. On chiffre la clé de boîte pour chacun.
      const emails = [...new Set([normalizeEmail(user.email), ...boxForm.members.split(/[,;\s]+/).map(normalizeEmail).filter(Boolean)])];
      const { keys } = await api.get(`/users/keys?emails=${encodeURIComponent(emails.join(','))}`);
      const { publicKey, boxKey, wrappedPrivateKey } = await generateBoxIdentity();
      const members = {};
      for (const em of emails) if (keys[em]) members[em] = await wrapKeyFor(boxKey, keys[em]);
      if (!members[normalizeEmail(user.email)]) { setBoxErr(tr("Votre clé de chiffrement est indisponible")); setBoxBusy(false); return; }
      const r = await api.post('/shared', { name: boxForm.name.trim(), address: boxForm.address.trim(), publicKey, wrappedPrivateKey, members });
      setBoxes((b) => [...b, r.box]); setBoxForm({ name: '', address: '', members: '' });
    } catch (err) { setBoxErr(err.message || tr("Création impossible")); }
    setBoxBusy(false);
  }
  async function delBox(b) { if (!window.confirm(tr("Supprimer définitivement la boîte {address} et tout son contenu ?", { address: b.address }))) return; try { await api.del(`/shared/${b.id}`); setBoxes((l) => l.filter((x) => x.id !== b.id)); } catch (err) { window.alert(err.message); } }
  async function downloadExtension() {
    const res = await fetch('/api/extension/download', { headers: { Authorization: `Bearer ${getToken()}` } });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'comet-extension.zip'; a.click(); URL.revokeObjectURL(url);
  }

  return (
    <>
        {/* Options avancées */}
        <div className="ss-section ss-avance">
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 15 }}><Icon name="sliders" size={17} /> {tr("Options avancées")}</div>

          {/* Extension navigateur — capture des mots de passe (tous les utilisateurs) */}
          <div style={{ marginTop: 14 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="lock" size={16} /> {tr("Extension navigateur")}</div>
            <div className="setting-desc">{tr("Enregistre automatiquement les mots de passe saisis dans votre navigateur, <1>chiffrés vers votre clé publique</1>, puis importés dans le coffre-fort à l'ouverture. Le serveur ne les lit jamais.", null, [<b />])}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
              <button className="btn" onClick={downloadExtension}><Icon name="logout" size={15} style={{ transform: 'rotate(90deg)' }} /> {tr("Télécharger l'extension")}</button>
              <button className="btn ghost" onClick={genPairCode}>{tr("Générer un code d'appairage")}</button>
              {extensions.length > 0 && <button className="btn ghost" onClick={deconnecterExtensions}>{tr("Déconnecter l’extension ({n} reliée(s))", { n: extensions.length })}</button>}
            </div>
            {pairCode && (
              <div className="card" style={{ marginTop: 10, padding: 12 }}>
                <div className="setting-desc" style={{ margin: '0 0 6px' }}>{tr("Dans l'extension, saisissez ce code et l'adresse <1>{origin}</1> (valable 10 min) :", { origin: location.origin }, [<code />])}</div>
                <div className="secret-box" style={{ fontSize: 18, letterSpacing: 3, textAlign: 'center' }}>{pairCode}</div>
              </div>
            )}
            <div className="setting-desc" style={{ marginTop: 8 }}>{tr("Installation : décompressez le .zip, puis dans le navigateur → Extensions → mode développeur → « Charger l'extension non empaquetée ».")}</div>
          </div>

          {/* Comptes mail externes (IMAP/SMTP) */}
          <div style={{ marginTop: 18 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> {tr("Comptes mail externes")}</div>
            <div className="setting-desc">{tr("Connectez Gmail, Outlook ou toute boîte IMAP/SMTP pour <1>envoyer et recevoir</1> depuis Crymios. Ces messages ne sont <2>pas chiffrés de bout en bout</2> ; vos identifiants sont chiffrés au repos. Le courrier Crymios ↔ Crymios reste E2EE.", null, [<b />, <b />])}</div>

            {/* Connexion en un clic (OAuth) — sans mot de passe d'application */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
              <button type="button" className="btn ghost" disabled={!oauthReady.includes('gmail')} onClick={() => startOAuth('gmail')} title={oauthReady.includes('gmail') ? tr("Autoriser via Google") : tr("OAuth Google non configuré sur le serveur")}>
                <Icon name="mail" size={15} /> {tr("Connecter avec Google")}
              </button>
              <button type="button" className="btn ghost" disabled={!oauthReady.includes('outlook')} onClick={() => startOAuth('outlook')} title={oauthReady.includes('outlook') ? tr("Autoriser via Microsoft") : tr("OAuth Microsoft non configuré sur le serveur")}>
                <Icon name="mail" size={15} /> {tr("Connecter avec Microsoft")}
              </button>
            </div>
            <div className="hint" style={{ marginTop: 4 }}>
              {oauthReady.length ? tr("Recommandé : connexion sécurisée sans mot de passe d’application.") : tr("OAuth non configuré sur ce serveur — utilisez un mot de passe d’application ci-dessous.")}
            </div>

            <div className="card" style={{ marginTop: 10 }}>
              {mailAccounts.length === 0 && <div className="empty" style={{ padding: 16 }}>{tr("Aucun compte connecté.")}</div>}
              {mailAccounts.map((a) => (
                <div key={a.id} className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>{a.label || a.email}{a.oauth && <span className="pill" style={{ padding: '1px 7px', fontSize: 11 }}>{a.provider === 'gmail' ? tr("Google") : tr("Microsoft")}</span>}</div>
                    <div className="setting-desc" style={{ margin: 0 }}>{a.email}{a.accesPerdu ? tr(" · ⚠ accès perdu, à reconnecter") : a.lastError ? ' · ⚠ ' + a.lastError.slice(0, 40) : a.lastSync ? tr(" · synchronisé") : tr(" · jamais synchronisé")}</div>
                  </div>
                  {a.accesPerdu && a.oauth && (
                    <button type="button" className="btn ghost" disabled={!oauthReady.includes(a.provider)} onClick={() => startOAuth(a.provider)} title={a.lastError || ''}>{tr("Reconnecter")}</button>
                  )}
                  <button className="icon-btn" onClick={() => syncAccount(a)} title={tr("Synchroniser")}><Icon name="inbox" size={15} /></button>
                  <button className="icon-btn" onClick={() => delAccount(a)} title={tr("Déconnecter")}><Icon name="trash" size={15} /></button>
                </div>
              ))}
            </div>
            <form onSubmit={addAccount} style={{ marginTop: 10 }}>
              <div className="setting-desc" style={{ marginBottom: 6 }}>{tr("Fournisseur :")}
                {['gmail', 'outlook', 'yahoo', 'autre'].map((p) => <button type="button" key={p} className={`pill ${acctForm.provider === p ? 'active' : ''}`} style={{ marginLeft: 6, padding: '3px 10px' }} onClick={() => setProvider(p)}>{p}</button>)}
              </div>
              <input className="input" placeholder={tr("Adresse e-mail")} value={acctForm.email} onChange={(e) => setAcctForm({ ...acctForm, email: e.target.value })} />
              <input className="input" type="password" style={{ marginTop: 6 }} placeholder={tr("Mot de passe d'application")} value={acctForm.password} onChange={(e) => setAcctForm({ ...acctForm, password: e.target.value })} />
              {acctForm.provider === 'autre' && (
                <div className="row2" style={{ marginTop: 6 }}>
                  <div className="field"><label>{tr("Serveur IMAP")}</label><input value={acctForm.imapHost} onChange={(e) => setAcctForm({ ...acctForm, imapHost: e.target.value })} placeholder="imap.exemple.com" /></div>
                  <div className="field"><label>{tr("Serveur SMTP")}</label><input value={acctForm.smtpHost} onChange={(e) => setAcctForm({ ...acctForm, smtpHost: e.target.value })} placeholder="smtp.exemple.com" /></div>
                </div>
              )}
              {acctForm.provider === 'gmail' && <div className="hint" style={{ marginTop: 4 }}>{tr("Gmail exige un « mot de passe d'application » (compte avec 2FA activée).")}</div>}
              {acctErr && <div className="alert" style={{ marginTop: 8 }}>{acctErr}</div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={acctBusy}>{acctBusy ? tr("Connexion…") : tr("Connecter le compte")}</button>
            </form>
          </div>


          {/* Assistant IA (via connecteur, admin) */}
          {user.isAdmin && (
            <div style={{ marginTop: 18 }}>
              <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="comet" size={16} /> {tr("Assistant IA")}</div>
              <div className="setting-desc">{tr("Active un <1>assistant IA</1> dans Crymios (onglet <2>Assistant IA</2>). Il tourne <3>via le connecteur</3>, sur l'IA de votre organisation (ex. Ollama local) — <4>aucune donnée envoyée à un tiers</4>. Désactivé par défaut.", null, [<b />, <b />, <b />, <b />])}</div>
              <label className="check-row" style={{ marginTop: 8 }}>
                <input type="checkbox" checked={aiEnabled} onChange={(e) => toggleAi(e.target.checked)} />
                <span>{tr("Activer l'assistant IA (le connecteur doit tourner avec <1>--ai-url</1>)", null, [<code />])}</span>
              </label>
              {aiEnabled && (
                ai.ready
                  ? <div className="setting-desc" style={{ marginTop: 8 }}>{tr("✔ Moteur IA joignable via le connecteur — l'onglet <1>Assistant IA</1> est opérationnel.", null, [<b />])}</div>
                  : <div className="card" style={{ marginTop: 10, padding: 12, borderLeft: '3px solid var(--danger)' }}>
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>{tr("Activé, mais sans moteur")}</div>
                      <div className="setting-desc" style={{ margin: 0 }}>{ai.reason}</div>
                    </div>
              )}
            </div>
          )}

          {/* Boîtes aux lettres partagées (E2EE) */}
          <div style={{ marginTop: 18 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="users" size={16} /> {tr("Boîtes aux lettres partagées")}</div>
            <div className="setting-desc">{tr("Une adresse d'équipe (ex. <1>support@crymios.mail</1>) que <2>plusieurs membres</2> consultent et depuis laquelle ils répondent. <3>Chiffrée de bout en bout</3> : chaque membre reçoit la clé de la boîte, le serveur ne lit rien. Elle apparaît dans <4>Courrier</4>.", null, [<b />, <b />, <b />, <b />])}</div>
            <div className="card" style={{ marginTop: 10 }}>
              {boxes.length === 0 && <div className="empty" style={{ padding: 16 }}>{tr("Aucune boîte partagée.")}</div>}
              {boxes.map((b) => (
                <div key={b.id} className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{b.name} {b.role === 'owner' && <span className="pill" style={{ padding: '1px 7px', fontSize: 11 }}>{tr("propriétaire")}</span>}</div>
                    <div className="setting-desc" style={{ margin: 0 }}>{tr("{address} · {members} membre(s)", { address: b.address, members: b.members })}</div>
                  </div>
                  {b.role === 'owner' && <button className="icon-btn" onClick={() => delBox(b)} title={tr("Supprimer la boîte")}><Icon name="trash" size={15} /></button>}
                </div>
              ))}
            </div>
            <form onSubmit={createBox} style={{ marginTop: 10 }}>
              <div className="row2">
                <div className="field"><label>{tr("Nom")}</label><input value={boxForm.name} onChange={(e) => setBoxForm({ ...boxForm, name: e.target.value })} placeholder={tr("Support client")} /></div>
                <div className="field"><label>{tr("Adresse")}</label><input value={boxForm.address} onChange={(e) => setBoxForm({ ...boxForm, address: e.target.value })} placeholder="support@crymios.mail" /></div>
              </div>
              <div className="field" style={{ marginTop: 6 }}><label>{tr("Membres (e-mails internes)")}</label><input value={boxForm.members} onChange={(e) => setBoxForm({ ...boxForm, members: e.target.value })} placeholder="lea@crymios.mail, marc@crymios.mail" /></div>
              <div className="hint" style={{ marginTop: 4 }}>{tr("Vous êtes ajouté automatiquement comme propriétaire. Seuls des comptes Crymios (avec clé) peuvent être membres.")}</div>
              {boxErr && <div className="alert" style={{ marginTop: 8 }}>{boxErr}</div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={boxBusy}>{boxBusy ? tr("Création…") : tr("Créer la boîte partagée")}</button>
            </form>
          </div>

          {user.isAdmin && (
            <div style={{ marginTop: 18 }}>
              <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flow" size={16} /> {tr("Connecteur d'organisation")}</div>
              <div className="setting-desc">{tr("Un agent à installer sur un serveur de l'organisation. Il <1>archive toutes les données</1> (sauvegarde chiffrée), <2>crée automatiquement les salons de conférence</2> prévus à l'agenda et <3>prépare le stockage partagé</3>. Optionnel — l'application fonctionne sans.", null, [<b />, <b />, <b />])}</div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <button className="btn" onClick={downloadConnector}><Icon name="logout" size={15} style={{ transform: 'rotate(90deg)' }} /> {tr("Télécharger le connecteur")}</button>
              </div>

              {connKey && (
                <div className="card" style={{ marginTop: 10, padding: 12 }}>
                  <div className="setting-desc" style={{ margin: '0 0 6px' }}>{tr("<1>Clé générée — copiez-la maintenant</1> (elle ne sera plus affichée) :", null, [<b />])}</div>
                  <div className="secret-box" style={{ fontSize: 13, wordBreak: 'break-all' }}>{connKey}</div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button className="btn ghost" onClick={() => navigator.clipboard?.writeText(connKey).catch(() => {})}>{tr("Copier")}</button>
                    <button className="btn ghost" onClick={() => setConnKey('')}>{tr("J’ai copié la clé")}</button>
                  </div>
                  <div className="setting-desc" style={{ marginTop: 8, marginBottom: 0 }}>{tr("Lancez ensuite :{el1}<1>node comet-connector.mjs --server {origin} --key {v3}…</1>", { el1: <br />, origin: location.origin, v3: connKey.slice(0, 12) }, [<code />])}</div>
                </div>
              )}

              <div style={{ marginTop: 14 }}>
                <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Clés de connexion")}</div>
                <div className="setting-desc">{tr("Chaque clé n’ouvre que ce qu’on lui permet. Donnez à chaque connecteur la plus petite liste de droits dont il a besoin : l’export, par exemple, copie toute l’instance, y compris ce qui n’est pas chiffré (notes, contacts, agenda, tâches).")}</div>
                <div className="card" style={{ marginTop: 8 }}>
                  {connCles.length === 0 && <div className="empty" style={{ padding: 12 }}>{tr("Aucune clé : le connecteur ne peut pas se raccorder.")}</div>}
                  {connCles.map((c) => (
                    <div key={c.id} className="alias-row" style={{ opacity: c.active ? 1 : 0.55 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{c.label}{!c.active && (c.revoqueeLe ? tr(" · révoquée") : tr(" · expirée"))}</div>
                        <div className="hint" style={{ margin: 0 }}>
                          {tr("Droits : {v1} · dernière utilisation : {v2}{v3}", { v1: c.droits.join(', ') || 'aucun', v2: c.derniereUtilisation ? fmtWhen(c.derniereUtilisation) : 'jamais', v3: c.expireLe ? tr(" · expire le {v1}", { v1: new Date(c.expireLe).toLocaleDateString(locale()) }) : '' })}
                        </div>
                      </div>
                      {c.active && <button className="btn ghost" onClick={() => revoquerCleConnecteur(c)}>{tr("Révoquer")}</button>}
                    </div>
                  ))}
                </div>
                <form onSubmit={creerCleConnecteur} style={{ marginTop: 10 }}>
                  <div className="add-row" style={{ margin: '0 0 6px' }}>
                    <input placeholder={tr("Nom de la clé (ex. Serveur d’archives)")} value={cleForm.label} onChange={(e) => setCleForm({ ...cleForm, label: e.target.value })} />
                  </div>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                    {connDroits.map((d) => (
                      <label key={d} className="check-row" style={{ margin: 0 }}>
                        <input type="checkbox" checked={cleForm.droits.includes(d)} onChange={() => basculerDroit(d)} />
                        <span>{{ export: tr("Export de l’instance"), visio: tr("Salons de visio"), ia: tr("Assistant IA"), 'outils-pro': tr("Outils pro") }[d] || d}</span>
                      </label>
                    ))}
                  </div>
                  <div className="add-row" style={{ margin: '8px 0 0' }}>
                    <label className="hint" style={{ margin: 0, alignSelf: 'center' }}>{tr("Expire le (facultatif)")}</label>
                    <input type="date" value={cleForm.expire} onChange={(e) => setCleForm({ ...cleForm, expire: e.target.value })} />
                    <button className="btn" disabled={!cleForm.droits.length}>{tr("Créer la clé")}</button>
                  </div>
                  {cleErr && <div className="alert" style={{ marginTop: 8 }}>{cleErr}</div>}
                </form>
                {conn?.hasKey && (
                  <div className="setting-desc" style={{ marginTop: 8 }}>{tr("Dernière activité du connecteur : <1>{v1}</1>.", { v1: conn.lastSeen ? fmtWhen(conn.lastSeen) : tr("jamais connecté") }, [<b />])}</div>
                )}
              </div>

              <div style={{ marginTop: 14 }}>
                <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Espace de stockage partagé")}</div>
                <div className="setting-desc">{tr("Dossier que le connecteur prépare et maintient pour l'organisation.")}</div>
                <div className="add-row" style={{ margin: '8px 0' }}>
                  <input placeholder={tr("Chemin (ex. /srv/comet/partage)")} value={storagePath} onChange={(e) => setStoragePath(e.target.value)} />
                  <button className="btn" onClick={() => saveStorage(true)}>{tr("Enregistrer")}</button>
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={!!conn?.storage?.enabled} onChange={(e) => saveStorage(e.target.checked)} />
                  <span>{tr("Activer le stockage partagé")}</span>
                </label>
              </div>
            </div>
          )}
        </div>
    </>
  );
}
