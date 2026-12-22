// Annuaire — l'entreprise Crymios du compte (créée sans Atlas) : la demander, suivre la
// demande, et, une fois membre, la quitter ; le responsable gère les membres.
// Rien ne s'affiche pour un membre d'une organisation Atlas : elle se gère dans Atlas.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

export default function MonEntreprise({ onChange }) {
  const [etat, setEtat] = useState(null);
  const [nom, setNom] = useState('');
  const [motif, setMotif] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const charger = () => api.get('/entreprises').then(setEtat).catch(() => setEtat(null));
  useEffect(() => { charger(); }, []);
  if (!etat || (etat.organisation && !etat.entreprise)) return null;

  const agir = async (fn, apres) => {
    setBusy(true); setMsg('');
    try { await fn(); if (apres) setMsg(apres); await charger(); onChange?.(); }
    catch (e) { setMsg(e.message); }
    setBusy(false);
  };
  const demander = (e) => {
    e.preventDefault();
    agir(() => api.post('/entreprises/demande', { nom: nom.trim(), motif: motif.trim() }), tr("Demande envoyée. Vous recevrez la réponse par message."))
      .then(() => { setNom(''); setMotif(''); });
  };
  const quitter = () => {
    const seul = etat.entreprise.membres && etat.entreprise.membres.length <= 1;
    if (window.confirm(seul
      ? tr("Quitter « {nom} » ? Vous êtes seul : l’entreprise sera fermée, et votre adresse d’équipe suspendue.", { nom: etat.entreprise.nom })
      : tr("Quitter « {nom} » ? Votre adresse d’équipe sera suspendue.", { nom: etat.entreprise.nom }))) agir(() => api.post('/entreprises/quitter'));
  };
  const retirer = (m) => {
    if (window.confirm(tr("Retirer {v1} de l’entreprise ? Son adresse d’équipe sera suspendue ; son compte et son courrier restent les siens.", { v1: m.nom || m.email }))) {
      agir(() => api.post(`/entreprises/membres/${m.id}/retirer`));
    }
  };
  const nommer = (m) => {
    if (window.confirm(tr("Confier aussi la responsabilité de l’entreprise à {v1} ? Il pourra inviter, retirer et demander un domaine.", { v1: m.nom || m.email }))) {
      agir(() => api.post(`/entreprises/membres/${m.id}/responsable`));
    }
  };

  const titre = <h3 style={{ margin: '0 0 4px', fontSize: 14, display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="building" size={16} /> {tr("Entreprise")}</h3>;
  const ent = etat.entreprise;

  if (ent) {
    return (
      <div className="card" style={{ padding: 14, marginBottom: 14 }}>
        {titre}
        <div style={{ fontSize: 13, marginBottom: 8 }}><b>{ent.nom}</b> · {ent.role === 'manager' ? tr("vous en êtes responsable") : tr("vous en êtes membre")}</div>
        {(ent.membres || []).map((m) => (
          <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '4px 0' }}>
            <span style={{ flex: 1 }}>{m.nom || m.email} <span style={{ color: 'var(--muted)' }}>· {m.email}{m.role === 'manager' ? ' · responsable' : ''}</span></span>
            {m.role !== 'manager' && <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} disabled={busy} onClick={() => nommer(m)}>{tr("Nommer responsable")}</button>}
            {m.role !== 'manager' && <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} disabled={busy} onClick={() => retirer(m)}>{tr("Retirer")}</button>}
          </div>
        ))}
        <button className="btn subtle" style={{ marginTop: 8, padding: '4px 10px', fontSize: 12 }} disabled={busy} onClick={quitter}>{tr("Quitter l’entreprise")}</button>
        {msg && <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>{msg}</div>}
      </div>
    );
  }

  const d = etat.demande;
  return (
    <div className="card" style={{ padding: 14, marginBottom: 14 }}>
      {titre}
      {d?.statut === 'en_attente' ? (
        <div style={{ fontSize: 13 }}>
          {tr("Demande de création de <1>{nom}</1> en attente d’un administrateur.", { nom: d.nom }, [<b />])}
          <button className="btn subtle" style={{ marginLeft: 8, padding: '4px 10px', fontSize: 12 }} disabled={busy} onClick={() => agir(() => api.del('/entreprises/demande'))}>{tr("Annuler la demande")}</button>
        </div>
      ) : (
        <form onSubmit={demander} style={{ display: 'grid', gap: 8 }}>
          <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            {tr("Créez l’entreprise de votre équipe : un annuaire commun, des invitations, puis, si vous le demandez, des adresses à votre nom (prenom@nom.mail). Un administrateur du serveur valide chaque entreprise.")}
          </div>
          {d?.statut === 'refusee' && <div style={{ fontSize: 12.5, color: 'var(--danger)' }}>{tr("Demande de « {nom} » refusée{v2}", { nom: d.nom, v2: d.reponse ? tr(" : « {reponse} »", { reponse: d.reponse }) : '.' })}</div>}
          <input value={nom} onChange={(e) => setNom(e.target.value.slice(0, 60))} placeholder={tr("Nom de l’entreprise")} />
          <input value={motif} onChange={(e) => setMotif(e.target.value.slice(0, 500))} placeholder={tr("Présentez-la en une phrase (activité, qui en fait partie…)")} />
          <div><button className="btn" disabled={busy || nom.trim().length < 2 || motif.trim().length < 10}>{tr("Demander la création")}</button></div>
        </form>
      )}
      {msg && <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>{msg}</div>}
    </div>
  );
}
