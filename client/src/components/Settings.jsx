import { useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api.js';
import qrcode from 'qrcode-generator';
import { useAuth } from '../auth.jsx';
import { keyFingerprint, generateBoxIdentity, wrapKeyFor, normalizeEmail } from '../crypto.js';
import { hasPIN, setPIN, removePIN, getTimeoutMin, setTimeoutMin } from '../lock.js';
import { expediteursDeConfiance, imagesAutoActif, retirerConfiance, setImagesAuto } from './MailHtmlView.jsx';
import Icon from './Icon.jsx';
import ConservationCourrier from './ConservationCourrier.jsx';
import ArchiveUsb from './ArchiveUsb.jsx';
import RemiseDirecte from './RemiseDirecte.jsx';
import Apparence from './Apparence.jsx';
import BoxMaison from './BoxMaison.jsx';
import Demenagement from './Demenagement.jsx';
import { retentionText } from '../categories.js';
import { passkeysPossibles, creerPasskey, preuvePasskey, messagePasskey } from '../passkey.js';
import { copierCodesSecours, telechargerCodesSecours } from '../codes-secours.js';

// Découpe une clé en groupes de 4 (lisibilité). NB : ne PAS nommer « groups » —
// l'état des listes de diffusion `groups` masquerait ce helper dans le composant.
const groupDigits = (s) => (String(s || '').match(/.{1,4}/g) || []).join(' ');

// Sections de l'interface Paramètres (navigation à gauche).
const SETTINGS_SECTIONS = [
  { id: 'securite', label: 'Sécurité', icon: 'shield' },
  { id: 'courrier', label: 'Courrier', icon: 'mail' },
  { id: 'tri', label: 'Tri et catégories', icon: 'flag' },
  { id: 'confidentialite', label: 'Confidentialité', icon: 'lock' },
  { id: 'bureau', label: 'Application de bureau', icon: 'comet', desktop: true },
  { id: 'apparence', label: 'Apparence', icon: 'sun' },
  { id: 'federation', label: 'Autres serveurs', icon: 'mail', federation: true },
  { id: 'avance', label: 'Avancé', icon: 'sliders' },
];

function deviceLabel(ua = '') {
  const b = /Edg/.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Navigateur';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} · ${os}` : b;
}
const fmtWhen = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '');

