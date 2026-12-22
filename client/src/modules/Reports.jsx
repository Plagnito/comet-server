import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from '../components/Icon.jsx';
import { tr } from '../i18n.js';

const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}`.trim() : `${m} min`);

export default function Reports() {
  const [r, setR] = useState(null);
  useEffect(() => { api.get('/gestion/reports').then(setR).catch(() => {}); }, []);
  if (!r) return <div className="pane"><div className="empty" style={{ padding: 48 }}>{tr("Chargement…")}</div></div>;
  const maxT = Math.max(1, ...r.timeByProject.map((x) => x.minutes || 0));
  const maxM = Math.max(1, ...r.tasksByMember.map((x) => x.open || 0));
  const cards = [
    { label: tr("Tâches terminées"), v: r.tasksDone, icon: 'check' },
    { label: tr("Tâches ouvertes"), v: r.tasksOpen, icon: 'tasks' },
    { label: tr("Projets actifs"), v: r.activeProjects, icon: 'building' },
    { label: tr("Temps total"), v: fmtMin(r.totalTime), icon: 'clock' },
  ];
  return (
    <div className="pane">
      <div className="pane-head"><h2>{tr("Rapports")}</h2></div>
      <div className="stat-grid">{cards.map((c, i) => <div key={i} className="stat-card"><Icon name={c.icon} size={18} style={{ color: 'var(--accent)' }} /><div className="stat-n">{c.v}</div><div className="stat-l">{c.label}</div></div>)}</div>
      <div className="dash-cols">
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>{tr("Temps par projet")}</div>
          <div className="card" style={{ padding: 14 }}>
            {r.timeByProject.length === 0 && <div className="empty" style={{ padding: 8 }}>{tr("Aucune donnée.")}</div>}
            {r.timeByProject.map((x, i) => <div key={i} className="bar-row"><span className="bar-lbl">{x.name}</span><span className="bar-track"><span className="bar-fill" style={{ width: (x.minutes / maxT * 100) + '%' }} /></span><span className="bar-val">{fmtMin(x.minutes || 0)}</span></div>)}
          </div>
        </div>
        <div>
          <div className="setting-title" style={{ margin: '20px 0 8px' }}>{tr("Tâches ouvertes par membre")}</div>
          <div className="card" style={{ padding: 14 }}>
            {r.tasksByMember.length === 0 && <div className="empty" style={{ padding: 8 }}>{tr("Aucune donnée.")}</div>}
            {r.tasksByMember.map((x, i) => <div key={i} className="bar-row"><span className="bar-lbl">{x.name}</span><span className="bar-track"><span className="bar-fill" style={{ width: (x.open / maxM * 100) + '%' }} /></span><span className="bar-val">{x.open}</span></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}
