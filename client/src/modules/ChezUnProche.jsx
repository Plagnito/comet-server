// Box maison, étape 4 : les messages reçus CHEZ UN PROCHE (invite-app.js). Ils ne sont pas sur
// le serveur : l'appareil les a relevés chez la box du proche et les garde lui-même. Lecture,
// réponse, suppression ; tout le déchiffrement se fait ici, comme pour le reste du courrier.
import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '../api.js';
import { useAuth } from '../auth.jsx';
import { decryptMessage, verifierContenu, etatSignature } from '../crypto.js';
import { decryptAttachment } from '../p2p.js';
import { retenirDescripteur } from '../depot-app.js';
import { cleSignatureRetenue, retenirCleSignature } from '../federation.js';
import { messagesInvite, marquerLuInvite, supprimerMessageInvite, releverInvite, suivreInvite, derniereReleve, carnetInvite } from '../invite-app.js';
import { Avatar } from '../components/shell-meta.jsx';
import Icon from '../components/Icon.jsx';
import SignatureAuteur from '../components/SignatureAuteur.jsx';
import { tr, locale } from '../i18n.js';

const snip = (b) => String(b || '').replace(/\s+/g, ' ').trim().slice(0, 140);
function fmtDate(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
  return d.toLocaleDateString(locale());
}
const dateDe = (m) => m.envoyeLe || (m.recuLe ? String(m.recuLe).replace(' ', 'T') + 'Z' : '');

