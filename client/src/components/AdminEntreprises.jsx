// Administration — demandes de création d'entreprise Crymios (sans Atlas). Accepter fait du
// demandeur le responsable ; refuser lui renvoie la raison.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

const STATUTS = { en_attente: tr("en attente"), active: tr("acceptée"), refusee: tr("refusée"), fermee: tr("fermée") };
const PRESENTATION = 'Les comptes demandent à créer l’entreprise de leur équipe.';

export default function AdminEntreprises() {
  const [demandes, setDemandes] = useState(null);
  const [msg, setMsg] = useState('');
  const charger = () => api.get('/entreprises/admin/demandes').then((r) => setDemandes(r.demandes)).catch(() => setDemandes(null));
  useEffect(() => { charger(); }, []);
  if (!demandes) return null;

  const agir = async (fn) => { setMsg(''); try { await fn(); charger(); } catch (e) { setMsg(e.message); } };
  const accepter = (d) => {
    if (window.confirm(tr("Créer l’entreprise « {nom} » ? {v2}", { nom: d.nom, v2: d.demandeur ? `${d.demandeur.nom || d.demandeur.email} en deviendra le responsable.` : '' }))) {
      agir(() => api.post(`/entreprises/admin/demandes/${d.id}/accepter`, {}));
    }
  };
  const refuser = (d) => {
    const raison = window.prompt(tr("Pourquoi refuser « {nom} » ? Le demandeur recevra cette raison.", { nom: d.nom }));
    if (raison && raison.trim()) agir(() => api.post(`/entreprises/admin/demandes/${d.id}/refuser`, { reponse: raison.trim() }));
  };
  const enAttente = demandes.filter((d) => d.statut === 'en_attente').length;

  return (
    <>
      <div className="setting-title" style={{ marginTop: 24, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 7 }}>
        <Icon name="building" size={16} /> {tr("Entreprises")} {enAttente > 0 && <span className="tag">{tr("{enAttente} en attente", { enAttente })}</span>}
      </div>
      <div className="setting-desc" style={{ marginBottom: 10 }}>
        {tr("{PRESENTATION} Refusez un nom qui imite une marque ou une entreprise existante.", { PRESENTATION })}
      </div>
      {msg && <div className="alert" style={{ marginBottom: 10 }}>{msg}</div>}
      <div className="card">
        {demandes.length === 0 && <div className="empty" style={{ padding: 16 }}>{tr("Aucune demande.")}</div>}
        {demandes.map((d) => (
          <div key={d.id} className="admin-row">
            <div className="ar-info">
              <div className="ar-name">{d.nom} <span className="tag">{STATUTS[d.statut] || d.statut}</span></div>
              <div className="ar-mail">{d.demandeur ? `${d.demandeur.nom || d.demandeur.email} · ` : ''}« {d.motif} »{d.reponse && tr(" · réponse : « {reponse} »", { reponse: d.reponse })}</div>
            </div>
            {d.statut === 'en_attente' && (
              <>
                <button className="icon-btn on" style={{ color: '#16a34a' }} onClick={() => accepter(d)}>{tr("Accepter")}</button>
                <button className="icon-btn" onClick={() => refuser(d)}>{tr("Refuser")}</button>
              </>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
