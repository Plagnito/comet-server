// Conservation du courrier chiffré (docs/confidentialite-persistante.md).
// Chaque compte choisit combien de temps le serveur garde son courrier chiffré. Ce qui
// n'existe plus ne peut plus fuir : un vol d'appareil ou une fuite de la base n'expose
// que la fenêtre choisie. Avant tout effacement, on prévient et on propose d'exporter.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { decryptMessage, verifierContenu } from '../crypto.js';
import { dateDe, mbox } from '../export-mbox.js';
import Icon from './Icon.jsx';

const LIBELLES = { 0: 'Tout conserver', 6: '6 mois', 12: '12 mois', 24: '24 mois' };
const jour = (s) => dateDe(s).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
const PLUS_TARD = 'comet.conservation.plusTard';

/**
 * Déchiffre SUR L'APPAREIL le courrier demandé et le rend en .mbox. Rien de déchiffré ne
 * repart vers le serveur (loi E2EE-COMPUTE) : la route d'export ne fournit que du chiffré.
 */
export async function exporterCourrier({ privateKey, tout = false, jours = 30, surProgres }) {
  const messages = [];
  let illisibles = 0;
  let apres = 0;
  for (;;) {
    const r = await api.get(`/conservation/export?${tout ? 'tout=1' : `jours=${jours}`}&apres=${apres}`);
    for (const it of r.items) {
      try {
        const brut = await decryptMessage(it.ciphertext, it.iv, it.encKey, privateKey);
        const v = await verifierContenu(brut);
        messages.push({ ...it, subject: v.objet.subject, body: v.objet.body, attachments: v.objet.attachments, signature: v.statut === 'valide' ? `ed25519 ${v.cle}` : null });
      } catch { illisibles++; }
    }
    surProgres?.(messages.length + illisibles);
    if (!r.suite) break;
    apres = r.suite;
  }
  return { texte: mbox(messages), nombre: messages.length, illisibles };
}

