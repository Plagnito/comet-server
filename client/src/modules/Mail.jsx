import { useCallback, useEffect, useState } from 'react';
import { api, getToken } from '../api.js';
import { retentionText } from '../categories.js';
import { useAuth } from '../auth.jsx';
import { decryptMessage } from '../crypto.js';
import { requestFile, decryptAttachment } from '../p2p.js';
import { Avatar } from '../components/shell-meta.jsx';
import Icon from '../components/Icon.jsx';
import MailHtmlView from '../components/MailHtmlView.jsx';
import LiensFichiers from '../components/LiensFichiers.jsx';
import VerificationFederee from '../components/VerificationFederee.jsx';
import SignatureAuteur from '../components/SignatureAuteur.jsx';
import { verifierContenu, etatSignature } from '../crypto.js';
import { retenirDescripteur } from '../depot-app.js';
import { comparerTeteRecue, garderAlertes } from '../transparence-client.js';
import { cleSignatureRetenue, retenirCleSignature } from '../federation.js';

// Adresse fédérée de ce compte (les lecteurs signés d'un message venu d'un autre serveur
// la portent, pas l'adresse locale).
let etatFedPromis = null;
const adresseFederee = () => (etatFedPromis ||= api.get('/federation/etat').then((e) => e?.adresse || null).catch(() => null));
import ExtMail from './ExtMail.jsx';
import SharedMail from './SharedMail.jsx';
import ChezUnProche from './ChezUnProche.jsx';
import { carnetInvite, messagesInvite, suivreInvite } from '../invite-app.js';
import { BandeauConservation } from '../components/ConservationCourrier.jsx';
import { ArchivageAuto } from '../components/ArchiveUsb.jsx';
import { ReleveAuto, PropositionRemise, useCourrierLocal, useHorsServeur, RappelHorsServeur, EcranHorsServeur } from '../components/RemiseDirecte.jsx';
import { AlerteRelais } from '../components/MonDomaine.jsx';
import { modifierLocal, supprimerLocal, pontLocal } from '../courrier-local.js';
import { suivreCanalBox, requeteBox } from '../boxcanal-app.js';
import { tr, locale, unite } from '../i18n.js';

// Remise directe : les dossiers où une copie gardée sur ce PC peut se trouver. Les envois,
// brouillons et envois programmés ne sont jamais effacés du serveur, et le report n'existe
// que sur le serveur.
const dossierLocalPossible = (f) => f === 'inbox' || f === 'archive' || f === 'trash' || f.startsWith('cat:');
const sansBalises = (html) => String(html || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');

const fmtSize = (n) => (n < 1024 ? `${n} ${unite('o')}`
  : n < 1048576 ? `${(n / 1024).toFixed(0)} ${unite('Ko')}`
  : n < 1073741824 ? `${(n / 1048576).toFixed(1)} ${unite('Mo')}`
  : `${(n / 1073741824).toFixed(2)} ${unite('Go')}`);

// Une pièce jointe venue du dehors n'est pas toujours là. Les états ne sont pas des
// erreurs à cacher : une pièce manquante doit se VOIR, sinon le lecteur cherche un
// fichier dont l'expéditeur lui a parlé et qui n'arrivera jamais.
const ETAT_PIECE = {
  attendue: tr("en cours de réception…"),
  refusee: tr("non conservée (boîte pleine)"),
  absente: 'indisponible',
};

const FOLDERS = [
  { key: 'inbox', icon: 'inbox', label: tr("Boîte de réception") },
  { key: 'snoozed', icon: 'clock', label: tr("Reportés") },
  { key: 'sent', icon: 'send', label: tr("Envoyés") },
  { key: 'scheduled', icon: 'clock', label: tr("Programmés") },
  { key: 'drafts', icon: 'draft', label: tr("Brouillons") },
  { key: 'archive', icon: 'archive', label: tr("Archives") },
  { key: 'trash', icon: 'trash', label: tr("Corbeille") },
];

// Cache de déchiffrement (messageId → {subject, body}) pour éviter de re-déchiffrer.
const decCache = new Map();
const snip = (b) => String(b || '').replace(/\s+/g, ' ').trim().slice(0, 140);

const fmtSched = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };

function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
  return d.toLocaleDateString(locale());
}