export default function ChezUnProche({ openCompose }) {
  const { user, privateKey } = useAuth();
  const moi = user?.email || '';
  const [items, setItems] = useState([]);
  const [selId, setSelId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [dl, setDl] = useState({});
  const cache = useRef(new Map());

  // Déchiffre et vérifie l'auteur, sur l'appareil. Même logique que la boîte de réception.
  const dechiffrer = useCallback(async (m) => {
    if (cache.current.has(m.id)) return cache.current.get(m.id);
    if (!privateKey) return null;
    try {
      const brut = await decryptMessage(m.chiffre.ciphertext, m.chiffre.iv, m.cleMessage, privateKey);
      const v = await verifierContenu(brut);
      const expediteur = m.de.adresse;
      const etat = etatSignature(v, {
        // Comme la box : la clé de signature que l'enveloppe annonce tient lieu d'annuaire ;
        // celle que cet appareil a déjà retenue pour cette adresse l'emporte.
        cleAnnuaire: m.de.cleSignature || null,
        cleRetenue: cleSignatureRetenue(expediteur),
        mesAdresses: [moi],
        estExpediteur: false,
      });
      if (etat.retenir) retenirCleSignature(expediteur, etat.retenir);
      if (v.objet?.depot) retenirDescripteur({ de: expediteur, descripteur: v.objet.depot, niveau: etat.niveau, cleAuteur: v.cle, mesAdresses: [moi] }).catch(() => {});
      const dec = { ...v.objet, signature: { ...etat, cle: v.cle || null } };
      cache.current.set(m.id, dec);
      return dec;
    } catch { return null; }
  }, [privateKey, moi]);

  const charger = useCallback(async () => {
    const ms = await messagesInvite(moi).catch(() => []);
    setItems(await Promise.all(ms.map(async (m) => ({ ...m, dec: await dechiffrer(m) }))));
  }, [moi, dechiffrer]);
  useEffect(() => { charger(); return suivreInvite(charger); }, [charger]);

  const sel = items.find((m) => m.id === selId) || null;
  const ouvrir = (m) => { setSelId(m.id); setMsg(''); if (!m.lu) marquerLuInvite(moi, m.id).catch(() => {}); };

  async function relever() {
    setBusy(true); setMsg('');
    try {
      const r = await releverInvite(moi);
      setMsg(r?.nouveaux ? `${r.nouveaux} nouveau${r.nouveaux > 1 ? 'x' : ''} message${r.nouveaux > 1 ? 's' : ''}.` : tr("Rien de nouveau."));
    } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  }
  async function supprimer(m) {
    const texte = carnetInvite(moi)?.sauvegarde
      ? tr("Supprimer ce message ? Il est effacé de cet appareil et de votre sauvegarde chez votre proche : il sera perdu.")
      : tr("Supprimer ce message ? Il n’existe que sur cet appareil : il sera perdu.");
    if (!window.confirm(texte)) return;
    await supprimerMessageInvite(moi, m.id);
    cache.current.delete(m.id);
    setSelId(null);
  }
  function repondre(m) {
    const sujet = m.dec?.subject || '';
    openCompose({
      to: [m.de.adresse],
      subject: /^re\s*:/i.test(sujet) ? sujet : `Re: ${sujet}`,
      body: tr("\n\n— Le {v1}, {nom} a écrit :\n{v3}", { v1: new Date(dateDe(m)).toLocaleString(locale()), nom: m.de.nom, v3: String(m.dec?.body || '').split('\n').map((l) => `> ${l}`).join('\n') }),
    });
  }
  // Pièce jointe : la copie de secours chiffrée du serveur (l'expéditeur l'y dépose pour qui
  // reçoit par dépôt). Pas de pair-à-pair ici : on ne connaît pas l'expéditeur côté serveur.
  async function telecharger(att) {
    setDl((d) => ({ ...d, [att.transferId]: { status: 'loading' } }));
    try {
      const res = await fetch(`/api/attachments/${att.transferId}`, { headers: { Authorization: 'Bearer ' + getToken() } });
      if (!res.ok) throw new Error(res.status === 404 ? tr("Pièce indisponible (déjà récupérée, ou expirée)") : tr("Erreur {status}", { status: res.status }));
      const bytes = await decryptAttachment(await res.arrayBuffer(), res.headers.get('X-IV'), att.key);
      const url = URL.createObjectURL(new Blob([bytes], { type: att.mimetype }));
      const a = document.createElement('a'); a.href = url; a.download = att.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDl((d) => ({ ...d, [att.transferId]: { status: 'done' } }));
    } catch (e) {
      setDl((d) => ({ ...d, [att.transferId]: { status: 'error', msg: e.message } }));
    }
  }

  const releve = derniereReleve(moi);
  return (
    <>
      <section className="msglist">
        <div className="msglist-head" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ flex: 1 }}>{tr("Reçus chez un proche")}</span>
          <button className="icon-btn" disabled={busy} onClick={relever} title={tr("Relever maintenant")}><Icon name="inbox" size={15} /></button>
        </div>
        <div className="cat-retention"><Icon name="lock" size={12} /> {carnetInvite(moi)?.sauvegarde ? tr("Gardés sur cet appareil, sauvegardés chez votre proche") : tr("Gardés sur cet appareil seulement")}{releve?.le ? tr(" · relevé à {v1}", { v1: new Date(releve.le).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) }) : ''}</div>
        {msg && <div className="cat-retention">{msg}</div>}
        {items.length === 0 && <div className="empty">{tr("Aucun message reçu chez votre proche pour l’instant.")}</div>}
        {items.map((m) => (
          <div key={m.id} className={`msg-row ${!m.lu ? 'unread' : ''} ${selId === m.id ? 'active' : ''}`} onClick={() => ouvrir(m)}>
            <Avatar name={m.de.nom} size={40} />
            <div className="body">
              <div className="line1">
                <span className="who">{m.de.nom}</span>
                <span className="date">{fmtDate(dateDe(m))}</span>
              </div>
              <div className="subj">
                {m.dec ? (m.dec.subject || tr("(sans objet)")) : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--muted)' }}><Icon name="lock" size={13} /> {tr("Message chiffré")}</span>}
              </div>
              <div className="snip">{m.dec ? (snip(m.dec.body) || tr("Aucun aperçu")) : tr("Connectez-vous pour déchiffrer")}</div>
            </div>
          </div>
        ))}
      </section>

      <section className="reader">
        {!sel ? (
          <div className="reader-empty"><div><div className="big"><Icon name="mail" size={26} /></div>{tr("Sélectionnez un message à lire.")}</div></div>
        ) : (
          <>
            <div className="reader-head">
              <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Icon name="lock" size={16} style={{ color: 'var(--accent)' }} />
                {sel.dec ? (sel.dec.subject || tr("(sans objet)")) : tr("Message chiffré (verrouillé)")}
              </h2>
              <div className="reader-from">
                <Avatar name={sel.de.nom} size={42} />
                <div className="meta">
                  <div className="n" style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    {sel.de.nom}
                    <span className="verified" title={tr("Chiffré de bout en bout, reçu chez votre proche : ni sa box ni le serveur ne peuvent le lire.")}><Icon name="badge" size={13} /> {tr("Chiffré")}</span>
                    {sel.dec?.signature && ['signe', 'non-confirme'].includes(sel.dec.signature.niveau) && <SignatureAuteur signature={sel.dec.signature} expediteur={{ email: sel.de.adresse, displayName: sel.de.nom }} />}
                  </div>
                  <div className="e">{sel.de.adresse}</div>
                </div>
                <div className="d">{fmtDate(dateDe(sel))}</div>
              </div>
              {sel.dec?.signature && !['signe', 'non-confirme', 'non-signe'].includes(sel.dec.signature.niveau) && (
                <SignatureAuteur signature={sel.dec.signature} expediteur={{ email: sel.de.adresse, displayName: sel.de.nom }}
                  onAccepte={() => { cache.current.delete(sel.id); charger(); }} />
              )}
            </div>
            <div className="reader-actions">
              <button className="btn subtle" disabled={!sel.dec} onClick={() => repondre(sel)}><Icon name="reply" size={16} /> {tr("Répondre")}</button>
              <button className="icon-btn" onClick={() => marquerLuInvite(moi, sel.id, false)}><Icon name="mail" size={16} /> {tr("Marquer non lu")}</button>
              <button className="icon-btn" onClick={() => supprimer(sel)}><Icon name="trash" size={16} /> {tr("Supprimer")}</button>
            </div>
            {sel.dec?.attachments?.length > 0 && (
              <div className="att-list">
                {sel.dec.attachments.map((att) => {
                  const st = dl[att.transferId];
                  return (
                    <div key={att.transferId} className="att-item">
                      <Icon name="paperclip" size={16} style={{ color: 'var(--accent)' }} />
                      <div className="att-meta"><div className="att-name">{att.filename}</div></div>
                      {st?.status === 'loading' ? <span className="att-status">…</span>
                        : st?.status === 'error' ? <span className="att-status err" title={st.msg}>{tr("Échec — {msg}", { msg: st.msg })}</span>
                        : st?.status === 'done' ? <span className="att-status ok"><Icon name="check" size={14} /> {tr("Reçu")}</span>
                        : <button className="btn subtle" onClick={() => telecharger(att)}><Icon name="draft" size={14} /> {tr("Télécharger")}</button>}
                    </div>
                  );
                })}
              </div>
            )}
            {!sel.dec
              ? <div className="reader-body" style={{ color: 'var(--muted)' }}>{tr("Ce message est chiffré et votre clé n’est pas disponible sur cet appareil. Reconnectez-vous pour le déchiffrer.")}</div>
              : sel.dec.body
                ? <div className="reader-body">{sel.dec.body}</div>
                : <div className="reader-body" style={{ color: 'var(--muted)' }}>{tr("(message sans texte)")}</div>}
          </>
        )}
      </section>
    </>
  );
}
