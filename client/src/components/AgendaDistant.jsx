// Agenda entre serveurs (docs/agenda-entre-serveurs.md) : l'invitation reçue d'un autre serveur, et,
// chez l'organisateur, où en est chaque personne invitée ailleurs.
import { useState } from 'react';
import { api } from '../api.js';
import { villeDuFuseau, fuseauConnu } from '../agenda-distant.js';
import { quand, heures, jourLisible } from '../agenda-jours.js';
import Icon from './Icon.jsx';
import { tr, trServeur } from '../i18n.js';

function chezOrganisateur({ chezOrganisateur: o, startsAt }) {
  const autreJour = o.startsAt.slice(0, 10) !== startsAt.slice(0, 10);
  return tr("Pour l’organisateur ({ville}) : {horaire}", { ville: villeDuFuseau(o.fuseau), horaire: `${autreJour ? `${jourLisible(o.startsAt, true)}, ` : ''}${heures(o.startsAt, o.endsAt)}` });
}

/** Le lieu et la description d'un événement où l'on est invité, d'ici ou d'ailleurs. */
export const LieuEtDescription = ({ ev }) => (
  <>
    {ev.location && <div className="setting-desc" style={{ overflowWrap: 'anywhere' }}>{tr("Lieu : {lieu}", { lieu: ev.location })}</div>}
    {ev.description && <div className="setting-desc" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{ev.description}</div>}
  </>
);

