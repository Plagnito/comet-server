// Administration — demandes de domaine pro (<nom>.mail) des organisations. Rien n'est activé
// sans décision ici : accepter crée les adresses des membres, refuser renvoie la raison au
// responsable qui a demandé.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from './Icon.jsx';

const STATUTS = { en_attente: 'en attente', acceptee: 'acceptée', refusee: 'refusée' };

export default function AdminDomainesPro() {
  const [demandes, setDemandes] = useState(null);
  const [msg, setMsg] = useState('');

  const charger = () => api.get('/org-mail/admin/demandes').then((r) => setDemandes(r.demandes)).catch(() => setDemandes(null));
  useEffect(() => { charger(); }, []);
  if (!demandes) return null;

  const agir = async (fn) => { setMsg(''); try { await fn(); charger(); } catch (e) { setMsg(e.message); } };
  const accepter = (d) => {
    if (window.confirm(`Accepter le domaine ${d.domain} pour « ${d.orgName || `organisation #${d.orgId}`} » ?\n\nChaque membre recevra une adresse à ce domaine, et il restera attaché à cette organisation.`)) {
      agir(() => api.post(`/org-mail/admin/demandes/${d.id}/accepter`, {}));
    }
  };
  const refuser = (d) => {
    const raison = window.prompt(`Pourquoi refuser ${d.domain} ? Le responsable recevra cette raison.`);
    if (raison && raison.trim()) agir(() => api.post(`/org-mail/admin/demandes/${d.id}/refuser`, { reponse: raison.trim() }));
  };
  const enAttente = demandes.filter((d) => d.statut === 'en_attente').length;

  return (
    <>
      <div className="setting-title" style={{ marginTop: 24, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 7 }}>
        <Icon name="mail" size={16} /> Domaines des organisations {enAttente > 0 && <span className="tag">{enAttente} en attente</span>}
      </div>
      <div className="setting-desc" style={{ marginBottom: 10 }}>
        Les responsables demandent un domaine <b>nom.mail</b> pour les adresses de leur équipe. Refusez un nom qui imite une marque, un service ou une autre organisation. Un domaine accepté ne pourra jamais passer à une autre organisation.
      </div>
      {msg && <div className="alert" style={{ marginBottom: 10 }}>{msg}</div>}
      <div className="card">
        {demandes.length === 0 && <div className="empty" style={{ padding: 16 }}>Aucune demande.</div>}
        {demandes.map((d) => (
          <div key={d.id} className="admin-row">
            <div className="ar-info">
              <div className="ar-name">@{d.domain} <span className="tag">{STATUTS[d.statut] || d.statut}</span></div>
              <div className="ar-mail">
                {d.orgName || `Organisation #${d.orgId}`}{d.demandeur ? ` · ${d.demandeur.nom || d.demandeur.email}` : ''} · « {d.motif} »
                {d.reponse && ` · réponse : « ${d.reponse} »`}
              </div>
            </div>
            {d.statut === 'en_attente' && (
              <>
                <button className="icon-btn on" style={{ color: '#16a34a' }} onClick={() => accepter(d)}>Accepter</button>
                <button className="icon-btn" onClick={() => refuser(d)}>Refuser</button>
              </>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
