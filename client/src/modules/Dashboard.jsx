import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { dechiffrerTout, CHAMPS_EVENEMENT, CHAMPS_TACHE } from '../agenda-chiffre.js';
import Icon from '../components/Icon.jsx';
import { tr, locale } from '../i18n.js';

const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}`.trim() : `${m} min`);

export default function Dashboard() {
  const [d, setD] = useState(null);
  const { privateKey } = useAuth();
  // Titres d'agenda et de tâches chiffrés : ouverts ici, sur l'appareil.
  useEffect(() => {
    api.get('/gestion/dashboard').then(async (r) => setD({
      ...r,
      upcoming: await dechiffrerTout(r.upcoming, privateKey, CHAMPS_EVENEMENT),
      tasks: await dechiffrerTout(r.tasks, privateKey, CHAMPS_TACHE),
    })).catch(() => {});
  }, [privateKey]);
  if (!d) return <div className="pane"><div className="empty" style={{ padding: 48 }}>{tr("Chargement…")}</div></div>;
  const s = d.stats;
  const cards = [
    { label: tr("Tâches à échéance"), icon: 'tasks', v: s.dueTasks },
    { label: tr("Tâches ouvertes"), icon: 'check', v: s.openTasks },
    { label: tr("Événements aujourd'hui"), icon: 'calendar', v: s.eventsToday },
    { label: tr("Courriers non lus"), icon: 'mail', v: s.unread },
    { label: tr("Temps aujourd'hui"), icon: 'clock', v: fmtMin(s.timeToday) },
    { label: tr("Projets actifs"), icon: 'building', v: s.projects },
    { label: tr("Avancement OKR"), icon: 'badge', v: s.okrProgress + '%' },
  ];
  return (
    <div className="pane">
      <div className="pane-head"><h2>{tr("Tableau de bord")}</h2></div>
      <div className="stat-grid">
        {cards.map((c, i) => (
          <div key={i} className="stat-card"><Icon name={c.icon} size={18} style={{ color: 'var(--accent)' }} /><div className="stat-n">{c.v}</div><div className="stat-l">{c.label}</div></div>
        ))}
      </div>
      <div className="dash-cols">
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>{tr("À faire")}</div>
          <div className="card">
            {d.tasks.length === 0 && <div className="empty" style={{ padding: 18 }}>{tr("Rien en attente.")}</div>}
            {d.tasks.map((t) => <div key={t.id} className="admin-row"><Icon name="check" size={15} /><div className="ar-info"><div className="ar-name">{t.title}</div><div className="ar-mail">{t.dueAt ? tr("Échéance : ") + new Date(t.dueAt).toLocaleDateString(locale()) : tr("Sans échéance")}</div></div></div>)}
          </div>
        </div>
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>{tr("Prochains événements")}</div>
          <div className="card">
            {d.upcoming.length === 0 && <div className="empty" style={{ padding: 18 }}>{tr("Aucun événement à venir.")}</div>}
            {d.upcoming.map((e) => <div key={e.id} className="admin-row"><Icon name="calendar" size={15} /><div className="ar-info"><div className="ar-name">{e.title}</div><div className="ar-mail">{new Date(e.startsAt).toLocaleString(locale())}</div></div></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}