/** Une invitation venue d'un autre serveur : la lire, répondre, choisir son rappel, la retirer. */
export function InvitationDistante({ ev, repetition, rappels, etat, couleur, change, retiree }) {
  const [reponse, setReponse] = useState({ myStatus: ev.myStatus, reminderMinutes: ev.reminderMinutes || 0 });
  const [erreur, setErreur] = useState('');
  const [occupe, setOccupe] = useState(false);
  const chemin = `/calendar/distants/${encodeURIComponent(ev.distant.domaine)}/${encodeURIComponent(ev.uid)}`;
  async function agir(action) {
    setErreur(''); setOccupe(true);
    try { await action(); } catch (e) { setErreur(e.message); if (e.data?.code === 'horaire_change') change(); }
    setOccupe(false);
  }
  const modifier = (corps) => agir(async () => {
    // L'horaire affiché part avec la réponse : s'il a changé entre-temps, elle ne vaut pas pour le nouveau.
    const vu = { startsAt: ev.seriesStartsAt, endsAt: ev.seriesEndsAt, recurrence: ev.recurrence, recurrenceUntil: ev.recurrenceUntil };
    const { event } = await api.patch(chemin, corps.status ? { ...corps, vu } : corps);
    setReponse({ myStatus: event?.myStatus ?? corps.status ?? reponse.myStatus, reminderMinutes: event?.reminderMinutes ?? corps.reminderMinutes ?? reponse.reminderMinutes });
    change();
  });
  const retirer = () => {
    if (!ev.annule && !window.confirm(tr("Retirer cet événement de votre agenda ? L’organisateur verra que vous n’y participez pas, et vous ne recevrez plus ses changements."))) return;
    agir(async () => { await api.del(chemin); retiree(); });
  };
  const nom = ev.organisateur?.nom; const adresse = ev.organisateur?.email || '';
  const minutes = reponse.reminderMinutes;
  const choix = rappels.some(([v]) => v === minutes) ? rappels : [...rappels, [minutes, tr("{n} min avant", { n: minutes })]];
  return (
    <>
      {ev.annule && <div className="alert" role="status">{tr("Annoncé comme annulé par le serveur de l’organisateur. Dans le doute, demandez-lui.")}</div>}
      {ev.bloque && <div className="alert" role="alert">{ev.bloque}</div>}
      <div className="setting-desc" style={{ fontSize: 13.5, textDecoration: ev.annule ? 'line-through' : 'none' }}>{quand(ev)}</div>
      {ev.chezOrganisateur && <div className="setting-desc">{chezOrganisateur(ev)}</div>}
      {!ev.allDay && ev.fuseau && !fuseauConnu(ev.fuseau) && <div className="setting-desc">{tr("Fuseau inconnu de cet appareil ({fuseau}) : heures de l’organisateur.", { fuseau: ev.fuseau })}</div>}
      {repetition && <div className="setting-desc">{repetition}</div>}
      <div className="setting-desc" style={{ overflowWrap: 'anywhere' }}>
        {nom && nom !== adresse ? tr("Organisé par {nom} ({adresse}), membre du serveur {domaine}.", { nom, adresse, domaine: ev.distant.domaine }) : tr("Organisé par {adresse}, membre du serveur {domaine}.", { adresse, domaine: ev.distant.domaine })}
        {ev.nonSigne && <span className="chip" style={{ marginLeft: 6, paddingLeft: 11 }} title={tr("Rien ne prouve que cette invitation vient de cette personne : son serveur ne répond pas, ou n’est pas à jour.")}>{tr("non signé")}</span>}
      </div>
      <LieuEtDescription ev={ev} />
      {!ev.annule && (
        <>
          <div className="setting-desc">{tr("Vous êtes invité(e). Votre réponse : <1>{v1}</1>", { v1: etat[reponse.myStatus] || '—' }, [<b style={{ color: couleur[reponse.myStatus] }} />])}</div>
          {ev.recurrence && <div className="setting-desc">{tr("Votre réponse vaut pour toute la série.")}</div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '12px 0' }}>
            {!ev.bloque && <button type="button" className="btn" style={{ background: '#16a34a' }} disabled={occupe} onClick={() => modifier({ status: 'accepted' })}>{tr("Accepter")}</button>}
            <button type="button" className="btn" style={{ background: 'var(--danger)' }} disabled={occupe} onClick={() => modifier({ status: 'declined' })}>{tr("Refuser")}</button>
          </div>
          {reponse.myStatus === 'accepted' && !ev.bloque && (
            <div className="field">
              <label><Icon name="bell" size={13} /> {tr("Mon rappel")}</label>
              <select value={minutes} disabled={occupe} onChange={(e) => modifier({ reminderMinutes: Number(e.target.value) })}>
                {choix.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
          )}
        </>
      )}
      <button type="button" className="icon-btn" style={{ marginTop: 10, color: 'var(--danger)' }} disabled={occupe} onClick={retirer}><Icon name="trash" size={16} /> {tr("Retirer de mon agenda")}</button>
      {erreur && <div className="alert" style={{ marginTop: 12 }}>{erreur}</div>}
    </>
  );
}

const ENVOI = { attente: tr("envoi en attente"), remis: tr("invitation remise"), echec: tr("envoi en échec") };

/** Côté organisateur : la réponse de chaque personne d'un autre serveur, et l'état de l'envoi. */
export function InvitesDistants({ liste, etat, couleur }) {
  return (
    <div style={{ marginTop: 12 }}>
      <label className="setting-desc" style={{ fontWeight: 600 }}>{tr("Invités d’autres serveurs")}</label>
      <div className="card" style={{ marginTop: 6, padding: '4px 0' }}>
        {liste.map((d) => (
          <div key={d.email} className="alias-row" style={{ padding: '7px 12px', flexWrap: 'wrap' }}>
            <span style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere', fontSize: 13 }}>
              {d.nom && d.nom !== d.email ? `${d.nom} · ${d.email}` : d.email}
              <span className="setting-desc" style={{ display: 'block', margin: 0, color: d.envoi === 'echec' ? 'var(--danger)' : undefined }}>
                {d.envoi === 'echec' && d.raison ? tr("envoi en échec : {raison}", { raison: trServeur(d.raison) }) : ENVOI[d.envoi] || ''}
              </span>
            </span>
            <span style={{ fontSize: 12, fontWeight: 600, color: couleur[d.status] }}>{etat[d.status] || '—'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
