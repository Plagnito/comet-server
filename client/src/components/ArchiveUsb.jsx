// Archivage du courrier sur clé USB (docs/archive-usb.md) : réglages, passage automatique au
// branchement de la clé, lecture de l'archive et export lisible à la demande.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { archiver, lireArchive, DELAIS, DELAI_DEFAUT } from '../archive-usb.js';
import { dateDe, mbox } from '../export-mbox.js';
import Icon from './Icon.jsx';
import { tr, locale, unite } from '../i18n.js';

const pont = () => (typeof window !== 'undefined' ? window.cometDesktop?.archive : undefined);
const cleReglages = (userId) => `crymios.archiveUsb.${userId}`;
const LIBELLE_DELAI = { 7: tr("7 jours"), 30: tr("30 jours"), 90: tr("3 mois"), 365: tr("1 an") };
const RELANCE_MS = 6 * 60 * 60_000; // clé laissée branchée : un passage toutes les 6 h
const SONDE_MS = 10_000;

function lireReglages(userId) {
  try { return { cleId: null, auto: true, jours: DELAI_DEFAUT, ...JSON.parse(localStorage.getItem(cleReglages(userId)) || '{}') }; }
  catch { return { cleId: null, auto: true, jours: DELAI_DEFAUT }; }
}
function ecrireReglages(userId, r) {
  localStorage.setItem(cleReglages(userId), JSON.stringify(r));
  window.dispatchEvent(new CustomEvent('crymios:archive-reglages'));
}
const octetsLisibles = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} ${unite('Go')}` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} ${unite('Mo')}` : `${Math.max(1, Math.round(n / 1e3))} ${unite('ko')}`);
const jour = (s) => dateDe(s).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' });

/** Les clés branchées, sondées régulièrement (le branchement n'a pas d'événement côté page). */
function useCles() {
  const [cles, setCles] = useState([]);
  const sonder = useCallback(() => pont()?.cles().then(setCles).catch(() => setCles([])), []);
  useEffect(() => {
    if (!pont()) return undefined;
    sonder();
    const t = setInterval(sonder, SONDE_MS);
    return () => clearInterval(t);
  }, [sonder]);
  return [cles, sonder];
}

function useReglages(userId) {
  const [r, setR] = useState(() => lireReglages(userId));
  useEffect(() => {
    const h = () => setR(lireReglages(userId));
    window.addEventListener('crymios:archive-reglages', h);
    return () => window.removeEventListener('crymios:archive-reglages', h);
  }, [userId]);
  return [r, (maj) => { const n = { ...lireReglages(userId), ...maj }; ecrireReglages(userId, n); setR(n); }];
}

// Un seul passage à la fois dans toute l'app (réglages + passage automatique).
let passageEnCours = null;
function lancerPassage(opts) {
  if (!passageEnCours) {
    passageEnCours = archiver(opts).finally(() => {
      passageEnCours = null;
      window.dispatchEvent(new CustomEvent('crymios:archive-passage'));
    });
  }
  return passageEnCours;
}

/**
 * Passage automatique : monté dans la boîte de réception de l'app de bureau. Quand la clé
 * désignée apparaît, il archive ce qui dépasse le délai, puis se tait jusqu'au prochain
 * branchement (ou 6 h si la clé reste branchée).
 */
