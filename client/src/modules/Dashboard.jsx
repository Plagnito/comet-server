import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from '../components/Icon.jsx';

const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}`.trim() : `${m} min`);

export default function Dashboard() {
  const [d, setD] = useState(null);
  useEffect(() => { api.get('/gestion/dashboard').then(setD).catch(() => {}); }, []);
  if (!d) return <div className="pane"><div className="empty" style={{ padding: 48 }}>Chargement…</div></div>;
  const s = d.stats;
  const cards = [
    { label: 'Tâches à échéance', icon: 'tasks', v: s.dueTasks },
    { label: 'Tâches ouvertes', icon: 'check', v: s.openTasks },
    { label: "Événements aujourd'hui", icon: 'calendar', v: s.eventsToday },
    { label: 'Courriers non lus', icon: 'mail', v: s.unread },
    { label: "Temps aujourd'hui", icon: 'clock', v: fmtMin(s.timeToday) },
    { label: 'Projets actifs', icon: 'building', v: s.projects },
    { label: 'Avancement OKR', icon: 'badge', v: s.okrProgress + '%' },
  ];
  return (
    <div className="pane">
      <div className="pane-head"><h2>Tableau de bord</h2></div>
      <div className="stat-grid">
        {cards.map((c, i) => (
          <div key={i} className="stat-card"><Icon name={c.icon} size={18} style={{ color: 'var(--accent)' }} /><div className="stat-n">{c.v}</div><div className="stat-l">{c.label}</div></div>
        ))}
      </div>
      <div className="dash-cols">
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>À faire</div>
          <div className="card">
            {d.tasks.length === 0 && <div className="empty" style={{ padding: 18 }}>Rien en attente.</div>}
            {d.tasks.map((t) => <div key={t.id} className="admin-row"><Icon name="check" size={15} /><div className="ar-info"><div className="ar-name">{t.title}</div><div className="ar-mail">{t.dueAt ? 'Échéance : ' + new Date(t.dueAt).toLocaleDateString('fr-FR') : 'Sans échéance'}</div></div></div>)}
          </div>
        </div>
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>Prochains événements</div>
          <div className="card">
            {d.upcoming.length === 0 && <div className="empty" style={{ padding: 18 }}>Aucun événement à venir.</div>}
            {d.upcoming.map((e) => <div key={e.id} className="admin-row"><Icon name="calendar" size={15} /><div className="ar-info"><div className="ar-name">{e.title}</div><div className="ar-mail">{new Date(e.startsAt).toLocaleString('fr-FR')}</div></div></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}