export default function Mail({ query, reloadKey, counts, openCompose, onChanged, onNavigate }) {
  const { privateKey, user } = useAuth();
  const [folder, setFolder] = useState('inbox');
  // L7 : dans le navigateur, passé les 14 jours, la boîte renvoie vers l'application.
  const horsServeur = useHorsServeur();
  const boiteDansLApp = !pontLocal() && !!horsServeur?.delaiEcoule;
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [dl, setDl] = useState({}); // transferId -> { status, pct, msg }
  const [accounts, setAccounts] = useState([]);     // comptes externes (IMAP/SMTP)
  const [extAccount, setExtAccount] = useState(null); // compte externe actif (ou null = interne)
  // Box maison, étape 4 : le courrier reçu chez un proche (sur cet appareil seulement).
  const [proche, setProche] = useState(false);
  const [procheEtat, setProcheEtat] = useState({ visible: false, nonLus: 0 });
  useEffect(() => {
    const maj = async () => {
      const ms = await messagesInvite(user?.email).catch(() => []);
      const visible = !!carnetInvite(user?.email) || ms.length > 0;
      setProcheEtat({ visible, nonLus: ms.filter((m) => !m.lu).length });
      if (!visible) setProche(false);
    };
    maj();
    return suivreInvite(maj);
  }, [user?.email]);
  const [boxes, setBoxes] = useState([]);           // boîtes partagées (E2EE)
  const [sharedBox, setSharedBox] = useState(null); // boîte partagée active
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [categories, setCategories] = useState([]); // catégories personnelles (dossiers « cat:<id> »)
  const [moveOpen, setMoveOpen] = useState(false);
  const [aiException, setAiException] = useState(null);

  async function allowAi(origin) {
    setAiException({ id: origin.id, pending: true });
    try {
      await api.put('/mail-ia/exceptions/' + encodeURIComponent(origin.id), { allowed: true });
      setAiException({ id: origin.id, allowed: true });
    } catch (error) {
      setAiException({ id: origin.id, error: error.message });
    }
  }

  function snoozePresets() {
    const now = new Date();
    const out = [];
    const tonight = new Date(now); tonight.setHours(18, 0, 0, 0);
    if (tonight > now) out.push([tr("Ce soir, 18 h"), tonight]);
    const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(8, 0, 0, 0);
    const nextMon = new Date(now); nextMon.setDate(nextMon.getDate() + (((8 - nextMon.getDay()) % 7) || 7)); nextMon.setHours(8, 0, 0, 0);
    out.push([tr("Demain, 8 h"), tomorrow], [tr("Lundi prochain, 8 h"), nextMon]);
    return out.map(([l, d]) => [l, d.toISOString()]);
  }
  async function doSnooze(itemId, until) {
    await api.post(`/mail/${itemId}/snooze`, { until });
    setSnoozeOpen(false); afterRemove(itemId); onChanged();
  }

  // Le poids de la boîte. Un quota qui ne se voit qu'au moment où il refuse un message
  // n'est pas un quota, c'est une surprise : on le montre là où le courrier se lit.
  const [quota, setQuota] = useState(null);
  const loadQuota = useCallback(() => { api.get('/mail/quota').then(setQuota).catch(() => setQuota(null)); }, []);
  // Avec une box maison joignable, c'est ELLE qui garde le courrier : l'indicateur montre sa
  // place (ce qu'occupe la boîte, ce qui reste sur son support), lue par le canal chiffré.
  // Le quota du central reste vérifié : il ne réapparaît qu'en alerte, car le central garde
  // encore un message tant que la box ne l'a pas récupéré.
  const [boxEspace, setBoxEspace] = useState(null);
  useEffect(() => {
    let vivant = true;
    let minuterie = null;
    const lire = () => requeteBox('stockage:espace')
      .then((r) => { if (vivant) setBoxEspace(r && r.total ? r : null); })
      .catch(() => { if (vivant) setBoxEspace(null); });
    const arreter = suivreCanalBox((e) => {
      clearInterval(minuterie);
      if (e.mode === 'relais' || e.mode === 'local') { lire(); minuterie = setInterval(lire, 5 * 60_000); }
      else setBoxEspace(null);
    });
    return () => { vivant = false; clearInterval(minuterie); arreter(); };
  }, []);
  const loadAccounts = useCallback(() => { api.get('/accounts').then((r) => setAccounts(r.accounts)).catch(() => {}); }, []);
  const loadBoxes = useCallback(() => { api.get('/shared').then((r) => setBoxes(r.boxes)).catch(() => {}); }, []);
  const loadCategories = useCallback(() => { api.get('/categories').then((r) => setCategories(r.categories)).catch(() => {}); }, []);
  useEffect(() => { loadAccounts(); loadBoxes(); loadQuota(); loadCategories(); }, [loadAccounts, loadBoxes, loadQuota, loadCategories, reloadKey]);
  // La catégorie ouverte vient d'être supprimée (depuis les réglages) : retour à la boîte de réception.
  useEffect(() => { if (folder.startsWith('cat:') && !categories.some((c) => c.folder === folder)) setFolder('inbox'); }, [categories]); // eslint-disable-line react-hooks/exhaustive-deps
  const refreshAll = () => { onChanged(); loadAccounts(); loadBoxes(); loadQuota(); loadCategories(); };

  async function downloadAttachment(att) {
    setDl((d) => ({ ...d, [att.transferId]: { status: 'loading', pct: 0 } }));
    try {
      // La copie de secours D'ABORD, s'il y en a une pour moi : elle est chiffrée, à usage
      // unique, et la prendre la fait quitter le serveur tout de suite. C'est le seul chemin
      // quand l'expéditeur écrivait depuis Android (pas de pair-à-pair : attendre qu'il réponde
      // coûtait 20 s pour rien). Sans copie (404), le pair-à-pair comme avant.
      let bytes = null;
      const res = await fetch(`/api/attachments/${att.transferId}`, { headers: { Authorization: 'Bearer ' + getToken() } }).catch(() => null);
      if (res?.ok) {
        bytes = await decryptAttachment(await res.arrayBuffer(), res.headers.get('X-IV'), att.key);
      } else {
        bytes = await requestFile(att.transferId, detail.from.id, att.key, {
          onProgress: (r, t) => setDl((d) => ({ ...d, [att.transferId]: { status: 'loading', pct: t ? Math.round((r / t) * 100) : 0 } })),
        });
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: att.mimetype }));
      const a = document.createElement('a'); a.href = url; a.download = att.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDl((d) => ({ ...d, [att.transferId]: { status: 'done' } }));
    } catch (e) {
      setDl((d) => ({ ...d, [att.transferId]: { status: 'error', msg: e.message } }));
    }
  }

  /**
   * Pièce jointe d'un courrier venu du DEHORS : elle vit sur le serveur (le message n'est
   * pas chiffré, il n'y a ni pair ni clé), et la route exige la session — d'où un `fetch`
   * porteur du jeton plutôt qu'un simple lien, qui partirait sans en-tête et rendrait 401.
   */
  async function downloadPiece(p) {
    const key = `pj${p.index}`;
    setDl((d) => ({ ...d, [key]: { status: 'loading', pct: 0 } }));
    try {
      if (p.donnees) {
        // Copie gardée sur ce PC (remise directe) : la pièce est DANS la copie, le serveur
        // ne l'a plus. Enregistrée comme un téléchargement, jamais ouverte dans la page.
        const octets = Uint8Array.from(atob(p.donnees), (c) => c.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([octets], { type: 'application/octet-stream' }));
        const a = document.createElement('a'); a.href = url; a.download = p.filename || 'piece-jointe'; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDl((d) => ({ ...d, [key]: { status: 'done' } }));
        return;
      }
      const res = await fetch(`/api/mail/${detail.itemId}/attachment/${p.index}`, { headers: { Authorization: 'Bearer ' + getToken() } });
      if (!res.ok) throw new Error(res.status === 404 ? tr("Pièce indisponible") : tr("Erreur {status}", { status: res.status }));
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a'); a.href = url; a.download = p.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDl((d) => ({ ...d, [key]: { status: 'done' } }));
    } catch (e) {
      setDl((d) => ({ ...d, [key]: { status: 'error', msg: e.message } }));
    }
  }

  // Fichier volumineux (> 50 Mo) envoyé par torrent : nécessite le client de bureau.
  async function downloadTorrent(att) {
    if (!(window.cometDesktop && window.cometDesktop.torrent)) {
      setDl((d) => ({ ...d, [att.transferId]: { status: 'error', msg: tr("Client Crymios (app de bureau) requis pour ce fichier") } }));
      return;
    }
    setDl((d) => ({ ...d, [att.transferId]: { status: 'loading', pct: 0 } }));
    try {
      await window.cometDesktop.torrent.download(att.magnet);
      setDl((d) => ({ ...d, [att.transferId]: { status: 'done' } }));
    } catch (e) {
      setDl((d) => ({ ...d, [att.transferId]: { status: 'error', msg: String(e?.message || e) } }));
    }
  }

  // Renvoie { subject, body } déchiffré (ou null si verrouillé / impossible)
  const decrypt = useCallback(async (o) => {
    if (!o.isEncrypted) return { subject: o.subject, body: o.body };
    if (decCache.has(o.messageId ?? o.id)) return decCache.get(o.messageId ?? o.id);
    if (!privateKey || !o.encKey) return null;
    try {
      const brut = await decryptMessage(o.ciphertext, o.iv, o.encKey, privateKey);
      // Qui a écrit ? Vérifié ici, sur l'appareil ; affiché depuis le texte SIGNÉ.
      const v = await verifierContenu(brut);
      const expediteur = o.from?.email || null;
      const mesAdresses = [user?.email, await adresseFederee()].filter(Boolean);
      const estExpediteur = !!o.from?.id && o.from.id === user?.id;
      const etat = etatSignature(v, {
        cleAnnuaire: o.from?.signPublicKey || null,
        cleRetenue: cleSignatureRetenue(expediteur),
        mesAdresses,
        estExpediteur,
      });
      if (etat.retenir && expediteur) retenirCleSignature(expediteur, etat.retenir);
      // Box maison (étape 3) : l'auteur nous donne le droit de déposer chez sa box. Retenu
      // seulement si le message est confirmé de lui, et le descripteur signé par la même identité.
      if (v.objet?.depot && expediteur && !estExpediteur) {
        retenirDescripteur({ de: expediteur, descripteur: v.objet.depot, niveau: etat.niveau, cleAuteur: v.cle, mesAdresses }).catch(() => {});
      }
      // Lot 2 du journal des clés : la tête que l'auteur a vue, comparée à celle de cet appareil.
      if (v.objet?.journal && !estExpediteur) {
        comparerTeteRecue(v.objet.journal, {
          obtenirCoherence: async (de, a) => (await api.get(`/transparence/coherence?de=${de}&a=${a}`)).preuve,
        }).then((r) => { if (r.statut === 'equivoque') garderAlertes(user?.email, [r.alerte], [r.preuve]); }).catch(() => {});
      }
      const { journal: _tete, ...affiche } = v.objet || {};
      const dec = { ...affiche, signature: { ...etat, cle: v.cle || null } };
      decCache.set(o.messageId ?? o.id, dec);
      return dec;
    } catch { return null; }
  }, [privateKey, user?.id, user?.email]);

  const load = useCallback(() => {
    setLoading(true);
    const qs = query ? `&q=${encodeURIComponent(query)}` : '';
    api.get(`/mail?folder=${folder}${qs}`)
      .then(async (r) => {
        const rows = await Promise.all(r.items.map(async (m) => {
          if (!m.isEncrypted) return { ...m, locked: false };
          const dec = await decrypt(m);
          if (!dec) return { ...m, locked: true, subject: tr("Message chiffré"), snippet: '' };
          return { ...m, locked: false, subject: dec.subject || tr("(sans objet)"), snippet: snip(dec.body) };
        }));
        setItems(rows);
      })
      .finally(() => setLoading(false));
  }, [folder, query, decrypt]);

  useEffect(() => { load(); }, [load, reloadKey]);
  useEffect(() => { setSelected(null); setDetail(null); setSnoozeOpen(false); setMoveOpen(false); }, [folder]);

  // ── Remise directe : le courrier que le serveur a oublié, gardé sur ce PC ──────────
  // Les copies locales se mêlent à la liste du serveur. Un même élément peut exister des
  // deux côtés tant qu'un autre appareil ne l'a pas confirmé : la version du serveur
  // l'emporte alors, et les actions s'appliquent aux deux.
  const locaux = useCourrierLocal();
  const [lignesLocales, setLignesLocales] = useState([]);
  useEffect(() => {
    let vivant = true;
    const q = String(query || '').trim().toLowerCase();
    (async () => {
      if (!dossierLocalPossible(folder)) { setLignesLocales([]); return; }
      const rows = [];
      for (const el of locaux) {
        if (el.folder !== folder) continue;
        const peopleLabel = el.from?.displayName || el.from?.email || tr("Inconnu");
        let row;
        if (el.isEncrypted) {
          const dec = await decrypt(el);
          row = dec ? { ...el, locked: false, subject: dec.subject || tr("(sans objet)"), snippet: snip(dec.body) } : { ...el, locked: true, subject: tr("Message chiffré"), snippet: '' };
        } else {
          row = { ...el, locked: false, subject: el.subject || tr("(sans objet)"), snippet: snip(el.body || sansBalises(el.bodyHtml)) };
        }
        if (q && !`${row.subject} ${row.snippet}`.toLowerCase().includes(q)) continue;
        rows.push({ ...row, local: true, peopleLabel });
      }
      if (vivant) setLignesLocales(rows);
    })();
    return () => { vivant = false; };
  }, [locaux, folder, query, decrypt]);
  const surServeur = new Set(items.map((i) => i.itemId));
  const affiches = lignesLocales.length
    ? [...items, ...lignesLocales.filter((r) => !surServeur.has(r.itemId))].sort((a, b) => String(b.sentAt).localeCompare(String(a.sentAt)))
    : items;
  const estLocal = (itemId) => !surServeur.has(itemId) && locaux.some((e) => e.itemId === itemId);
  const optsLocales = () => ({ email: user.email, publicKey: user.publicKey, privateKey });
  // Une action sur un élément du serveur dont ce PC a AUSSI une copie : la copie suit, sinon
  // elle réapparaîtrait dans son ancien état une fois le serveur vidé.
  const copieSuit = (itemId, f) => { if (locaux.some((e) => e.itemId === itemId)) f().catch(() => {}); };
  const nonLusLocaux = locaux.filter((e) => e.folder === 'inbox' && !e.isRead && !surServeur.has(e.itemId)).length;

  async function ouvrirLocal(item) {
    const el = locaux.find((e) => e.itemId === item.itemId) || item;
    setSelected(el.itemId); setSnoozeOpen(false);
    const dec = el.isEncrypted ? await decrypt(el) : null;
    setDetail({
      ...el,
      local: true,
      locked: el.isEncrypted && !dec,
      subject: el.isEncrypted ? (dec?.subject || tr("(sans objet)")) : el.subject,
      body: el.isEncrypted ? (dec?.body ?? null) : el.body,
      bodyHtml: el.isEncrypted ? null : (el.bodyHtml || null),
      attachments: (el.isEncrypted ? dec?.attachments : null) || [],
      signature: el.isEncrypted ? (dec?.signature || null) : null,
      // Les pièces du courrier venu du dehors voyagent DANS la copie (le serveur les a oubliées).
      pieces: el.isEncrypted ? [] : (el.attachments || []),
      to: el.to || [], cc: el.cc || [],
      thread: [],
    });
    if (!el.isRead) modifierLocal({ ...optsLocales(), itemId: el.itemId, changements: { isRead: true } }).catch(() => {});
  }

  async function openItem(item) {
    if (estLocal(item.itemId)) { await ouvrirLocal(item); return; }
    if (folder === 'drafts') {
      const { item: d } = await api.get(`/mail/${item.itemId}`);
      const dec = (await decrypt(d)) || { subject: '', body: '' };
      openCompose({ to: d.to.map((x) => x.email), cc: d.cc.map((x) => x.email), subject: dec.subject || '', body: dec.body || '', draftId: item.itemId });
      return;
    }
    setSelected(item.itemId); setSnoozeOpen(false);
    const { item: d } = await api.get(`/mail/${item.itemId}`);
    const dec = await decrypt(d);
    const view = {
      ...d,
      locked: d.isEncrypted && !dec,
      subject: d.isEncrypted ? (dec?.subject || tr("(sans objet)")) : d.subject,
      body: d.isEncrypted ? (dec?.body ?? null) : d.body,
      // Le HTML d'origine d'un courrier venu du dehors. Un envoi commercial n'a souvent
      // AUCUNE version texte : sans lui, le message s'affiche VIDE alors que l'objet et
      // l'expéditeur, eux, s'affichent — rien ne signale la perte.
      bodyHtml: d.isEncrypted ? null : (d.bodyHtml || null),
      attachments: (d.isEncrypted ? dec?.attachments : null) || [],
      signature: d.isEncrypted ? (dec?.signature || null) : null,
      // Pièces jointes du courrier entrant (sur le serveur). Distinctes des pièces d'un
      // message chiffré, qui voyagent en pair-à-pair et vivent DANS le déchiffré.
      pieces: d.attachments || [],
      thread: await Promise.all(d.thread.map(async (t) => {
        if (!t.isEncrypted) return t;
        const td = await decrypt(t);
        return { ...t, body: td?.body ?? null, subject: td?.subject ?? null, locked: !td };
      })),
    };
    setDetail(view);
    if (!item.isRead) {
      setItems((prev) => prev.map((i) => (i.itemId === item.itemId ? { ...i, isRead: true } : i)));
      copieSuit(item.itemId, () => modifierLocal({ ...optsLocales(), itemId: item.itemId, changements: { isRead: true } }));
      onChanged();
    }
  }

  function toggleStar(e, item) {
    e.stopPropagation();
    const v = !item.isStarred;
    if (estLocal(item.itemId)) { modifierLocal({ ...optsLocales(), itemId: item.itemId, changements: { isStarred: v } }).catch(() => {}); return; }
    setItems((prev) => prev.map((i) => (i.itemId === item.itemId ? { ...i, isStarred: v } : i)));
    api.patch(`/mail/${item.itemId}`, { isStarred: v }).catch(() => {});
    copieSuit(item.itemId, () => modifierLocal({ ...optsLocales(), itemId: item.itemId, changements: { isStarred: v } }));
  }

  function afterRemove(itemId) {
    setItems((prev) => prev.filter((i) => i.itemId !== itemId));
    if (selected === itemId) { setSelected(null); setDetail(null); }
    onChanged();
  }
  async function move(itemId, toFolder) {
    if (estLocal(itemId)) await modifierLocal({ ...optsLocales(), itemId, changements: { folder: toFolder } });
    else {
      await api.patch(`/mail/${itemId}`, { folder: toFolder });
      copieSuit(itemId, () => modifierLocal({ ...optsLocales(), itemId, changements: { folder: toFolder } }));
    }
    setMoveOpen(false); afterRemove(itemId); loadCategories();
  }
  async function remove(itemId) {
    if (estLocal(itemId)) {
      // Depuis la corbeille, la copie de ce PC est la DERNIÈRE : le serveur l'a déjà oubliée.
      const el = locaux.find((e) => e.itemId === itemId);
      if (el?.folder === 'trash' && !window.confirm(tr("Ce message n’existe plus que sur ce PC. Le supprimer définitivement ?"))) return;
      await supprimerLocal({ ...optsLocales(), itemId });
    } else {
      await api.del(`/mail/${itemId}`);
      copieSuit(itemId, () => supprimerLocal({ ...optsLocales(), itemId }));
    }
    afterRemove(itemId);
  }
  async function markUnread(itemId) {
    if (estLocal(itemId)) await modifierLocal({ ...optsLocales(), itemId, changements: { isRead: false } });
    else {
      await api.patch(`/mail/${itemId}`, { isRead: false });
      setItems((prev) => prev.map((i) => (i.itemId === itemId ? { ...i, isRead: false } : i)));
      copieSuit(itemId, () => modifierLocal({ ...optsLocales(), itemId, changements: { isRead: false } }));
    }
    setSelected(null); setDetail(null); onChanged();
  }

  function reply() {
    if (!detail) return;
    const base = detail.subject || '';
    openCompose({ to: [detail.from.email], subject: base.startsWith('RE:') ? base : `RE: ${base}`, inReplyTo: detail.messageId });
  }

  const currentCat = categories.find((c) => c.folder === folder) || null;
  const folderLabel = currentCat ? currentCat.name : FOLDERS.find((f) => f.key === folder)?.label;
  // Destinations du bouton « Classer » : boîte de réception, archives et catégories, sauf le dossier courant.
  const moveTargets = [{ folder: 'inbox', name: tr("Boîte de réception") }, { folder: 'archive', name: tr("Archives") }, ...categories]
    .filter((t) => t.folder !== folder);

  return (
    <div className="mail">
      <aside className="folders">
        <button className="btn block compose-btn" onClick={() => openCompose({})}><Icon name="compose" size={17} /> {tr("Nouveau message")}</button>
        <div className="folders-label">{tr("Dossiers")}</div>
        {FOLDERS.map((f) => {
          const c = counts[f.key] || { total: 0, unread: 0 };
          const badge = f.key === 'inbox' ? c.unread + nonLusLocaux : (f.key === 'drafts' || f.key === 'scheduled' || f.key === 'snoozed') ? c.total : 0;
          return (
            <button key={f.key} className={`folder ${folder === f.key && !extAccount && !sharedBox && !proche ? 'active' : ''}`} onClick={() => { setFolder(f.key); setExtAccount(null); setSharedBox(null); setProche(false); }}>
              <Icon name={f.icon} size={18} />
              <span className="lbl">{f.label}</span>
              {badge > 0 && <span className="count">{badge}</span>}
            </button>
          );
        })}
        {categories.length > 0 && <div className="folders-label" style={{ marginTop: 14 }}>{tr("Catégories")}</div>}
        {categories.map((c) => {
          const cnt = counts[c.folder] || { unread: c.unread };
          return (
            <button key={c.id} className={`folder ${folder === c.folder && !extAccount && !sharedBox && !proche ? 'active' : ''}`} onClick={() => { setFolder(c.folder); setExtAccount(null); setSharedBox(null); setProche(false); }} title={retentionText(c, categories) || c.name}>
              <span className="cat-dot" style={{ background: c.color }} />
              <span className="lbl" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
              {cnt.unread > 0 && <span className="count">{cnt.unread}</span>}
            </button>
          );
        })}
        {procheEtat.visible && (
          <button className={`folder ${proche ? 'active' : ''}`} onClick={() => { setProche(true); setExtAccount(null); setSharedBox(null); setSelected(null); setDetail(null); }} title={tr("Courrier reçu chez la box d’un proche, gardé sur cet appareil")}>
            <Icon name="archive" size={18} />
            <span className="lbl">{tr("Reçus chez un proche")}</span>
            {procheEtat.nonLus > 0 && <span className="count">{procheEtat.nonLus}</span>}
          </button>
        )}
        {boxes.length > 0 && <div className="folders-label" style={{ marginTop: 14 }}>{tr("Boîtes partagées")}</div>}
        {boxes.map((b) => (
          <button key={b.id} className={`folder ${sharedBox?.id === b.id && !proche ? 'active' : ''}`} onClick={() => { setSharedBox(b); setExtAccount(null); setProche(false); setSelected(null); setDetail(null); }} title={b.address}>
            <Icon name="users" size={18} />
            <span className="lbl" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{b.name}</span>
            {b.unread > 0 && <span className="count">{b.unread}</span>}
          </button>
        ))}
        {accounts.length > 0 && <div className="folders-label" style={{ marginTop: 14 }}>{tr("Comptes externes")}</div>}
        {accounts.map((a) => (
          <button key={a.id} className={`folder ${extAccount?.id === a.id && !proche ? 'active' : ''}`} onClick={() => { setExtAccount(a); setSharedBox(null); setProche(false); setSelected(null); setDetail(null); }} title={a.email}>
            <Icon name="mail" size={18} />
            <span className="lbl" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.label || a.email}</span>
            {a.unread > 0 && <span className="count">{a.unread}</span>}
          </button>
        ))}

        {boxEspace ? (() => {
          // Avec une place réservée : la part prise de cette place. Sinon : le remplissage du support.
          const pct = boxEspace.limite
            ? Math.min(100, Math.round((boxEspace.courrier / boxEspace.limite) * 100))
            : Math.min(100, Math.round(((boxEspace.total - boxEspace.libre) / boxEspace.total) * 100));
          const centralAlerte = quota && !quota.illimite && (quota.plein || quota.pourcent >= 80);
          return (
            <div className="quota" title={tr("Votre courrier sur la box : {v1}{v2}. Support {v3} : {v4} libres sur {v5}.{v6}", { v1: fmtSize(boxEspace.courrier), v2: boxEspace.limite ? ` sur ${fmtSize(boxEspace.limite)} réservés` : '', v3: boxEspace.externe ? 'externe' : 'de la box', v4: fmtSize(boxEspace.libre), v5: fmtSize(boxEspace.total), v6: quota ? ` Serveur : ${quota.illimite ? `${fmtSize(quota.utilises)}, sans limite` : `${fmtSize(quota.utilises)} sur ${fmtSize(quota.limite)}`}.` : '' })}>
              <div className="quota-tete">
                <Icon name="archive" size={14} />
                {tr("<1>Stockage de la box</1><2>{pct} %</2>", { pct }, [<span />, <span className="quota-pct" />])}
              </div>
              <div className={`quota-barre ${pct >= 95 ? 'plein' : pct >= 80 ? 'haut' : ''}`}>
                <span style={{ width: `${pct}%` }} />
              </div>
              <div className="quota-txt">
                {boxEspace.limite
                  ? <>{tr("Courrier {v1} sur {v2} réservés", { v1: fmtSize(boxEspace.courrier), v2: fmtSize(boxEspace.limite) })}</>
                  : <>{tr("Courrier {v1} · {v2} libres sur {v3}", { v1: fmtSize(boxEspace.courrier), v2: fmtSize(boxEspace.libre), v3: fmtSize(boxEspace.total) })}</>}
                {boxEspace.plein
                  ? <b> {tr("— limite atteinte : les nouveaux messages restent sur le serveur.")}</b>
                  : pct >= 95 && <b> {tr("— la box est presque pleine.")}</b>}
              </div>
              {centralAlerte && (
                <div className="quota-txt"><b>{tr("Serveur : {v1} sur {v2}{v3}", { v1: fmtSize(quota.utilises), v2: fmtSize(quota.limite), v3: quota.plein ? tr(", plein : les nouveaux messages sont refusés.") : tr(", bientôt plein.") })}</b></div>
              )}
            </div>
          );
        })() : quota && (
          <div className="quota" title={quota.illimite ? tr("Aucune limite") : tr("{v1} sur {v2}", { v1: fmtSize(quota.utilises), v2: fmtSize(quota.limite) })}>
            <div className="quota-tete">
              <Icon name="archive" size={14} />
              <span>{tr("Stockage")}</span>
              {!quota.illimite && <span className="quota-pct">{quota.pourcent}&nbsp;%</span>}
            </div>
            {quota.illimite ? (
              <div className="quota-txt">{tr("{v1} — sans limite", { v1: fmtSize(quota.utilises) })}</div>
            ) : (
              <>
                {/* La barre dit la VÉRITÉ, quitte à paraître vide : un trait affiché pour
                    « faire joli » ferait croire à une occupation qui n'existe pas. Le
                    chiffre en toutes lettres, lui, reste informatif à 0 %. */}
                <div className={`quota-barre ${quota.plein ? 'plein' : quota.pourcent >= 80 ? 'haut' : ''}`}>
                  <span style={{ width: `${quota.pourcent}%` }} />
                </div>
                <div className="quota-txt">
                  {tr("{v1} sur {v2}", { v1: fmtSize(quota.utilises), v2: fmtSize(quota.limite) })}
                  {quota.plein && <b> {tr("— boîte pleine, les nouveaux messages sont refusés.")}</b>}
                </div>
              </>
            )}
          </div>
        )}
      </aside>

      {proche ? (
        <ChezUnProche openCompose={openCompose} />
      ) : sharedBox ? (
        <SharedMail box={sharedBox} reloadKey={reloadKey} onChanged={refreshAll} />
      ) : extAccount ? (
        <ExtMail account={extAccount} reloadKey={reloadKey} onChanged={refreshAll} />
      ) : boiteDansLApp ? (
        <EcranHorsServeur />
      ) : (
       <>
      <section className="msglist">
        <div className="msglist-head">{currentCat && <span className="cat-dot" style={{ background: currentCat.color }} />}{folderLabel}{loading && <span className="spinner" style={{ width: 13, height: 13, borderWidth: 2 }} />}</div>
        {currentCat && retentionText(currentCat, categories) && (
          <div className="cat-retention"><Icon name="clock" size={12} /> {retentionText(currentCat, categories)}</div>
        )}
        <ArchivageAuto />
        <ReleveAuto declencheur={reloadKey} />
        <AlerteRelais />
        <PropositionRemise />
        <RappelHorsServeur />
        {folder === 'inbox' && <BandeauConservation onReglages={() => window.dispatchEvent(new CustomEvent('comet:ouvrir-reglages', { detail: { section: 'confidentialite' } }))} />}
        {affiches.length === 0 && !loading && (
          folder === 'inbox' && !query ? (
            <div className="empty" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, textAlign: 'center', padding: '38px 20px' }}>
              <div style={{ width: 56, height: 56, borderRadius: 16, display: 'grid', placeItems: 'center', background: 'var(--accent)', color: '#fff' }}><Icon name="mail" size={26} /></div>
              <div>
                <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--text)' }}>{tr("Bienvenue dans Crymios")}</div>
                <div style={{ fontSize: 13, marginTop: 4, maxWidth: 320 }}>{tr("Votre messagerie et l'espace de votre équipe, chiffrés de bout en bout. Pour démarrer :")}</div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center' }}>
                <button className="btn" onClick={() => openCompose({})}><Icon name="compose" size={15} /> {tr("Écrire un message")}</button>
                {onNavigate && <button className="btn ghost" onClick={() => onNavigate('chat')}><Icon name="chat" size={15} /> {tr("Ouvrir le canal Général")}</button>}
              </div>
            </div>
          ) : (
            <div className="empty">{query ? tr("Aucun message ne correspond à votre recherche.") : tr("Aucun message ici.")}</div>
          )
        )}
        {affiches.map((m) => (
          <div key={m.itemId} className={`msg-row ${!m.isRead ? 'unread' : ''} ${selected === m.itemId ? 'active' : ''}`} onClick={() => openItem(m)}>
            <Avatar name={m.peopleLabel} color={m.from?.avatarColor} size={40} />
            <div className="body">
              <div className="line1">
                <span className="who">{m.peopleLabel}</span>
                {m.isEphemeral && <Icon name="clock" size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                <span className="date">{fmtDate(m.sentAt)}</span>
              </div>
              <div className="subj">
                {m.aiOrigin && <span className="draft-tag" title={m.aiOrigin.label}>{tr("Rédigé par IA ·")} </span>}
                {m.isDraft && <span className="draft-tag">{tr("[Brouillon]")} </span>}
                {folder === 'scheduled' && m.scheduledAt && <span className="draft-tag" style={{ color: 'var(--accent)' }}><Icon name="clock" size={11} /> {fmtSched(m.scheduledAt)} </span>}
                {folder === 'snoozed' && m.snoozedUntil && <span className="draft-tag" style={{ color: 'var(--accent)' }}><Icon name="clock" size={11} /> {fmtDate(m.snoozedUntil)} </span>}
                {m.locked ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--muted)' }}><Icon name="lock" size={13} /> {tr("Message chiffré")}</span> : m.subject}
              </div>
              <div className="snip">{m.locked ? tr("Connectez-vous pour déchiffrer") : (m.snippet || tr("Aucun aperçu"))}</div>
            </div>
            <button className={`star ${m.isStarred ? 'on' : ''}`} onClick={(e) => toggleStar(e, m)} title={tr("Épingler")}><Icon name="star" filled={m.isStarred} size={16} /></button>
          </div>
        ))}
      </section>

      <section className="reader">
        {!detail ? (
          <div className="reader-empty"><div><div className="big"><Icon name="mail" size={26} /></div>{tr("Sélectionnez un message à lire.")}</div></div>
        ) : (
          <>
            <div className="reader-head">
              <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {detail.isEncrypted && <Icon name="lock" size={16} style={{ color: 'var(--accent)' }} />}
                {detail.locked ? tr("Message chiffré (verrouillé)") : detail.subject}
              </h2>
              <div className="reader-from">
                <Avatar name={detail.from?.displayName} color={detail.from?.avatarColor} size={42} />
                <div className="meta">
                  <div className="n" style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    {detail.from?.displayName}
                    {detail.isEncrypted && <span className="verified" title={detail.signature?.niveau === 'signe' ? tr("Chiffré de bout en bout et signé par son auteur.") : tr("Chiffré de bout en bout. Ce message n’est pas signé par son auteur : la ligne « De » est celle qu’affirme le serveur.")}><Icon name="badge" size={13} /> {tr("Chiffré")}</span>}
                    {detail.isEncrypted && detail.signature?.niveau !== 'non-signe' && detail.signature?.niveau && ['signe', 'non-confirme'].includes(detail.signature.niveau) && <SignatureAuteur signature={detail.signature} expediteur={detail.from} />}
                  </div>
                  <div className="e">{detail.from?.email}</div>
                  {detail.aiOrigin && <div className="e">
                    {tr("Rédigé par IA · {label}", { label: detail.aiOrigin.label })}
                    {detail.from?.id !== user.id && (aiException?.id === detail.aiOrigin.id && aiException.allowed
                      ? <span role="status"> {tr("· Agent autorisé")}</span>
                      : <button type="button" className="btn ghost" disabled={aiException?.id === detail.aiOrigin.id && aiException.pending}
                        onClick={() => allowAi(detail.aiOrigin)}>{tr("Autoriser cet agent")}</button>)}
                    {aiException?.id === detail.aiOrigin.id && aiException.error && <div role="alert">{aiException.error}</div>}
                  </div>}
                </div>
                <div className="d">{fmtDate(detail.sentAt)}</div>
              </div>
              {detail.isEncrypted && detail.signature && !['signe', 'non-confirme', 'non-signe'].includes(detail.signature.niveau) && (
                <SignatureAuteur signature={detail.signature} expediteur={detail.from} onAccepte={() => { decCache.delete(detail.messageId); openItem({ itemId: detail.itemId }); }} />
              )}
              <VerificationFederee personne={detail.from} />
              {(detail.to.length > 0 || detail.cc.length > 0) && (
                <div style={{ marginTop: 12, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {detail.to.map((p) => <span key={'t' + p.id} className="chip"><Avatar name={p.displayName} color={p.avatarColor} size={18} />{p.displayName}</span>)}
                  {detail.cc.map((p) => <span key={'c' + p.id} className="chip"><span className="lead">Cc</span><Avatar name={p.displayName} color={p.avatarColor} size={18} />{p.displayName}</span>)}
                </div>
              )}
              {/* Destinataires d'autres serveurs Comet (dossier Envoyés) : même numéro de sécurité. */}
              {[...detail.to, ...detail.cc].filter((p) => p.federe && p.id !== detail.from?.id).map((p) => (
                <div key={'f' + p.id} style={{ marginTop: 6, fontSize: 12 }}>{p.email} <VerificationFederee personne={p} /></div>
              ))}
            </div>

            <div className="reader-actions">
              {folder === 'scheduled' ? (
                <button className="btn subtle" onClick={() => remove(detail.itemId)} style={{ color: 'var(--danger)' }}><Icon name="close" size={16} /> {tr("Annuler l'envoi")}</button>
              ) : (
                <>
                  {!detail.relais && <button className="btn subtle" onClick={reply}><Icon name="reply" size={16} /> {tr("Répondre")}</button>}
                  {detail.local ? null : folder === 'snoozed'
                    ? <button className="icon-btn" onClick={() => doSnooze(detail.itemId, null)}><Icon name="inbox" size={16} /> {tr("Remettre en boîte")}</button>
                    : <button className="icon-btn" onClick={() => setSnoozeOpen((v) => !v)}><Icon name="clock" size={16} /> {tr("Reporter")}</button>}
                  {folder !== 'archive' && <button className="icon-btn" onClick={() => move(detail.itemId, 'archive')}><Icon name="archive" size={16} /> {tr("Archiver")}</button>}
                  {folder !== 'sent' && folder !== 'drafts' && (
                    <button className="icon-btn" onClick={() => { setMoveOpen((v) => !v); setSnoozeOpen(false); }}><Icon name="flag" size={16} /> {tr("Classer")}</button>
                  )}
                  <button className="icon-btn" onClick={() => remove(detail.itemId)}><Icon name="trash" size={16} /> {tr("Supprimer")}</button>
                  <button className="icon-btn" onClick={() => markUnread(detail.itemId)}><Icon name="mail" size={16} /> {tr("Marquer non lu")}</button>
                </>
              )}
            </div>
            {moveOpen && (
              <div className="snooze-row">
                <span className="setting-desc" style={{ margin: 0 }}>{tr("Classer dans :")}</span>
                {moveTargets.map((t) => (
                  <button key={t.folder} className="btn ghost" onClick={() => move(detail.itemId, t.folder)}>
                    {t.color && <span className="cat-dot" style={{ background: t.color }} />}{t.name}
                  </button>
                ))}
                {categories.length === 0 && <span className="setting-desc" style={{ margin: 0 }}>{tr("Créez des catégories dans Paramètres → Tri et catégories.")}</span>}
              </div>
            )}
            {snoozeOpen && folder !== 'snoozed' && (
              <div className="snooze-row">
                <span className="setting-desc" style={{ margin: 0 }}>{tr("Reporter à :")}</span>
                {snoozePresets().map(([label, iso]) => <button key={label} className="btn ghost" onClick={() => doSnooze(detail.itemId, iso)}>{label}</button>)}
              </div>
            )}

            {detail.attachments.length > 0 && (
              <div className="att-list">
                {detail.attachments.map((att) => {
                  const st = dl[att.transferId];
                  // Fichier volumineux non chiffré (web-seed serveur) : téléchargement direct
                  // via le navigateur (streamé, sans charger le fichier en mémoire) + un client BitTorrent.
                  const large = att.webseed?.downloadUrl;
                  return (
                    <div key={att.transferId} className="att-item">
                      <Icon name="paperclip" size={16} style={{ color: 'var(--accent)' }} />
                      <div className="att-meta">
                        <div className="att-name">{att.filename}</div>
                        <div className="att-sub">{fmtSize(att.size)} · {large ? tr("fichier volumineux (non chiffré)") : att.torrent ? tr("torrent chiffré (client requis)") : tr("pair-à-pair, chiffré")}</div>
                      </div>
                      {large ? (
                        <>
                          <a className="btn subtle" href={att.webseed.downloadUrl} download={att.filename} title={tr("Téléchargement direct (HTTP)")}><Icon name="draft" size={14} /> {tr("Télécharger")}</a>
                        </>
                      ) : st?.status === 'loading' ? <span className="att-status">{att.torrent ? '…' : `${st.pct}%`}</span>
                        : st?.status === 'error' ? <span className="att-status err" title={st.msg}>{tr("Échec — {msg}", { msg: st.msg })}</span>
                        : st?.status === 'done' ? <span className="att-status ok"><Icon name="check" size={14} /> {tr("Reçu")}</span>
                        : <button className="btn subtle" onClick={() => att.torrent ? downloadTorrent(att) : downloadAttachment(att)}><Icon name="draft" size={14} /> {tr("Télécharger")}</button>}
                    </div>
                  );
                })}
              </div>
            )}

            {detail.pieces.length > 0 && (
              <div className="att-list">
                {detail.pieces.map((p) => {
                  const st = dl[`pj${p.index}`];
                  return (
                    <div key={`pj${p.index}`} className={`att-item ${p.disponible ? '' : 'att-absente'}`}>
                      <Icon name="paperclip" size={16} style={{ color: p.disponible ? 'var(--accent)' : 'var(--muted)' }} />
                      <div className="att-meta">
                        <div className="att-name">{p.filename}</div>
                        <div className="att-sub">{fmtSize(p.size)}{p.disponible ? '' : ` · ${ETAT_PIECE[p.etat] || 'indisponible'}`}</div>
                      </div>
                      {!p.disponible ? null
                        : st?.status === 'loading' ? <span className="att-status">…</span>
                        : st?.status === 'error' ? <span className="att-status err" title={st.msg}>{tr("Échec — {msg}", { msg: st.msg })}</span>
                        : st?.status === 'done' ? <span className="att-status ok"><Icon name="check" size={14} /> {tr("Reçu")}</span>
                        : <button className="btn subtle" onClick={() => downloadPiece(p)}><Icon name="draft" size={14} /> {tr("Télécharger")}</button>}
                    </div>
                  );
                })}
              </div>
            )}

            {detail.local && (
              <div className="eph-banner">
                <Icon name="download" size={14} />
                {detail.relais
                  ? tr("Reçu par votre domaine, à {adresse}, et gardé sur ce PC. Aucun serveur Crymios ne l’a vu. On ne peut pas encore répondre depuis cette adresse.", { adresse: detail.relais.adresse })
                  : tr("Gardé sur ce PC (remise directe) : le serveur n’en a plus de copie, et vos autres appareils ne l’affichent pas.")}
              </div>
            )}

            {detail.isEphemeral && (
              <div className="eph-banner">
                <Icon name="clock" size={14} />
                {detail.burnAfterRead
                  ? tr("Message éphémère — détruit après cette lecture.")
                  : tr("Message éphémère — expire le {v1}.", { v1: new Date(detail.expiresAt.replace(' ', 'T') + 'Z').toLocaleString(locale()) })}
              </div>
            )}

            {detail.locked ? (
              <div className="reader-body" style={{ color: 'var(--muted)' }}>{tr("Ce message est chiffré et votre clé n'est pas disponible sur cet appareil. Reconnectez-vous pour le déchiffrer.")}</div>
            ) : detail.bodyHtml ? (
              // Un courrier du dehors porte sa vraie forme en HTML — et parfois RIEN
              // d'autre. On l'affiche tel qu'il a été écrit, dans un cadre d'où rien ne
              // sort tant que le lecteur n'a pas dit oui.
              <MailHtmlView html={detail.bodyHtml} cle={detail.itemId} expediteur={detail.from?.email} />
            ) : detail.thread.length > 1 ? (
              detail.thread.map((t) => (
                <div key={t.id} className="thread-item">
                  <div className="meta"><b>{t.from?.displayName}</b> · {fmtDate(t.sentAt)}</div>
                  <div className="thread-body">{t.locked ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--muted)' }}><Icon name="lock" size={13} /> {tr("Verrouillé")}</span> : t.body}</div>
                </div>
              ))
            ) : detail.body ? (
              <div className="reader-body">{detail.body}</div>
            ) : (
              // Dire « vide » plutôt que de laisser une page blanche : sans cette
              // phrase, un message dont le corps n'est pas descendu est indiscernable
              // d'un message que l'expéditeur a réellement laissé vide.
              <div className="reader-body" style={{ color: 'var(--muted)' }}>{tr("(message sans texte)")}</div>
            )}
            {/* Les fichiers des liens de partage cités dans le message, à ouvrir sans le quitter. */}
            {!detail.locked && (
              <LiensFichiers texte={[detail.body, detail.bodyHtml, ...(detail.thread || []).map((t) => (t.locked ? '' : t.body))].filter(Boolean).join('\n')} />
            )}
          </>
        )}
      </section>
       </>
      )}
    </div>
  );
}