export function ArchivageAuto() {
  const { privateKey, user } = useAuth();
  const [cles] = useCles();
  const [reglages] = useReglages(user?.id);
  const [etat, setEtat] = useState(null);
  const dernier = useRef(new Map()); // cleId → horodatage du dernier passage

  const cle = cles.find((c) => c.id === reglages.cleId);
  useEffect(() => {
    if (!pont() || !cle || !reglages.auto || !privateKey || !user?.publicKey) return;
    const avant = dernier.current.get(cle.id);
    if (avant && Date.now() - avant < RELANCE_MS) return;
    dernier.current.set(cle.id, Date.now());
    setEtat({ en: true, archives: 0 });
    lancerPassage({
      racine: cle.racine, email: user.email, publicKey: user.publicKey, privateKey, jours: reglages.jours,
      surProgres: (b) => setEtat({ en: true, archives: b.archives }),
    }).then((b) => setEtat(b.archives || b.erreur ? { en: false, ...b } : null))
      .catch((e) => setEtat({ en: false, erreur: e.message }));
  }, [cle?.id, cle?.racine, reglages.auto, reglages.jours, privateKey, user?.email, user?.publicKey]);

  // Clé retirée : le prochain branchement relancera un passage.
  useEffect(() => { for (const id of [...dernier.current.keys()]) if (!cles.some((c) => c.id === id)) dernier.current.delete(id); }, [cles]);

  if (!etat) return null;
  return (
    <div className={`encart-etat ${etat.erreur ? 'alerte' : 'accent'}`} role="status" style={{ margin: '8px 12px' }}>
      <Icon name={etat.erreur ? 'alert' : 'archive'} size={16} />
      <div style={{ flex: 1 }}>
        {etat.en && <>{tr("Archivage sur la clé USB… {v1}", { v1: etat.archives ? tr("{archives} message(s) mis à l’abri", { archives: etat.archives }) : '' })}</>}
        {!etat.en && !etat.erreur && <>{tr("<1>{archives} message(s)</1> archivé(s) sur la clé USB et retiré(s) du serveur.", { archives: etat.archives }, [<b />])}</>}
        {!etat.en && etat.erreur && <>{etat.erreur}</>}
      </div>
      {!etat.en && <button className="btn ghost" onClick={() => setEtat(null)} aria-label={tr("Fermer")}><Icon name="close" size={14} /></button>}
    </div>
  );
}

