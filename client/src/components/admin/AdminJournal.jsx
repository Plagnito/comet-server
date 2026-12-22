// Administration → Journal : qui a accordé des droits, supprimé un compte, réglé les disques.
// Le serveur le tient sans qu'on puisse l'effacer par l'API ; aucun contenu n'y figure.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api.js';
import { tr as trd, locale } from '../../i18n.js';

const ACTIONS = {
  'admin:accorder': trd("Droits d’administration accordés"),
  'admin:retirer': trd("Droits d’administration retirés"),
  'pipelines:accorder': trd("Gestion des pipelines accordée"),
  'pipelines:retirer': trd("Gestion des pipelines retirée"),
  'compte:supprimer': trd("Compte supprimé"),
  'volumes:regler': trd("Disques réglés"),
  'volumes:hierarchiser': trd("Déplacement vers les disques lents"),
  'organisation:quota': trd("Plafond d’une organisation réglé"),
};
// Les dates SQLite sont en UTC sans fuseau : le dire au navigateur.
const date = (s) => new Date(`${String(s).replace(' ', 'T')}Z`).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });

export default function AdminJournal() {
  const [entrees, setEntrees] = useState(null);
  const [erreur, setErreur] = useState('');
  const [filtre, setFiltre] = useState('');
  useEffect(() => { api.get('/admin/journal?limite=300').then((r) => setEntrees(r.entrees)).catch((e) => setErreur(e.message)); }, []);

  const affichees = useMemo(() => {
    const f = filtre.trim().toLowerCase();
    if (!entrees) return [];
    if (!f) return entrees;
    return entrees.filter((e) => [e.acteur, e.cible, e.detail, ACTIONS[e.action] || e.action].some((x) => String(x || '').toLowerCase().includes(f)));
  }, [entrees, filtre]);

  if (erreur) return <div className="alert">{erreur}</div>;
  if (!entrees) return <div className="adm-muet">{trd("Chargement…")}</div>;
  return (
    <>
      <div className="adm-filtre">
        <input placeholder={trd("Filtrer par personne, action, compte…")} value={filtre} onChange={(e) => setFiltre(e.target.value)} aria-label={trd("Filtrer le journal")} />
        <span className="adm-muet" style={{ fontSize: 12.5 }}>{trd("{length} entrée(s){v2}", { length: affichees.length, v2: entrees.length >= 300 ? trd(" (les 300 dernières)") : '' })}</span>
      </div>
      <section className="adm-carte">
        {affichees.length === 0 ? <div className="adm-muet adm-vide">{entrees.length ? trd("Aucune entrée ne correspond.") : trd("Aucune action d’administration enregistrée pour l’instant.")}</div> : (
          <table className="adm-tableau">
            <thead><tr><th>{trd("Quand")}</th><th>{trd("Qui")}</th><th>{trd("Action")}</th><th>{trd("Compte visé")}</th><th>{trd("Détail")}</th></tr></thead>
            <tbody>
              {affichees.map((e) => (
                <tr key={e.id}>
                  <td style={{ whiteSpace: 'nowrap' }}>{date(e.quand)}</td>
                  <td>{e.acteur}</td>
                  <td>{ACTIONS[e.action] || e.action}</td>
                  <td>{e.cible || <span className="adm-muet">—</span>}</td>
                  <td>{e.detail || <span className="adm-muet">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