function enregistrer(texte, nom) {
  const url = URL.createObjectURL(new Blob([texte], { type: 'application/mbox' }));
  const a = document.createElement('a');
  a.href = url; a.download = nom;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function useConservation() {
  const [etat, setEtat] = useState(null);
  const recharger = useCallback(() => api.get('/conservation').then(setEtat).catch(() => setEtat(null)), []);
  useEffect(() => { recharger(); }, [recharger]);
  return [etat, setEtat, recharger];
}

function useExport() {
  const { privateKey } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  async function lancer({ tout }) {
    if (!privateKey) { setMsg('Déverrouillez d’abord votre courrier.'); return; }
    if (!window.confirm('L’archive sera enregistrée EN CLAIR sur cet appareil : quiconque y a accès pourra la lire. Continuer ?')) return;
    setBusy(true); setMsg('Préparation…');
    try {
      const r = await exporterCourrier({ privateKey, tout, surProgres: (n) => setMsg(`${n} message(s) traité(s)…`) });
      if (!r.nombre) { setMsg(r.illisibles ? `${r.illisibles} message(s) illisible(s) sur cet appareil, rien à exporter.` : 'Rien à exporter.'); return; }
      enregistrer(r.texte, `comet-courrier-${new Date().toISOString().slice(0, 10)}.mbox`);
      setMsg(`${r.nombre} message(s) exporté(s)${r.illisibles ? `, ${r.illisibles} illisible(s)` : ''}. Le fichier .mbox s’ouvre dans Thunderbird ou Apple Mail.`);
    } catch (e) {
      setMsg(`Export impossible : ${e.message || e}`);
    } finally { setBusy(false); }
  }
  return { busy, msg, lancer };
}

/** Section des Paramètres → Confidentialité. */
export default function ConservationCourrier() {
  const [etat, setEtat] = useConservation();
  const exp = useExport();
  const [err, setErr] = useState('');
  if (!etat || !etat.applicable) return null;

  async function choisir(mois) {
    if (mois > 0 && (etat.mois === null || etat.mois === 0 || mois < etat.mois)
      && !window.confirm(`Le courrier chiffré de plus de ${LIBELLES[mois]} sera effacé du serveur, pour toutes vos copies (vos correspondants gardent les leurs). L’effacement commence dans ${etat.preavisJours} jours : exportez d’ici là ce que vous voulez garder. Confirmer ?`)) return;
    setErr('');
    try { setEtat(await api.put('/conservation', { mois })); } catch (e) { setErr(e.message || String(e)); }
  }

  // L'encart dit la situation par sa couleur autant que par son texte : neutre tant que
  // rien n'est choisi, ambre quand tout est gardé, accent quand un effacement est prévu.
  const ton = !etat.choisi ? 'neutre' : etat.mois === 0 ? 'alerte' : 'accent';
  const nombre = etat.echeance.nombre;

  return (
    <div className="ss-section ss-confidentialite conservation">
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="clock" size={19} /></div>
        <div>
          <div className="conservation-titre">Conservation du courrier chiffré</div>
          <div className="conservation-raison">
            Le courrier qui n’existe plus ne peut plus fuir. Si votre clé privée est un jour volée, seul le
            courrier encore stocké sur le serveur est exposé.
          </div>
        </div>
      </div>

      <div className="conservation-etiquette" id="conservation-duree">Durée de conservation sur le serveur</div>
      <div className="segments" role="group" aria-labelledby="conservation-duree">
        {etat.choix.map((m) => (
          <button key={m} type="button" className="segment" aria-pressed={etat.mois === m}
            onClick={() => { if (etat.mois !== m) choisir(m); }}>
            {LIBELLES[m] || `${m} mois`}
          </button>
        ))}
      </div>

      <div className={`encart-etat ${ton}`} role="status">
        <Icon name={ton === 'alerte' ? 'alert' : ton === 'neutre' ? 'info' : 'clock'} size={16} />
        <div>
          {ton === 'neutre' && <><b>Pas encore choisi.</b> Rien n’est effacé : tout votre courrier chiffré reste sur le serveur.</>}
          {ton === 'alerte' && <><b>Tout est conservé.</b> Votre ancien courrier reste exposé à une fuite future.</>}
          {ton === 'accent' && (
            <>
              {etat.actifLe && dateDe(etat.actifLe) > new Date()
                ? <>Effacement actif à partir du <b>{jour(etat.actifLe)}</b> (préavis de {etat.preavisJours} jours).</>
                : <>Le courrier chiffré de plus de {LIBELLES[etat.mois]} est effacé automatiquement.</>}
              {nombre > 0 && <><br /><b>{nombre === 1 ? '1 message' : `${nombre} messages`}</b> {nombre === 1 ? 'sera effacé' : 'seront effacés'} à partir du {jour(etat.echeance.premiere)} — exportez ce que vous voulez garder.</>}
            </>
          )}
        </div>
      </div>

      <div className="conservation-actions">
        {nombre > 0 && <button className="btn" disabled={exp.busy} onClick={() => exp.lancer({ tout: false })}><Icon name="download" size={15} /> Exporter ce qui va être effacé</button>}
        <button className="btn ghost" disabled={exp.busy} onClick={() => exp.lancer({ tout: true })}><Icon name="download" size={15} /> Tout exporter (.mbox)</button>
      </div>
      {(exp.msg || err) && <div className="conservation-message" style={err ? { color: 'var(--danger)' } : undefined}>{err || exp.msg}</div>}

      <div className="conservation-note">
        <Icon name="lock" size={13} />
        <div>
          L’effacement repose sur l’honnêteté du serveur : un serveur malveillant pourrait garder des copies. Il
          protège contre le vol de vos clés plus tard, pas contre le serveur lui-même. Le courrier venu de
          l’extérieur en clair n’est pas concerné.
        </div>
      </div>
    </div>
  );
}

/** Bandeau de la boîte de réception : choix à faire, ou effacement imminent. */
export function BandeauConservation({ onReglages }) {
  const [etat] = useConservation();
  const exp = useExport();
  const [cache, setCache] = useState(() => { try { return Number(localStorage.getItem(PLUS_TARD) || 0) > Date.now(); } catch { return false; } });
  if (!etat || !etat.applicable || cache) return null;
  const aChoisir = !etat.choisi;
  const imminent = etat.mois > 0 && etat.echeance.nombre > 0;
  if (!aChoisir && !imminent) return null;
  const plusTard = () => {
    try { localStorage.setItem(PLUS_TARD, String(Date.now() + 7 * 86_400_000)); } catch { /* stockage indisponible */ }
    setCache(true);
  };
  return (
    <div className={`bandeau-conservation ${aChoisir ? 'neutre' : 'accent'}`} role="status">
      <div className="bandeau-pictogramme"><Icon name={aChoisir ? 'info' : 'clock'} size={16} /></div>
      <div className="bandeau-texte">
        {aChoisir ? (
          <><b>Combien de temps garder votre courrier chiffré ?</b><span>Le courrier effacé du serveur ne peut plus fuir.</span></>
        ) : (
          <><b>{etat.echeance.nombre === 1 ? '1 message chiffré' : `${etat.echeance.nombre} messages chiffrés`} bientôt effacé{etat.echeance.nombre === 1 ? '' : 's'}</b>
            <span>À partir du {jour(etat.echeance.premiere)}. Exportez ce que vous voulez garder.</span></>
        )}
        {exp.msg && <span className="bandeau-message">{exp.msg}</span>}
      </div>
      <div className="bandeau-actions">
        {imminent && <button className="btn" disabled={exp.busy} onClick={() => exp.lancer({ tout: false })}><Icon name="download" size={14} /> Exporter</button>}
        <button className="btn ghost" onClick={onReglages}>{aChoisir ? 'Choisir' : 'Réglages'}</button>
        <button className="bandeau-plus-tard" onClick={plusTard}>Plus tard</button>
      </div>
    </div>
  );
}