// Champs d'une catégorie (création et modification) : nom, couleur, conservation.
function CatFields({ f, set, cats, selfFolder = null, colors }) {
  const targets = cats.filter((c) => c.folder !== selfFolder);
  const sansDuree = f.retentionDays === '';
  return (
    <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Nom : Newsletters, Factures, Réseaux sociaux…" maxLength={40} value={f.name} onChange={(e) => set({ ...f, name: e.target.value })} />
        <div className="cat-colors" role="radiogroup" aria-label="Couleur">
          {colors.map((col) => (
            <button key={col} type="button" role="radio" aria-checked={f.color === col} aria-label={col} className={`cat-swatch ${f.color === col ? 'on' : ''}`} style={{ background: col }} onClick={() => set({ ...f, color: col })} />
          ))}
        </div>
      </div>
      <div className="setting-desc" style={{ margin: '8px 0 0', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Après
          <input className="input" type="number" min="1" max="3650" placeholder="—" style={{ width: 72, padding: '5px 8px' }} value={f.retentionDays} onChange={(e) => set({ ...f, retentionDays: e.target.value.replace(/[^0-9]/g, '') })} />
          jours
        </label>
        <select value={f.retentionAction} disabled={sansDuree} onChange={(e) => set({ ...f, retentionAction: e.target.value })}>
          <option value="trash">supprimer (corbeille)</option>
          <option value="move">déplacer vers…</option>
        </select>
        {f.retentionAction === 'move' && (
          <select value={f.retentionTarget} disabled={sansDuree} onChange={(e) => set({ ...f, retentionTarget: e.target.value })}>
            <option value="archive">Archives</option>
            <option value="inbox">Boîte de réception</option>
            {targets.length > 0 && <optgroup label="Catégories">{targets.map((c) => <option key={c.id} value={c.folder}>{c.name}</option>)}</optgroup>}
          </select>
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={f.keepStarred} onChange={(e) => set({ ...f, keepStarred: e.target.checked })} /> Garder les messages étoilés</label>
      </div>
      {sansDuree && <div className="setting-desc" style={{ margin: '4px 0 0' }}>Sans durée, les messages sont conservés indéfiniment.</div>}
    </>
  );
}

export default function Settings({ onClose, onAccountsChanged, section = null }) {
  const { user, refreshUser, myPublicKey, resetPassword, acceptSession, preuveMotDePasse } = useAuth();
  const [pin1, setPin1] = useState('');
  const [pin2, setPin2] = useState('');
  const [pinSet, setPinSet] = useState(hasPIN());
  const [lockMin, setLockMin] = useState(getTimeoutMin());
  const [pinErr, setPinErr] = useState('');
  // Images distantes des courriers : réglage local à cet appareil (il n'a aucun sens côté
  // serveur — c'est le navigateur qui émet, ou non, la requête).
  const [imgAuto, setImgAuto] = useState(imagesAutoActif);
  function toggleImgAuto(v) { setImagesAuto(v); setImgAuto(v); }
  const [trusted, setTrusted] = useState(expediteursDeConfiance);
  const [fp, setFp] = useState('');

  useEffect(() => { keyFingerprint(myPublicKey).then(setFp); }, [myPublicKey]);
  const [fedEtat, setFedEtat] = useState(null); // fédération entre serveurs Crymios
  useEffect(() => { api.get('/federation/etat').then(setFedEtat).catch(() => {}); }, []);

  async function enablePIN() {
    setPinErr('');
    if (pin1.length < 4) return setPinErr('4 chiffres minimum.');
    if (pin1 !== pin2) return setPinErr('Les codes ne correspondent pas.');
    await setPIN(pin1); setTimeoutMin(lockMin); setPinSet(true); setPin1(''); setPin2('');
  }
  function disablePIN() { removePIN(); setPinSet(false); }
  function changeLockMin(m) { setLockMin(m); setTimeoutMin(m); }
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
  // Passkeys (second facteur, à côté du code) : la liste, la preuve par passkey déjà faite
  // pour l'étape en cours, le nom de la nouvelle et celle qu'on supprime.
  const [passkeys, setPasskeys] = useState([]);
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

  const [aliases, setAliases] = useState([]);
  const [aliasLabel, setAliasLabel] = useState('');
  // Adresse de contact externe : `undefined` = pas encore su, `null` = injoignable.
  // Les trois cas sont DISTINCTS à l'écran — « je ne sais pas » ne doit pas se lire
  // comme « vous n'en avez pas ».
  const [extAdr, setExtAdr] = useState(undefined);
  const [copied, setCopied] = useState('');
  const [sessions, setSessions] = useState([]);
  const [sig, setSig] = useState(user.signature || '');
  const [sigSaved, setSigSaved] = useState(false);
  const [away, setAway] = useState(user.away || { enabled: false, message: '', until: null });
  const [listed, setListed] = useState(user.listed !== false);
  const isDesktop = !!(typeof window !== 'undefined' && window.cometDesktop && window.cometDesktop.isDesktop);
  const [autoStart, setAutoStart] = useState(false);
  const [sec, setSec] = useState(section || 'securite');
  const [dlDir, setDlDir] = useState('');
  const [torrent, setTorrent] = useState({ enabled: false, retentionDays: 7, maxDownloads: 0 });
  const [tpls, setTpls] = useState([]);
  const [tplForm, setTplForm] = useState({ name: '', subject: '', body: '' });
  const [groups, setGroups] = useState([]);
  const [grpForm, setGrpForm] = useState({ name: '', members: '' });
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

  useEffect(() => { if (isDesktop) window.cometDesktop.getAutoStart().then((v) => setAutoStart(!!v)).catch(() => {}); }, [isDesktop]);
  async function toggleAutoStart(v) { setAutoStart(v); try { const r = await window.cometDesktop.setAutoStart(v); setAutoStart(!!r); } catch { setAutoStart(!v); } }
  useEffect(() => { if (isDesktop && window.cometDesktop.downloads) window.cometDesktop.downloads.get().then((d) => setDlDir(d || '')).catch(() => {}); }, [isDesktop]);
  async function chooseDlDir() { try { setDlDir((await window.cometDesktop.downloads.choose()) || ''); } catch {} }
  async function clearDlDir() { try { await window.cometDesktop.downloads.clear(); setDlDir(''); } catch {} }
  useEffect(() => { if (isDesktop && window.cometDesktop.torrent) window.cometDesktop.torrent.get().then(setTorrent).catch(() => {}); }, [isDesktop]);
  async function saveTorrent(patch) { setTorrent((t) => ({ ...t, ...patch })); try { const r = await window.cometDesktop.torrent.set(patch); setTorrent(r); } catch {} }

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
    if (!window.confirm(`Révoquer la clé « ${c.label} » ? Le connecteur qui l'utilise perdra aussitôt l'accès.`)) return;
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
  async function delAccount(a) { if (!window.confirm(`Déconnecter ${a.email} ?`)) return; await api.del(`/accounts/${a.id}`); setMailAccounts((l) => l.filter((x) => x.id !== a.id)); onAccountsChanged?.(); }
  async function syncAccount(a) { try { await api.post(`/accounts/${a.id}/sync`, {}); reloadAccounts(); } catch {} }

  // ── Boîtes aux lettres partagées (E2EE) ──
  const [boxes, setBoxes] = useState([]);
  const [boxForm, setBoxForm] = useState({ name: '', address: '', members: '' });
  const [boxBusy, setBoxBusy] = useState(false);
  const [boxErr, setBoxErr] = useState('');
  useEffect(() => { api.get('/shared').then((r) => setBoxes(r.boxes)).catch(() => {}); }, []);
  async function createBox(e) {
    e.preventDefault(); setBoxErr('');
    if (!boxForm.name.trim() || !boxForm.address.trim()) { setBoxErr('Nom et adresse requis'); return; }
    setBoxBusy(true);
    try {
      // Membres = créateur + adresses saisies. On chiffre la clé de boîte pour chacun.
      const emails = [...new Set([normalizeEmail(user.email), ...boxForm.members.split(/[,;\s]+/).map(normalizeEmail).filter(Boolean)])];
      const { keys } = await api.get(`/users/keys?emails=${encodeURIComponent(emails.join(','))}`);
      const { publicKey, boxKey, wrappedPrivateKey } = await generateBoxIdentity();
      const members = {};
      for (const em of emails) if (keys[em]) members[em] = await wrapKeyFor(boxKey, keys[em]);
      if (!members[normalizeEmail(user.email)]) { setBoxErr('Votre clé de chiffrement est indisponible'); setBoxBusy(false); return; }
      const r = await api.post('/shared', { name: boxForm.name.trim(), address: boxForm.address.trim(), publicKey, wrappedPrivateKey, members });
      setBoxes((b) => [...b, r.box]); setBoxForm({ name: '', address: '', members: '' });
    } catch (err) { setBoxErr(err.message || 'Création impossible'); }
    setBoxBusy(false);
  }
  async function delBox(b) { if (!window.confirm(`Supprimer définitivement la boîte ${b.address} et tout son contenu ?`)) return; try { await api.del(`/shared/${b.id}`); setBoxes((l) => l.filter((x) => x.id !== b.id)); } catch (err) { window.alert(err.message); } }

  // ── Tri : catégories (dossiers personnels + conservation) et règles ──
  const CAT_COLORS = ['#5b6cff', '#16a34a', '#d97706', '#dc2626', '#0891b2', '#9333ea', '#64748b'];
  const emptyCat = { name: '', color: CAT_COLORS[0], retentionDays: '', retentionAction: 'trash', retentionTarget: 'archive', keepStarred: true };
  const [cats, setCats] = useState([]);
  const [catForm, setCatForm] = useState(emptyCat);
  const [catEdit, setCatEdit] = useState(null); // { id, ...formulaire } de la catégorie en cours d'édition
  const [catErr, setCatErr] = useState('');
  const loadCats = () => api.get('/categories').then((r) => setCats(r.categories)).catch(() => {});
  useEffect(() => { loadCats(); }, []);
  // Le formulaire porte une durée vide = « conserver indéfiniment ».
  const catPayload = (f) => ({
    name: f.name, color: f.color, keepStarred: f.keepStarred,
    retentionDays: f.retentionDays === '' ? null : Number(f.retentionDays),
    retentionAction: f.retentionDays === '' ? null : f.retentionAction,
    retentionTarget: f.retentionAction === 'move' ? f.retentionTarget : null,
  });
  async function addCat(e) {
    e.preventDefault(); setCatErr('');
    if (!catForm.name.trim()) return;
    try { await api.post('/categories', catPayload(catForm)); setCatForm(emptyCat); await loadCats(); onAccountsChanged?.(); }
    catch (err) { setCatErr(err.message); }
  }
  function startEditCat(c) {
    setCatErr('');
    setCatEdit({ id: c.id, name: c.name, color: c.color, keepStarred: c.keepStarred,
      retentionDays: c.retentionDays ? String(c.retentionDays) : '', retentionAction: c.retentionAction || 'trash',
      retentionTarget: c.retentionTarget || 'archive' });
  }
  async function saveCat(e) {
    e.preventDefault(); setCatErr('');
    try { await api.patch(`/categories/${catEdit.id}`, catPayload(catEdit)); setCatEdit(null); await loadCats(); onAccountsChanged?.(); }
    catch (err) { setCatErr(err.message); }
  }
  async function delCat(c) {
    const n = c.total ? ` Ses ${c.total} message(s) retourneront dans la boîte de réception.` : '';
    if (!window.confirm(`Supprimer la catégorie « ${c.name} » ?${n}`)) return;
    await api.del(`/categories/${c.id}`);
    await loadCats(); api.get('/rules').then((r) => setRules(r.rules)).catch(() => {}); onAccountsChanged?.();
  }

  const [rules, setRules] = useState([]);
  const emptyRule = { matchFrom: '', matchSubject: '', actionFolder: '', actionStar: false, actionRead: false };
  const [ruleForm, setRuleForm] = useState(emptyRule);
  const [ruleMsg, setRuleMsg] = useState('');
  useEffect(() => { api.get('/rules').then((r) => setRules(r.rules)).catch(() => {}); }, []);
  async function addRule(e) {
    e.preventDefault(); setRuleMsg('');
    if (!ruleForm.matchFrom.trim() && !ruleForm.matchSubject.trim()) return;
    try { const r = await api.post('/rules', ruleForm); setRules((l) => [...l, r.rule]); setRuleForm(emptyRule); }
    catch (err) { setRuleMsg(err.message); }
  }
  async function delRule(rl) { await api.del(`/rules/${rl.id}`); setRules((l) => l.filter((x) => x.id !== rl.id)); }
  async function toggleRule(rl) { const r = await api.patch(`/rules/${rl.id}`, { enabled: !rl.enabled }); setRules((l) => l.map((x) => (x.id === rl.id ? r.rule : x))); }
  async function applyRule(rl) {
    const r = await api.post(`/rules/${rl.id}/apply`);
    setRuleMsg(r.moved ? `${r.moved} message(s) de la boîte de réception rangé(s).` : 'Aucun message de la boîte de réception ne correspond.');
    await loadCats(); onAccountsChanged?.();
  }
  const folderName = (f) => (f === 'archive' ? 'Archives' : f === 'trash' ? 'Corbeille' : f === 'inbox' ? 'Boîte de réception' : cats.find((c) => c.folder === f)?.name || 'catégorie supprimée');
  const ruleWhen = (rl) => [
    rl.matchFrom && <span key="f">De <span className="alias-email">{rl.matchFrom}</span></span>,
    rl.matchSubject && <span key="s">Objet contient <span className="alias-email">{rl.matchSubject}</span></span>,
  ].filter(Boolean).reduce((acc, x, i) => (i ? [...acc, ' et ', x] : [x]), []);
  const ruleActions = (rl) => [rl.actionFolder && (rl.actionFolder === 'trash' ? 'Corbeille' : rl.actionFolder === 'archive' ? 'Archiver' : `Classer dans « ${folderName(rl.actionFolder)} »`), rl.actionStar && 'Étoiler', rl.actionRead && 'Marquer lu'].filter(Boolean).join(' · ') || 'Aucune action';
  async function downloadExtension() {
    const res = await fetch('/api/extension/download', { headers: { Authorization: `Bearer ${getToken()}` } });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'comet-extension.zip'; a.click(); URL.revokeObjectURL(url);
  }

  const enabled = user.twoFactorEnabled;

  async function saveSig() {
    await api.patch('/auth/profile', { signature: sig });
    await refreshUser();
    setSigSaved(true); setTimeout(() => setSigSaved(false), 1500);
  }

  const loadSessions = () => api.get('/auth/sessions').then((r) => setSessions(r.sessions)).catch(() => {});
  const loadPasskeys = () => api.get('/auth/passkeys').then((r) => setPasskeys(r.passkeys || [])).catch(() => {});
  useEffect(() => {
    api.get('/aliases').then((r) => setAliases(r.aliases)).catch(() => {});
    api.get('/templates').then((r) => setTpls(r.templates)).catch(() => {});
    api.get('/groups').then((r) => setGroups(r.groups)).catch(() => {});
    loadSessions();
    loadPasskeys();
  }, []);

  async function revokeSession(s) { await api.del(`/auth/sessions/${s.id}`); loadSessions(); }
  async function revokeOthers() { await api.post('/auth/sessions/revoke-others'); loadSessions(); }
  async function saveAway() { const r = await api.patch('/auth/profile', { away }); setAway(r.user.away); await refreshUser(); }
  async function toggleListed(v) { setListed(v); try { const r = await api.patch('/auth/profile', { listed: v }); setListed(r.user.listed); await refreshUser(); } catch { setListed(!v); } }
  async function addTpl() {
    if (!tplForm.name.trim()) return;
    const r = await api.post('/templates', tplForm);
    setTpls((t) => [...t, r.template]); setTplForm({ name: '', subject: '', body: '' });
  }
  async function delTpl(t) { await api.del(`/templates/${t.id}`); setTpls((l) => l.filter((x) => x.id !== t.id)); }
  async function addGroup() {
    if (!grpForm.name.trim()) return;
    const members = grpForm.members.split(/[,;\s]+/).filter(Boolean);
    const r = await api.post('/groups', { name: grpForm.name, members });
    setGroups((g) => [r.group, ...g]); setGrpForm({ name: '', members: '' });
  }
  async function delGroup(g) { await api.del(`/groups/${g.id}`); setGroups((l) => l.filter((x) => x.id !== g.id)); }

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
      if (newPassword !== newPasswordAgain || !resetConfirmed) throw new Error('Confirmez le nouveau mot de passe et l’effacement.');
      await resetPassword(newPassword, { currentPassword: password, currentCode, confirm: resetConfirmed });
      cancelSecurity(); window.alert('Votre identité de chiffrement a été remplacée et votre courrier personnel effacé. Les anciennes sessions sont révoquées.');
    } catch (error) { setError(error.message); }
    setBusy(false);
  }

  async function genAlias() {
    const r = await api.post('/aliases', { label: aliasLabel });
    setAliases((a) => [r.alias, ...a]); setAliasLabel('');
  }
  async function toggleAlias(a) {
    const r = await api.patch(`/aliases/${a.id}`, { active: !a.active });
    setAliases((list) => list.map((x) => (x.id === a.id ? r.alias : x)));
  }
  async function delAlias(a) {
    await api.del(`/aliases/${a.id}`);
    setAliases((list) => list.filter((x) => x.id !== a.id));
  }
  function copy(text) { navigator.clipboard?.writeText(text); setCopied(text); setTimeout(() => setCopied(''), 1200); }

  // Le second facteur d'une preuve : code (ou code de secours), ou passkey de cet appareil.
  const facteur = preuvePk
    ? <div className="setting-desc" style={{ marginTop: 10 }}>Passkey vérifiée. <button type="button" className="btn ghost" style={{ marginLeft: 6 }} onClick={() => setPreuvePk(null)}>Utiliser un code</button></div>
    : (<>
      <input className="input" value={currentCode} onChange={(e) => setCurrentCode(e.target.value)} placeholder="Code 2FA actuel ou code de récupération" style={{ marginTop: 10 }} />
      {passkeyIci && <button type="button" className="btn ghost" style={{ marginTop: 8 }} disabled={busy} onClick={prouverParPasskey}>Utiliser une passkey à la place</button>}
    </>);
  const facteurPret = !!(preuvePk || currentCode);

  // Sous-flux 2FA (prend tout le modal)
  if (step !== 'idle') {
    return (
      <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        <div className="modal" style={{ maxWidth: 520 }}>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="shield" size={18} /> {step === 'reset' ? 'Remplacer l’identité de chiffrement' : step === 'passkey-ajout' ? 'Ajouter une passkey' : step === 'passkey-suppr' ? 'Supprimer une passkey' : 'Double authentification'}</h3>
          {error && <div className="alert" style={{ marginTop: 14 }}>{error}</div>}

          {step === 'reauth' && (<>
            <p className="setting-desc">Confirmez votre identité avant de préparer l’authentificateur. Le facteur actuel reste actif jusqu’à validation du nouveau.</p>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mot de passe actuel" autoComplete="current-password" />
            {enabled && facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>Annuler</button><button className="btn" disabled={busy || !password || (enabled && !facteurPret)} onClick={startSetup}>Continuer</button></div>
          </>)}

          {step === 'passkey-ajout' && (<>
            <p className="setting-desc">Une passkey remplace le code à 6 chiffres à la connexion : Windows Hello, l’empreinte ou le visage de votre téléphone, ou une clé de sécurité. Votre mot de passe reste nécessaire, car c’est lui qui déverrouille votre courrier.</p>
            <p className="setting-desc">Le code de votre application d’authentification reste actif : l’app Android ne sait pas encore utiliser une passkey.</p>
            <input className="input" value={nomPk} onChange={(e) => setNomPk(e.target.value.slice(0, 60))} placeholder="Nom de la passkey (facultatif, ex. PC du bureau)" />
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mot de passe actuel" autoComplete="current-password" style={{ marginTop: 10 }} />
            {facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>Annuler</button><button className="btn" disabled={busy || !password || !facteurPret} onClick={ajouterPasskey}>{busy ? 'En attente de la passkey…' : 'Créer la passkey'}</button></div>
          </>)}

          {step === 'passkey-suppr' && ciblePk && (<>
            <p className="setting-desc">La passkey « {ciblePk.nom} » ne servira plus à vous connecter. Confirmez avec votre mot de passe et votre second facteur.</p>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mot de passe actuel" autoComplete="current-password" />
            {facteur}
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>Annuler</button><button className="btn" style={{ background: 'var(--danger)' }} disabled={busy || !password || !facteurPret} onClick={supprimerPasskey}>Supprimer</button></div>
          </>)}

          {step === 'reset' && (<>
            <p className="setting-desc"><b>Cette opération efface définitivement votre courrier personnel et remplace votre clé.</b> Elle ne sert pas à changer un mot de passe tout en conservant le courrier.</p>
            <p className="setting-desc">{enabled ? 'Confirmez avec votre facteur actuel ou un code de récupération à usage unique.' : 'Votre mot de passe actuel est requis. Sans lui et sans facteur indépendant déjà configuré, aucune récupération autonome n’est possible.'}</p>
            {enabled
              ? <input className="input" value={currentCode} onChange={(e) => setCurrentCode(e.target.value)} placeholder="Code 2FA actuel ou code de récupération" />
              : <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mot de passe actuel" autoComplete="current-password" />}
            <input className="input" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Nouveau mot de passe" autoComplete="new-password" style={{ marginTop: 10 }} />
            <input className="input" type="password" value={newPasswordAgain} onChange={(e) => setNewPasswordAgain(e.target.value)} placeholder="Répétez le nouveau mot de passe" autoComplete="new-password" style={{ marginTop: 10 }} />
            <label style={{ display: 'flex', gap: 8, marginTop: 14 }}><input type="checkbox" checked={resetConfirmed} onChange={(e) => setResetConfirmed(e.target.checked)} /> Je confirme la perte définitive de mon courrier.</label>
            <div className="modal-foot"><button className="btn ghost" onClick={cancelSecurity}>Annuler</button><button className="btn" style={{ background: 'var(--danger)' }} disabled={busy || !resetConfirmed || !newPassword || newPassword !== newPasswordAgain || (enabled ? !currentCode : !password)} onClick={replaceIdentity}>Effacer et remplacer</button></div>
          </>)}

          {step === 'setup' && (<>
            <p className="setting-desc">1. Scannez ce QR code avec votre application d'authentification, ou ajoutez la clé manuellement (ou le lien <code>otpauth://</code>) :</p>
            <div ref={qrRef} style={{ background: '#fff', borderRadius: 12, padding: 10, display: 'inline-block', marginBottom: 12 }} />
            <div className="secret-box">{groupDigits(secret)}</div>
            <textarea className="otpauth" readOnly value={otpauth} onFocus={(e) => e.target.select()} />
            <p className="setting-desc">2. Saisissez le code à 6 chiffres généré :</p>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" inputMode="numeric" autoFocus />
            <div className="modal-foot">
              <button className="btn ghost" onClick={cancelSecurity}>Annuler</button>
              <button className="btn" disabled={busy || code.length < 6} onClick={confirmEnable}>Confirmer l'activation</button>
            </div>
          </>)}

          {step === 'recovery' && (<>
            <p className="setting-desc">2FA activée. <b>Conservez ces codes de récupération</b> (usage unique) :</p>
            <div className="recovery-grid">{recovery.map((c) => <code key={c}>{c}</code>)}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn ghost" onClick={() => copierCodesSecours(recovery).then(() => { setCopied('codes-secours'); setTimeout(() => setCopied(''), 1500); }).catch(() => {})}>{copied === 'codes-secours' ? 'Copiés' : 'Copier'}</button>
              <button className="btn ghost" onClick={() => telechargerCodesSecours(recovery, user.email)}>Télécharger (.txt)</button>
            </div>
            <div className="modal-foot"><button className="btn" onClick={cancelSecurity}>J'ai noté mes codes</button></div>
          </>)}

          {step === 'disable' && (<>
            {passkeys.length > 0 && <div className="alert" style={{ marginTop: 10 }}>Supprimez d’abord vos passkeys : elles s’ajoutent au code, elles ne le remplacent pas encore.</div>}
            <p className="setting-desc">Confirmez avec votre mot de passe actuel et un code 2FA (ou de récupération) :</p>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code à 6 chiffres" style={{ marginBottom: 10 }} inputMode="numeric" />
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mot de passe" />
            <div className="modal-foot">
              <button className="btn ghost" onClick={cancelSecurity}>Annuler</button>
              <button className="btn" style={{ background: 'var(--danger)' }} disabled={busy} onClick={disable}>Désactiver la 2FA</button>
            </div>
          </>)}
        </div>
      </div>
    );
  }

  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="settings-modal">
        <aside className="settings-nav">
          <div className="settings-nav-title">Paramètres</div>
          {SETTINGS_SECTIONS.filter((s) => (!s.desktop || isDesktop) && (!s.federation || fedEtat?.active)).map((s) => (
            <button key={s.id} className={`settings-nav-item ${sec === s.id ? 'active' : ''}`} onClick={() => setSec(s.id)}>
              <Icon name={s.icon} size={16} /> {s.label}
            </button>
          ))}
          <div className="settings-nav-spacer" />
          <button className="settings-nav-item" onClick={onClose}><Icon name="close" size={16} /> Fermer</button>
        </aside>
        <div className="settings-body" data-sec={sec}>


        {/* 2FA */}
        <div className="setting-row ss-section ss-securite">
          <div>
            <div className="setting-title">Double authentification (2FA)</div>
            <div className="setting-desc">Un code temporel en plus du mot de passe à la connexion.</div>
          </div>
          <span className={`badge ${enabled ? 'on' : ''}`}>{enabled ? 'Activée' : 'Désactivée'}</span>
          {enabled
            ? <button className="btn ghost" style={{ marginLeft: 10 }} onClick={() => setStep('disable')}>Désactiver</button>
            : <button className="btn" style={{ marginLeft: 10 }} disabled={busy} onClick={() => setStep('reauth')}>Activer</button>}
        </div>

        {/* Passkeys */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title">Passkeys</div>
          <div className="setting-desc">{enabled
            ? 'À la connexion, une passkey remplace le code à 6 chiffres : Windows Hello, l’empreinte ou le visage de votre téléphone, une clé de sécurité. Le mot de passe reste demandé : c’est lui qui déverrouille votre courrier.'
            : 'Activez d’abord la double authentification : une passkey s’ajoute au code, elle ne le remplace pas encore (l’app Android utilise encore le code).'}</div>
          {passkeys.map((p) => (
            <div key={p.id} className="setting-row" style={{ padding: '8px 0' }}>
              <div>
                <div className="setting-title" style={{ fontSize: 14 }}>{p.nom}{p.sauvegardee && <span className="badge" style={{ marginLeft: 8 }}>synchronisée</span>}</div>
                <div className="setting-desc">Ajoutée le {new Date(`${p.creee}Z`).toLocaleDateString()}{p.derniereUtilisation ? ` · utilisée le ${new Date(`${p.derniereUtilisation}Z`).toLocaleDateString()}` : ' · jamais utilisée'}{!p.ici && ` · pour ${p.domaine} seulement`}</div>
              </div>
              <button className="btn ghost" style={{ marginLeft: 'auto' }} onClick={() => { cancelSecurity(); setCiblePk(p); setStep('passkey-suppr'); }}>Supprimer</button>
            </div>
          ))}
          {enabled && (passkeysPossibles()
            ? <button className="btn" style={{ marginTop: 8 }} onClick={() => { cancelSecurity(); setStep('passkey-ajout'); }}>Ajouter une passkey</button>
            : <div className="setting-desc">Ce navigateur ne sait pas créer de passkey.</div>)}
        </div>

        {/* Verrou de l'application */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title">Clé de chiffrement et connexion</div>
          <p className="setting-desc">Le jeton et la clé déverrouillée restent uniquement dans cette fenêtre. Recharger ou fermer demande une reconnexion.</p>
          {enabled && <button className="btn ghost" onClick={() => { cancelSecurity(); setStep('reauth'); }}>Remplacer l’authentificateur</button>}
          <button className="btn ghost" style={{ marginLeft: enabled ? 10 : 0 }} onClick={() => { cancelSecurity(); setStep('reset'); }}>Remplacer la clé et effacer mon courrier…</button>
        </div>

        {/* Verrou de l'application */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="lock" size={16} /> Verrou de l'application</div>
          <div className="setting-desc">Protège l'accès par un code PIN (verrouillage après inactivité ou à la demande).</div>
          {pinErr && <div className="alert" style={{ marginTop: 8 }}>{pinErr}</div>}
          {!pinSet ? (
            <>
              <div className="row2" style={{ marginTop: 8 }}>
                <div className="field"><label>Code PIN</label><input type="password" inputMode="numeric" value={pin1} onChange={(e) => setPin1(e.target.value)} placeholder="••••" /></div>
                <div className="field"><label>Confirmer</label><input type="password" inputMode="numeric" value={pin2} onChange={(e) => setPin2(e.target.value)} placeholder="••••" /></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
                <label className="setting-desc" style={{ margin: 0 }}>Verrouiller après <select value={lockMin} onChange={(e) => setLockMin(Number(e.target.value))} style={{ marginLeft: 6 }}><option value={0}>jamais</option><option value={1}>1 min</option><option value={5}>5 min</option><option value={15}>15 min</option></select></label>
                <button className="btn" style={{ marginLeft: 'auto' }} onClick={enablePIN}>Activer le verrou</button>
              </div>
            </>
          ) : (
            <div className="setting-row">
              <div><div className="setting-title">Verrou actif</div><div className="setting-desc">Verrouillage {lockMin > 0 ? `après ${lockMin} min d'inactivité` : 'manuel uniquement'}.</div></div>
              <select value={lockMin} onChange={(e) => changeLockMin(Number(e.target.value))}><option value={0}>jamais</option><option value={1}>1 min</option><option value={5}>5 min</option><option value={15}>15 min</option></select>
              <button className="btn ghost" style={{ marginLeft: 8 }} onClick={disablePIN}>Retirer</button>
            </div>
          )}
        </div>

        {/* Empreinte de sécurité */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="badge" size={16} /> Empreinte de sécurité</div>
          <div className="setting-desc">Comparez ce nombre avec vos correspondants (par un autre canal) pour vérifier qu'aucune clé n'a été substituée (anti-MITM).</div>
          <div className="secret-box" style={{ fontSize: 15, letterSpacing: 1 }}>{fp}</div>
        </div>

        {/* Fédération : joignable depuis les autres serveurs Comet */}
        {fedEtat?.active && (
          <div className="ss-section ss-federation" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> Autres serveurs Crymios</div>
            {fedEtat.adresse
              ? <div className="setting-desc">Depuis un autre serveur Crymios, on vous écrit à <b>{fedEtat.adresse}</b> — chiffré de bout en bout, livré directement de serveur à serveur, sans intermédiaire.</div>
              : <div className="setting-desc">Votre adresse n'est pas joignable depuis les autres serveurs Crymios (seuls les comptes en @crymios.mail, @comet.mail ou @{fedEtat.domaine} le sont).</div>}
            <div className="setting-desc" style={{ marginTop: 8 }}>Empreinte de ce serveur ({fedEtat.domaine}) — celle que les autres serveurs mémorisent :</div>
            <div className="secret-box" style={{ fontSize: 14, letterSpacing: 1 }}>{fedEtat.empreinteServeur}</div>
            <Demenagement adresse={fedEtat.adresse} facteurRequis={enabled} passkeyIci={passkeyIci} />
          </div>
        )}
        {fedEtat?.erreur && <div className="hint" style={{ color: 'var(--danger)', marginTop: 8 }}>Fédération indisponible : {fedEtat.erreur}</div>}

        {/* Tableau de bord confidentialité */}
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="shield" size={16} /> Confidentialité — ce que le serveur voit</div>
          <div className="privacy-grid">
            <div className="priv ok"><Icon name="check" size={15} /> Contenu des mails : <b>chiffré de bout en bout</b> (serveur aveugle)</div>
            <div className="priv ok"><Icon name="check" size={15} /> Pièces jointes (en ligne) : <b>P2P</b> — jamais sur le serveur</div>
            <div className="priv ok"><Icon name="check" size={15} /> Coffre-fort & brouillons : <b>chiffrés</b></div>
            <div className="priv ok"><Icon name="check" size={15} /> Clé privée : <b>jamais transmise en clair</b></div>
            <div className="priv warn"><Icon name="clock" size={15} /> Métadonnées (expéditeur, destinataires, date) : <b>visibles du serveur</b></div>
            <div className="priv warn"><Icon name="clock" size={15} /> Pièces jointes (hors ligne) : <b>stockées chiffrées</b> jusqu'à récupération</div>
          </div>
        </div>

        {/* Signature professionnelle */}
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="pen" size={16} /> Signature</div>
          <div className="setting-desc">Ajoutée automatiquement au bas de vos nouveaux messages.</div>
          <textarea className="input" style={{ resize: 'vertical', minHeight: 72, marginTop: 8 }} value={sig} onChange={(e) => setSig(e.target.value)} placeholder={'Nom Prénom\nPoste — Société\n+33 …'} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <button className="btn" onClick={saveSig}>Enregistrer la signature</button>
            {sigSaved && <span className="setting-desc" style={{ margin: 0, color: '#16a34a' }}>Enregistré ✓</span>}
          </div>
        </div>

        {/* Réponse automatique d'absence */}
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="clock" size={16} /> Réponse automatique d'absence</div>
          <div className="setting-desc">Renvoyée automatiquement à quiconque vous écrit pendant votre absence.</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={away.enabled} onChange={(e) => setAway({ ...away, enabled: e.target.checked })} /> Activer la réponse d'absence
          </label>
          <textarea className="input" style={{ resize: 'vertical', minHeight: 60 }} value={away.message} onChange={(e) => setAway({ ...away, message: e.target.value })} placeholder="Je suis absent(e) et répondrai à mon retour." />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <label className="setting-desc" style={{ margin: 0 }}>Jusqu'au <input type="date" value={away.until || ''} onChange={(e) => setAway({ ...away, until: e.target.value || null })} style={{ marginLeft: 6 }} /></label>
            <button className="btn" style={{ marginLeft: 'auto' }} onClick={saveAway}>Enregistrer</button>
          </div>
        </div>

        {/* Application de bureau : serveur utilisé */}
        {isDesktop && window.cometDesktop.serveur && (
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="globe" size={16} /> Serveur</div>
            <div className="setting-desc">Cette application est connectée à <b>{location.origin}</b>. Vous pouvez la relier à un autre serveur Crymios ; vos réglages de bureau sont conservés.</div>
            <button className="btn ghost" style={{ marginTop: 10 }} onClick={() => window.cometDesktop.serveur.changer()}>Changer de serveur</button>
          </div>
        )}

        {/* Application de bureau : démarrage auto */}
        {isDesktop && (
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="comet" size={16} /> Démarrage</div>
            <div className="setting-desc">Lancer Crymios automatiquement à l'ouverture de session (utile pour rester joignable en visio/P2P).</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
              <input type="checkbox" checked={autoStart} onChange={(e) => toggleAutoStart(e.target.checked)} /> Démarrer Crymios au démarrage du PC
            </label>
          </div>
        )}

        {/* Application de bureau : répertoire de téléchargement */}
        {isDesktop && (
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="inbox" size={16} /> Téléchargements</div>
            <div className="setting-desc">Choisissez un dossier pour <b>ne plus avoir à indiquer l'emplacement</b> à chaque fichier téléchargé. Sinon, l'emplacement est demandé à chaque fois.</div>
            {dlDir ? (
              <div className="card" style={{ marginTop: 10 }}>
                <div className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>Dossier par défaut</div>
                    <div className="setting-desc" style={{ margin: 0, wordBreak: 'break-all' }}>{dlDir}</div>
                  </div>
                  <button className="icon-btn" onClick={chooseDlDir} title="Changer">Changer</button>
                  <button className="icon-btn" onClick={clearDlDir} title="Demander à chaque fois">Réinitialiser</button>
                </div>
              </div>
            ) : (
              <button className="btn" style={{ marginTop: 10 }} onClick={chooseDlDir}><Icon name="inbox" size={15} /> Choisir un dossier de téléchargement</button>
            )}
          </div>
        )}

        {/* Application de bureau : transfert par torrent (> 50 Mo) */}
        {isDesktop && (
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flow" size={16} /> Transfert des gros fichiers (torrent)</div>
            <div className="setting-desc">Les fichiers de <b>plus de 50 Mo</b> sont partagés en <b>pair-à-pair (torrent chiffré)</b> depuis ce poste — jamais sur le serveur. À l'envoi, vous réglez la durée de conservation et un nombre maximal de téléchargements. <b>Le destinataire doit aussi avoir le client Crymios.</b></div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
              <input type="checkbox" checked={torrent.enabled} onChange={(e) => saveTorrent({ enabled: e.target.checked })} /> Activer le transfert par torrent
            </label>
            {torrent.enabled && (
              <div className="row2">
                <div className="field"><label>Conservation par défaut</label>
                  <select value={torrent.retentionDays} onChange={(e) => saveTorrent({ retentionDays: Number(e.target.value) })}>
                    <option value={1}>1 jour</option><option value={7}>7 jours</option><option value={30}>30 jours</option><option value={0}>Tant que l'app tourne</option>
                  </select>
                </div>
                <div className="field"><label>Téléchargements max (0 = illimité)</label>
                  <input type="number" min="0" value={torrent.maxDownloads} onChange={(e) => saveTorrent({ maxDownloads: Number(e.target.value) || 0 })} />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Confidentialité — Images des messages */}
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="shield" size={16} /> Images des messages</div>
          <div className="setting-desc">
            Un courrier commercial contient souvent une image invisible d'un pixel. La charger ne change rien
            à ce que vous voyez, mais elle signale à son expéditeur que le message a été <b>ouvert</b>, quand,
            et combien de fois. Tant qu'elle est bloquée, personne n'apprend que vous avez lu.
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={imgAuto} onChange={(e) => toggleImgAuto(e.target.checked)} /> Charger les images automatiquement
          </label>
          <div className="setting-desc" style={{ margin: 0 }}>
            Désactivé (recommandé), chaque message vous demande la permission et <b>nomme les sites</b> qui
            seront contactés. Le choix vaut pour ce message-là seulement — sauf pour les expéditeurs
            ci-dessous. Ce réglage ne concerne que cet appareil.
          </div>

          <div className="setting-title" style={{ marginTop: 16 }}>Expéditeurs toujours affichés</div>
          <div className="setting-desc">
            Ceux pour qui vous avez choisi <i>« Toujours afficher les images de cet expéditeur »</i> en lisant
            un message. Leurs images se chargent sans vous redemander — mais seulement depuis les sites que
            leurs messages désignent. À savoir&nbsp;: <b>l'adresse d'un expéditeur n'est pas authentifiée</b>,
            n'importe qui peut l'écrire dans un message.
          </div>
          {trusted.length === 0 ? (
            <div className="setting-desc" style={{ margin: '8px 0 0', fontStyle: 'italic' }}>Aucun pour le moment.</div>
          ) : (
            <div className="list" style={{ marginTop: 8 }}>
              {trusted.map((e) => (
                <div key={e} className="setting-row" style={{ padding: '6px 0' }}>
                  <div style={{ flex: 1, minWidth: 0, fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis' }}>{e}</div>
                  <button className="btn ghost" onClick={() => setTrusted(retirerConfiance(e))}>Retirer</button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Confidentialité — Conservation du courrier chiffré */}
        <ConservationCourrier />

        {/* Confidentialité — Archive sur clé USB */}
        <ArchiveUsb />

        {/* Confidentialité — Remise directe (le serveur oublie ce que vos appareils ont gardé) */}
        <RemiseDirecte />

        {/* Confidentialité — Box maison */}
        <BoxMaison />

        {/* Confidentialité — Annuaire */}
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="building" size={16} /> Annuaire d'entreprise</div>
          <div className="setting-desc">Par défaut, les nouveaux comptes n'apparaissent pas dans l'annuaire ni dans la recherche de collègues. On peut toujours vous écrire si l'on connaît votre adresse exacte.</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={listed} onChange={(e) => toggleListed(e.target.checked)} /> Apparaître dans l'annuaire d'entreprise
          </label>
        </div>

        {/* Modèles d'e-mails */}
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="draft" size={16} /> Modèles d'e-mails</div>
          <div className="setting-desc">Textes réutilisables, insérables en un clic à la composition.</div>
          <div className="card" style={{ marginTop: 10 }}>
            {tpls.length === 0 && <div className="empty" style={{ padding: 18 }}>Aucun modèle.</div>}
            {tpls.map((t) => (
              <div key={t.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{t.name}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{t.subject || '(sans objet)'}</div>
                </div>
                <button className="icon-btn" title="Supprimer" onClick={() => delTpl(t)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <input className="input" style={{ marginTop: 8 }} placeholder="Nom du modèle" value={tplForm.name} onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })} />
          <input className="input" style={{ marginTop: 6 }} placeholder="Objet" value={tplForm.subject} onChange={(e) => setTplForm({ ...tplForm, subject: e.target.value })} />
          <textarea className="input" style={{ marginTop: 6, resize: 'vertical', minHeight: 56 }} placeholder="Corps du message" value={tplForm.body} onChange={(e) => setTplForm({ ...tplForm, body: e.target.value })} />
          <button className="btn" style={{ marginTop: 8 }} onClick={addTpl}><Icon name="plus" size={16} /> Ajouter le modèle</button>
        </div>

        {/* Catégories de courrier */}
        <div className="ss-section ss-tri">
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="archive" size={16} /> Catégories</div>
          <div className="setting-desc">Des dossiers à vous, remplis automatiquement par les règles de tri plus bas. Chaque catégorie peut faire le ménage toute seule : après un certain nombre de jours, ses messages partent à la corbeille ou dans un autre dossier. Le délai se compte à partir de l'arrivée du message dans la catégorie.</div>
          <div className="card" style={{ marginTop: 10 }}>
            {cats.length === 0 && <div className="empty" style={{ padding: 16 }}>Aucune catégorie.</div>}
            {cats.map((c) => (catEdit?.id === c.id ? (
              <form key={c.id} className="cat-edit" onSubmit={saveCat}>
                <CatFields f={catEdit} set={setCatEdit} cats={cats} selfFolder={c.folder} colors={CAT_COLORS} />
                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <button className="btn"><Icon name="check" size={15} /> Enregistrer</button>
                  <button type="button" className="btn ghost" onClick={() => { setCatEdit(null); setCatErr(''); }}>Annuler</button>
                </div>
              </form>
            ) : (
              <div key={c.id} className="alias-row">
                <span className="cat-dot" style={{ background: c.color }} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{c.name} <span className="setting-desc" style={{ margin: 0, fontWeight: 400 }}>· {c.total} message(s)</span></div>
                  <div className="setting-desc" style={{ margin: 0 }}>{retentionText(c, cats) || 'Conservés indéfiniment.'}</div>
                </div>
                <button className="icon-btn" onClick={() => startEditCat(c)}><Icon name="pen" size={15} /> Modifier</button>
                <button className="icon-btn" title="Supprimer" onClick={() => delCat(c)}><Icon name="trash" size={15} /></button>
              </div>
            )))}
          </div>
          <form onSubmit={addCat} className="cat-edit card" style={{ marginTop: 10 }}>
            <CatFields f={catForm} set={setCatForm} cats={cats} colors={CAT_COLORS} />
            <button className="btn" style={{ marginTop: 10 }}><Icon name="plus" size={16} /> Créer la catégorie</button>
          </form>
          {catErr && <div className="setting-desc" style={{ color: 'var(--danger)', marginTop: 8 }}>{catErr}</div>}
        </div>

        {/* Règles de tri */}
        <div className="ss-section ss-tri" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flag" size={16} /> Règles de tri</div>
          <div className="setting-desc">Chaque message qui arrive passe les règles dans l'ordre ; la première qui correspond s'applique. Le critère <b>expéditeur</b> marche sur tout le courrier. Le critère <b>objet</b> ne s'applique qu'au courrier que le serveur peut lire (messages venus de l'extérieur, messages système) : un message chiffré de bout en bout n'est jamais lu par le serveur, il ne sera donc jamais trié sur son objet.</div>
          <div className="card" style={{ marginTop: 10 }}>
            {rules.length === 0 && <div className="empty" style={{ padding: 16 }}>Aucune règle.</div>}
            {rules.map((rl) => (
              <div key={rl.id} className="alias-row" style={{ opacity: rl.enabled ? 1 : 0.5 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{ruleWhen(rl)}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{ruleActions(rl)}</div>
                </div>
                <button className="icon-btn" title="Ranger aussi les messages déjà présents dans la boîte de réception" onClick={() => applyRule(rl)}>Appliquer maintenant</button>
                <button className="icon-btn" onClick={() => toggleRule(rl)}>{rl.enabled ? 'Active' : 'Inactive'}</button>
                <button className="icon-btn" title="Supprimer" onClick={() => delRule(rl)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <form onSubmit={addRule} style={{ marginTop: 10 }}>
            <input className="input" placeholder="Expéditeur : marc@crymios.mail ou @newsletter.com" value={ruleForm.matchFrom} onChange={(e) => setRuleForm({ ...ruleForm, matchFrom: e.target.value })} />
            <input className="input" style={{ marginTop: 6 }} placeholder="et/ou un mot dans l'objet (courrier externe) : facture, promo…" value={ruleForm.matchSubject} onChange={(e) => setRuleForm({ ...ruleForm, matchSubject: e.target.value })} />
            <div className="setting-desc" style={{ margin: '8px 0', display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Envoyer vers
                <select value={ruleForm.actionFolder} onChange={(e) => setRuleForm({ ...ruleForm, actionFolder: e.target.value })}>
                  <option value="">Ne pas déplacer</option>
                  {cats.length > 0 && <optgroup label="Catégories">{cats.map((c) => <option key={c.id} value={c.folder}>{c.name}</option>)}</optgroup>}
                  <option value="archive">Archives</option>
                  <option value="trash">Corbeille</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={ruleForm.actionStar} onChange={(e) => setRuleForm({ ...ruleForm, actionStar: e.target.checked })} /> Étoiler</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={ruleForm.actionRead} onChange={(e) => setRuleForm({ ...ruleForm, actionRead: e.target.checked })} /> Marquer lu</label>
            </div>
            <button className="btn"><Icon name="plus" size={16} /> Ajouter la règle</button>
          </form>
          {ruleMsg && <div className="setting-desc" style={{ marginTop: 8 }}>{ruleMsg}</div>}
        </div>

        {/* Listes de diffusion */}
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="users" size={16} /> Listes de diffusion</div>
          <div className="setting-desc">Une adresse de groupe qui distribue (chiffré) à tous ses membres.</div>
          <div className="card" style={{ marginTop: 10 }}>
            {groups.length === 0 && <div className="empty" style={{ padding: 18 }}>Aucune liste.</div>}
            {groups.map((g) => (
              <div key={g.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{g.name}</div>
                  <div className="alias-email">{g.email}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{g.members.map((m) => m.displayName).join(', ') || 'Aucun membre'}</div>
                </div>
                <button className="icon-btn" title="Copier l'adresse" onClick={() => copy(g.email)}>{copied === g.email ? <Icon name="check" size={15} /> : <Icon name="draft" size={15} />}</button>
                <button className="icon-btn" title="Supprimer" onClick={() => delGroup(g)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <input className="input" style={{ marginTop: 8 }} placeholder="Nom de la liste (ex. Équipe Marketing)" value={grpForm.name} onChange={(e) => setGrpForm({ ...grpForm, name: e.target.value })} />
          <input className="input" style={{ marginTop: 6 }} placeholder="Membres : lea@crymios.mail, marc@crymios.mail…" value={grpForm.members} onChange={(e) => setGrpForm({ ...grpForm, members: e.target.value })} />
          <button className="btn" style={{ marginTop: 8 }} onClick={addGroup}><Icon name="plus" size={16} /> Créer la liste</button>
        </div>


        {/* Alias jetables */}
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> Alias jetables</div>
          <div className="setting-desc">Adresses générées qui pointent vers votre boîte. Donnez-les à la place de votre vraie adresse : désactivez-les pour couper le spam.</div>
          <div className="add-row" style={{ margin: '10px 0' }}>
            <input placeholder="Étiquette (ex. Newsletter, Boutique…)" value={aliasLabel} onChange={(e) => setAliasLabel(e.target.value)} />
            <button className="btn" onClick={genAlias}><Icon name="plus" size={16} /> Générer</button>
          </div>
          <div className="card">
            {aliases.length === 0 && <div className="empty" style={{ padding: 22 }}>Aucun alias pour l'instant.</div>}
            {aliases.map((a) => (
              <div key={a.id} className="alias-row" style={{ opacity: a.active ? 1 : 0.5 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="alias-email">{a.email}</div>
                  {a.label && <div className="setting-desc" style={{ margin: 0 }}>{a.label}</div>}
                </div>
                <button className="icon-btn" title="Copier" onClick={() => copy(a.email)}>{copied === a.email ? <Icon name="check" size={15} /> : <Icon name="draft" size={15} />}</button>
                <button className="icon-btn" title={a.active ? 'Désactiver' : 'Réactiver'} onClick={() => toggleAlias(a)}>{a.active ? 'Actif' : 'Inactif'}</button>
                <button className="icon-btn" title="Supprimer" onClick={() => delAlias(a)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
        </div>

        {/* Appareils connectés */}
        <div className="ss-section ss-securite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="logout" size={16} /> Appareils connectés</div>
          <div className="setting-desc">Sessions ouvertes sur votre compte. Révoquez celles que vous ne reconnaissez pas.</div>
          <div className="card" style={{ marginTop: 10 }}>
            {sessions.length === 0 && <div className="empty" style={{ padding: 22 }}>Aucune session active.</div>}
            {sessions.map((s) => (
              <div key={s.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{deviceLabel(s.userAgent)} {s.current && <span style={{ color: '#16a34a', fontSize: 11, fontWeight: 700 }}>· cet appareil</span>}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{s.ip || 'IP inconnue'} · vu le {fmtWhen(s.lastSeen)}</div>
                </div>
                {!s.current && <button className="icon-btn" onClick={() => revokeSession(s)}>Révoquer</button>}
              </div>
            ))}
          </div>
          {sessions.length > 1 && <button className="btn ghost" style={{ marginTop: 10 }} onClick={revokeOthers}>Déconnecter les autres appareils</button>}
        </div>

        {/* Apparence — arrière-plan */}
        <Apparence />

        {/* Options avancées */}
        <div className="ss-section ss-avance">
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 15 }}><Icon name="sliders" size={17} /> Options avancées</div>

          {/* Extension navigateur — capture des mots de passe (tous les utilisateurs) */}
          <div style={{ marginTop: 14 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="lock" size={16} /> Extension navigateur</div>
            <div className="setting-desc">Enregistre automatiquement les mots de passe saisis dans votre navigateur, <b>chiffrés vers votre clé publique</b>, puis importés dans le coffre-fort à l'ouverture. Le serveur ne les lit jamais.</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
              <button className="btn" onClick={downloadExtension}><Icon name="logout" size={15} style={{ transform: 'rotate(90deg)' }} /> Télécharger l'extension</button>
              <button className="btn ghost" onClick={genPairCode}>Générer un code d'appairage</button>
            </div>
            {pairCode && (
              <div className="card" style={{ marginTop: 10, padding: 12 }}>
                <div className="setting-desc" style={{ margin: '0 0 6px' }}>Dans l'extension, saisissez ce code et l'adresse <code>{location.origin}</code> (valable 10 min) :</div>
                <div className="secret-box" style={{ fontSize: 18, letterSpacing: 3, textAlign: 'center' }}>{pairCode}</div>
              </div>
            )}
            <div className="setting-desc" style={{ marginTop: 8 }}>Installation : décompressez le .zip, puis dans le navigateur → Extensions → mode développeur → « Charger l'extension non empaquetée ».</div>
          </div>

          {/* Comptes mail externes (IMAP/SMTP) */}
          <div style={{ marginTop: 18 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> Comptes mail externes</div>
            <div className="setting-desc">Connectez Gmail, Outlook ou toute boîte IMAP/SMTP pour <b>envoyer et recevoir</b> depuis Crymios. Ces messages ne sont <b>pas chiffrés de bout en bout</b> ; vos identifiants sont chiffrés au repos. Le courrier Crymios ↔ Crymios reste E2EE.</div>

            {/* Connexion en un clic (OAuth) — sans mot de passe d'application */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
              <button type="button" className="btn ghost" disabled={!oauthReady.includes('gmail')} onClick={() => startOAuth('gmail')} title={oauthReady.includes('gmail') ? 'Autoriser via Google' : 'OAuth Google non configuré sur le serveur'}>
                <Icon name="mail" size={15} /> Connecter avec Google
              </button>
              <button type="button" className="btn ghost" disabled={!oauthReady.includes('outlook')} onClick={() => startOAuth('outlook')} title={oauthReady.includes('outlook') ? 'Autoriser via Microsoft' : 'OAuth Microsoft non configuré sur le serveur'}>
                <Icon name="mail" size={15} /> Connecter avec Microsoft
              </button>
            </div>
            <div className="hint" style={{ marginTop: 4 }}>
              {oauthReady.length ? 'Recommandé : connexion sécurisée sans mot de passe d’application.' : 'OAuth non configuré sur ce serveur — utilisez un mot de passe d’application ci-dessous.'}
            </div>

            <div className="card" style={{ marginTop: 10 }}>
              {mailAccounts.length === 0 && <div className="empty" style={{ padding: 16 }}>Aucun compte connecté.</div>}
              {mailAccounts.map((a) => (
                <div key={a.id} className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>{a.label || a.email}{a.oauth && <span className="pill" style={{ padding: '1px 7px', fontSize: 11 }}>{a.provider === 'gmail' ? 'Google' : 'Microsoft'}</span>}</div>
                    <div className="setting-desc" style={{ margin: 0 }}>{a.email}{a.accesPerdu ? ' · ⚠ accès perdu, à reconnecter' : a.lastError ? ' · ⚠ ' + a.lastError.slice(0, 40) : a.lastSync ? ' · synchronisé' : ' · jamais synchronisé'}</div>
                  </div>
                  {a.accesPerdu && a.oauth && (
                    <button type="button" className="btn ghost" disabled={!oauthReady.includes(a.provider)} onClick={() => startOAuth(a.provider)} title={a.lastError || ''}>Reconnecter</button>
                  )}
                  <button className="icon-btn" onClick={() => syncAccount(a)} title="Synchroniser"><Icon name="inbox" size={15} /></button>
                  <button className="icon-btn" onClick={() => delAccount(a)} title="Déconnecter"><Icon name="trash" size={15} /></button>
                </div>
              ))}
            </div>
            <form onSubmit={addAccount} style={{ marginTop: 10 }}>
              <div className="setting-desc" style={{ marginBottom: 6 }}>Fournisseur :
                {['gmail', 'outlook', 'yahoo', 'autre'].map((p) => <button type="button" key={p} className={`pill ${acctForm.provider === p ? 'active' : ''}`} style={{ marginLeft: 6, padding: '3px 10px' }} onClick={() => setProvider(p)}>{p}</button>)}
              </div>
              <input className="input" placeholder="Adresse e-mail" value={acctForm.email} onChange={(e) => setAcctForm({ ...acctForm, email: e.target.value })} />
              <input className="input" type="password" style={{ marginTop: 6 }} placeholder="Mot de passe d'application" value={acctForm.password} onChange={(e) => setAcctForm({ ...acctForm, password: e.target.value })} />
              {acctForm.provider === 'autre' && (
                <div className="row2" style={{ marginTop: 6 }}>
                  <div className="field"><label>Serveur IMAP</label><input value={acctForm.imapHost} onChange={(e) => setAcctForm({ ...acctForm, imapHost: e.target.value })} placeholder="imap.exemple.com" /></div>
                  <div className="field"><label>Serveur SMTP</label><input value={acctForm.smtpHost} onChange={(e) => setAcctForm({ ...acctForm, smtpHost: e.target.value })} placeholder="smtp.exemple.com" /></div>
                </div>
              )}
              {acctForm.provider === 'gmail' && <div className="hint" style={{ marginTop: 4 }}>Gmail exige un « mot de passe d'application » (compte avec 2FA activée).</div>}
              {acctErr && <div className="alert" style={{ marginTop: 8 }}>{acctErr}</div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={acctBusy}>{acctBusy ? 'Connexion…' : 'Connecter le compte'}</button>
            </form>
          </div>


          {/* Assistant IA (via connecteur, admin) */}
          {user.isAdmin && (
            <div style={{ marginTop: 18 }}>
              <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="comet" size={16} /> Assistant IA</div>
              <div className="setting-desc">Active un <b>assistant IA</b> dans Crymios (onglet <b>Assistant IA</b>). Il tourne <b>via le connecteur</b>, sur l'IA de votre organisation (ex. Ollama local) — <b>aucune donnée envoyée à un tiers</b>. Désactivé par défaut.</div>
              <label className="check-row" style={{ marginTop: 8 }}>
                <input type="checkbox" checked={aiEnabled} onChange={(e) => toggleAi(e.target.checked)} />
                <span>Activer l'assistant IA (le connecteur doit tourner avec <code>--ai-url</code>)</span>
              </label>
              {aiEnabled && (
                ai.ready
                  ? <div className="setting-desc" style={{ marginTop: 8 }}>✔ Moteur IA joignable via le connecteur — l'onglet <b>Assistant IA</b> est opérationnel.</div>
                  : <div className="card" style={{ marginTop: 10, padding: 12, borderLeft: '3px solid var(--danger)' }}>
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>Activé, mais sans moteur</div>
                      <div className="setting-desc" style={{ margin: 0 }}>{ai.reason}</div>
                    </div>
              )}
            </div>
          )}

          {/* Boîtes aux lettres partagées (E2EE) */}
          <div style={{ marginTop: 18 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="users" size={16} /> Boîtes aux lettres partagées</div>
            <div className="setting-desc">Une adresse d'équipe (ex. <b>support@crymios.mail</b>) que <b>plusieurs membres</b> consultent et depuis laquelle ils répondent. <b>Chiffrée de bout en bout</b> : chaque membre reçoit la clé de la boîte, le serveur ne lit rien. Elle apparaît dans <b>Courrier</b>.</div>
            <div className="card" style={{ marginTop: 10 }}>
              {boxes.length === 0 && <div className="empty" style={{ padding: 16 }}>Aucune boîte partagée.</div>}
              {boxes.map((b) => (
                <div key={b.id} className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{b.name} {b.role === 'owner' && <span className="pill" style={{ padding: '1px 7px', fontSize: 11 }}>propriétaire</span>}</div>
                    <div className="setting-desc" style={{ margin: 0 }}>{b.address} · {b.members} membre(s)</div>
                  </div>
                  {b.role === 'owner' && <button className="icon-btn" onClick={() => delBox(b)} title="Supprimer la boîte"><Icon name="trash" size={15} /></button>}
                </div>
              ))}
            </div>
            <form onSubmit={createBox} style={{ marginTop: 10 }}>
              <div className="row2">
                <div className="field"><label>Nom</label><input value={boxForm.name} onChange={(e) => setBoxForm({ ...boxForm, name: e.target.value })} placeholder="Support client" /></div>
                <div className="field"><label>Adresse</label><input value={boxForm.address} onChange={(e) => setBoxForm({ ...boxForm, address: e.target.value })} placeholder="support@crymios.mail" /></div>
              </div>
              <div className="field" style={{ marginTop: 6 }}><label>Membres (e-mails internes)</label><input value={boxForm.members} onChange={(e) => setBoxForm({ ...boxForm, members: e.target.value })} placeholder="lea@crymios.mail, marc@crymios.mail" /></div>
              <div className="hint" style={{ marginTop: 4 }}>Vous êtes ajouté automatiquement comme propriétaire. Seuls des comptes Crymios (avec clé) peuvent être membres.</div>
              {boxErr && <div className="alert" style={{ marginTop: 8 }}>{boxErr}</div>}
              <button className="btn" style={{ marginTop: 8 }} disabled={boxBusy}>{boxBusy ? 'Création…' : 'Créer la boîte partagée'}</button>
            </form>
          </div>

          {user.isAdmin && (
            <div style={{ marginTop: 18 }}>
              <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flow" size={16} /> Connecteur d'organisation</div>
              <div className="setting-desc">Un agent à installer sur un serveur de l'organisation. Il <b>archive toutes les données</b> (sauvegarde chiffrée), <b>crée automatiquement les salons de conférence</b> prévus à l'agenda et <b>prépare le stockage partagé</b>. Optionnel — l'application fonctionne sans.</div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <button className="btn" onClick={downloadConnector}><Icon name="logout" size={15} style={{ transform: 'rotate(90deg)' }} /> Télécharger le connecteur</button>
              </div>

              {connKey && (
                <div className="card" style={{ marginTop: 10, padding: 12 }}>
                  <div className="setting-desc" style={{ margin: '0 0 6px' }}><b>Clé générée — copiez-la maintenant</b> (elle ne sera plus affichée) :</div>
                  <div className="secret-box" style={{ fontSize: 13, wordBreak: 'break-all' }}>{connKey}</div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button className="btn ghost" onClick={() => navigator.clipboard?.writeText(connKey).catch(() => {})}>Copier</button>
                    <button className="btn ghost" onClick={() => setConnKey('')}>J’ai copié la clé</button>
                  </div>
                  <div className="setting-desc" style={{ marginTop: 8, marginBottom: 0 }}>Lancez ensuite :<br /><code>node comet-connector.mjs --server {location.origin} --key {connKey.slice(0, 12)}…</code></div>
                </div>
              )}

              <div style={{ marginTop: 14 }}>
                <div className="setting-title" style={{ fontSize: 13.5 }}>Clés de connexion</div>
                <div className="setting-desc">Chaque clé n’ouvre que ce qu’on lui permet. Donnez à chaque connecteur la plus petite liste de droits dont il a besoin : l’export, par exemple, copie toute l’instance, y compris ce qui n’est pas chiffré (notes, contacts, agenda, tâches).</div>
                <div className="card" style={{ marginTop: 8 }}>
                  {connCles.length === 0 && <div className="empty" style={{ padding: 12 }}>Aucune clé : le connecteur ne peut pas se raccorder.</div>}
                  {connCles.map((c) => (
                    <div key={c.id} className="alias-row" style={{ opacity: c.active ? 1 : 0.55 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{c.label}{!c.active && (c.revoqueeLe ? ' · révoquée' : ' · expirée')}</div>
                        <div className="hint" style={{ margin: 0 }}>
                          Droits : {c.droits.join(', ') || 'aucun'} · dernière utilisation : {c.derniereUtilisation ? fmtWhen(c.derniereUtilisation) : 'jamais'}
                          {c.expireLe ? ` · expire le ${new Date(c.expireLe).toLocaleDateString('fr-FR')}` : ''}
                        </div>
                      </div>
                      {c.active && <button className="btn ghost" onClick={() => revoquerCleConnecteur(c)}>Révoquer</button>}
                    </div>
                  ))}
                </div>
                <form onSubmit={creerCleConnecteur} style={{ marginTop: 10 }}>
                  <div className="add-row" style={{ margin: '0 0 6px' }}>
                    <input placeholder="Nom de la clé (ex. Serveur d’archives)" value={cleForm.label} onChange={(e) => setCleForm({ ...cleForm, label: e.target.value })} />
                  </div>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                    {connDroits.map((d) => (
                      <label key={d} className="check-row" style={{ margin: 0 }}>
                        <input type="checkbox" checked={cleForm.droits.includes(d)} onChange={() => basculerDroit(d)} />
                        <span>{{ export: 'Export de l’instance', visio: 'Salons de visio', ia: 'Assistant IA', 'outils-pro': 'Outils pro' }[d] || d}</span>
                      </label>
                    ))}
                  </div>
                  <div className="add-row" style={{ margin: '8px 0 0' }}>
                    <label className="hint" style={{ margin: 0, alignSelf: 'center' }}>Expire le (facultatif)</label>
                    <input type="date" value={cleForm.expire} onChange={(e) => setCleForm({ ...cleForm, expire: e.target.value })} />
                    <button className="btn" disabled={!cleForm.droits.length}>Créer la clé</button>
                  </div>
                  {cleErr && <div className="alert" style={{ marginTop: 8 }}>{cleErr}</div>}
                </form>
                {conn?.hasKey && (
                  <div className="setting-desc" style={{ marginTop: 8 }}>Dernière activité du connecteur : <b>{conn.lastSeen ? fmtWhen(conn.lastSeen) : 'jamais connecté'}</b>.</div>
                )}
              </div>

              <div style={{ marginTop: 14 }}>
                <div className="setting-title" style={{ fontSize: 13.5 }}>Espace de stockage partagé</div>
                <div className="setting-desc">Dossier que le connecteur prépare et maintient pour l'organisation.</div>
                <div className="add-row" style={{ margin: '8px 0' }}>
                  <input placeholder="Chemin (ex. /srv/comet/partage)" value={storagePath} onChange={(e) => setStoragePath(e.target.value)} />
                  <button className="btn" onClick={() => saveStorage(true)}>Enregistrer</button>
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={!!conn?.storage?.enabled} onChange={(e) => saveStorage(e.target.checked)} />
                  <span>Activer le stockage partagé</span>
                </label>
              </div>
            </div>
          )}
        </div>

        {error && <div className="alert" style={{ marginTop: 14 }}>{error}</div>}
        </div>{/* .settings-body */}
      </div>{/* .settings-modal */}
    </div>
  );
}