function enregistrer(texte, nom) {
  const url = URL.createObjectURL(new Blob([texte], { type: 'application/mbox' }));
  const a = document.createElement('a');
  a.href = url; a.download = nom;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Une pièce jointe archivée est enregistrée comme un téléchargement (jamais ouverte dans la
// page : elle peut venir du dehors et n'est pas nettoyée).
function enregistrerPiece(p) {
  const octets = Uint8Array.from(atob(p.donnees), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([octets], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url; a.download = p.nom || 'piece-jointe';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Section des Paramètres → Confidentialité. */
export default function ArchiveUsb() {
  const { privateKey, user } = useAuth();
  const [cles, sonder] = useCles();
  const [reglages, regler] = useReglages(user?.id);
  const [resume, setResume] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [archive, setArchive] = useState(null); // { messages, illisibles }
  const [ouvert, setOuvert] = useState(null);

  const jours = reglages.jours || DELAI_DEFAUT;
  const recharger = useCallback(() => { api.get(`/archive?jours=${jours}`).then(setResume).catch(() => setResume(null)); }, [jours]);
  useEffect(() => { recharger(); }, [recharger]);
  useEffect(() => {
    window.addEventListener('crymios:archive-passage', recharger);
    return () => window.removeEventListener('crymios:archive-passage', recharger);
  }, [recharger]);

  if (!pont()) {
    return (
      <div className="ss-section ss-confidentialite conservation">
        <div className="conservation-tete">
          <div className="conservation-pictogramme"><Icon name="archive" size={19} /></div>
          <div>
            <div className="conservation-titre">{tr("Archive sur clé USB")}</div>
            <div className="conservation-raison">
              {tr("Gardez votre ancien courrier chez vous, sur une clé USB, et retirez-le du serveur. Disponible dans l’application de bureau Crymios : un navigateur ne peut pas écrire seul sur une clé.")}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const cle = cles.find((c) => c.id === reglages.cleId);
  const designee = !!reglages.cleId;

  async function designer() {
    setMsg('');
    try {
      const c = await pont().designer(tr("Archive Crymios"));
      if (!c) return;
      regler({ cleId: c.id });
      sonder();
      setMsg(tr("Clé désignée. Gardez-la en lieu sûr : le courrier archivé n’existe plus que sur elle."));
    } catch (e) { setMsg(tr("Impossible d’utiliser cet emplacement : {v1}", { v1: e.message || e })); }
  }

  async function archiverMaintenant() {
    if (!cle) return;
    if (!window.confirm(tr("Le courrier de plus de {v1} va être copié sur la clé, vérifié, puis retiré du serveur. Il ne sera plus visible sur vos autres appareils (téléphone, navigateur) ; vos correspondants gardent leurs copies. Continuer ?", { v1: LIBELLE_DELAI[jours] || `${jours} jours` }))) return;
    setBusy(true); setMsg(tr("Archivage…"));
    try {
      const b = await lancerPassage({
        racine: cle.racine, email: user.email, publicKey: user.publicKey, privateKey, jours,
        surProgres: (p) => setMsg(tr("{archives} message(s) mis à l’abri…", { archives: p.archives })),
      });
      setMsg(b.erreur || tr("{archives} message(s) archivé(s) sur la clé et retiré(s) du serveur{v2}.", { archives: b.archives, v2: b.enAttente ? ` ; ${b.enAttente} attendent encore une pièce jointe et restent en ligne` : '' }));
      recharger();
    } catch (e) { setMsg(e.message || String(e)); }
    finally { setBusy(false); }
  }

  async function ouvrirArchive() {
    if (!cle) return;
    setBusy(true); setMsg(tr("Lecture de la clé…"));
    try {
      const a = await lireArchive({ racine: cle.racine, email: user.email, privateKey });
      setArchive(a);
      setMsg(a.messages.length ? '' : tr("Aucun courrier archivé sur cette clé pour ce compte."));
    } catch (e) { setMsg(tr("Lecture impossible : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }

  function exporterLisible() {
    if (!archive?.messages.length) return;
    if (!window.confirm(tr("Le fichier .mbox sera EN CLAIR : quiconque y a accès pourra lire ce courrier. Enregistrez-le en lieu sûr. Continuer ?"))) return;
    enregistrer(mbox(archive.messages), `crymios-archive-${new Date().toISOString().slice(0, 10)}.mbox`);
  }

  return (
    <div className="ss-section ss-confidentialite conservation">
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="archive" size={19} /></div>
        <div>
          <div className="conservation-titre">{tr("Archive sur clé USB")}</div>
          <div className="conservation-raison">
            {tr("Votre ancien courrier part sur une clé USB qui reste chez vous, puis le serveur l’oublie. La clé ne contient que du chiffré : sans votre mot de passe, elle ne dit rien, pas même à qui elle appartient.")}
          </div>
        </div>
      </div>

      <div className={`encart-etat ${cle ? 'accent' : 'neutre'}`} role="status">
        <Icon name={cle ? 'check' : 'info'} size={16} />
        <div>
          {!designee && <>{tr("Aucune clé désignée.")}</>}
          {designee && !cle && <>{tr("Clé désignée <1>non branchée</1>. Branchez-la pour archiver ou relire votre courrier.", null, [<b />])}</>}
          {cle && <>{tr("Clé branchée : <1>{racine}</1>", { racine: cle.racine }, [<b />])}{cle.libre != null && <> {tr("— {v1} libres", { v1: octetsLisibles(cle.libre) })}</>}.</>}
          {resume && <><br />{resume.nombre ? <>{tr("<1>{nombre} message(s)</1> de plus de {v2} sur le serveur (≈ {v3}).", { nombre: resume.nombre, v2: LIBELLE_DELAI[jours] || `${jours} jours`, v3: octetsLisibles(resume.octets) }, [<b />])}</> : <>{tr("Rien de plus de {v1} sur le serveur.", { v1: LIBELLE_DELAI[jours] || `${jours} jours` })}</>}</>}
        </div>
      </div>

      <div className="conservation-etiquette" id="archive-delai">{tr("Archiver le courrier de plus de")}</div>
      <div className="segments" role="group" aria-labelledby="archive-delai">
        {DELAIS.map((j) => (
          <button key={j} type="button" className="segment" aria-pressed={jours === j} onClick={() => regler({ jours: j })}>{LIBELLE_DELAI[j]}</button>
        ))}
      </div>

      <label className="setting-row" style={{ gap: 10, padding: '10px 0' }}>
        <input type="checkbox" checked={!!reglages.auto} onChange={(e) => regler({ auto: e.target.checked })} />
        <span>{tr("Archiver automatiquement quand la clé est branchée")}</span>
      </label>

      <div className="conservation-actions">
        <button className="btn ghost" disabled={busy} onClick={designer}><Icon name="download" size={15} /> {designee ? tr("Changer de clé") : tr("Désigner une clé USB")}</button>
        {cle && <button className="btn" disabled={busy || !privateKey || !resume?.nombre} onClick={archiverMaintenant}><Icon name="archive" size={15} /> {tr("Archiver maintenant")}</button>}
        {cle && <button className="btn ghost" disabled={busy || !privateKey} onClick={ouvrirArchive}><Icon name="inbox" size={15} /> {tr("Ouvrir l’archive")}</button>}
      </div>
      {msg && <div className="conservation-message">{msg}</div>}

      {archive && archive.messages.length > 0 && (
        <div className="archive-usb-liste" style={{ marginTop: 10 }}>
          <div className="conservation-etiquette" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1 }}>{tr("{length} message(s) archivé(s){v2}", { length: archive.messages.length, v2: archive.illisibles ? `, ${archive.illisibles} illisible(s)` : '' })}</span>
            <button className="btn ghost" onClick={exporterLisible}><Icon name="download" size={14} /> {tr("Exporter en .mbox lisible")}</button>
          </div>
          <div className="list" style={{ maxHeight: 320, overflow: 'auto' }}>
            {archive.messages.map((m) => (
              <div key={`${m.itemId}-${m.sentAt}`}>
                <button type="button" className="setting-row" style={{ width: '100%', textAlign: 'left', padding: '6px 0', background: 'none', border: 0, cursor: 'pointer', color: 'inherit' }}
                  onClick={() => setOuvert(ouvert === m ? null : m)} aria-expanded={ouvert === m}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <b>{m.subject || tr("(sans objet)")}</b> — {m.from?.displayName || m.from?.email}
                  </span>
                  <span style={{ fontSize: 12, opacity: 0.7 }}>{jour(m.sentAt)}</span>
                </button>
                {ouvert === m && (
                  <div style={{ whiteSpace: 'pre-wrap', fontSize: 13.5, padding: '6px 0 12px', borderBottom: '1px solid var(--border, #8883)' }}>
                    {m.body || '(message vide)'}
                    {!!m.pieces?.length && (
                      <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                        {m.pieces.map((p, i) => (p.donnees
                          ? <button key={i} type="button" className="btn ghost" onClick={() => enregistrerPiece(p)}><Icon name="paperclip" size={13} /> {p.nom}</button>
                          : <span key={i} style={{ opacity: 0.7 }}><Icon name="paperclip" size={13} /> {tr("{nom} (non disponible)", { nom: p.nom })}</span>))}
                      </div>
                    )}
                    {!m.pieces?.length && !!m.attachments?.length && <div style={{ marginTop: 6, opacity: 0.75 }}><Icon name="paperclip" size={13} /> {m.attachments.map((a) => a.filename).filter(Boolean).join(', ')}</div>}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="conservation-note">
        <Icon name="alert" size={13} />
        <div>
          {tr("Le courrier archivé n’existe plus que sur la clé : une clé perdue ou abîmée, c’est ce courrier perdu. Copiez de temps en temps le dossier « Crymios-Archive » sur un autre support (il reste chiffré). Les copies de vos correspondants ne sont pas touchées.")}
        </div>
      </div>
    </div>
  );
}
