import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from '../components/Icon.jsx';

const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}`.trim() : `${m} min`);

export default function TimeTracking() {
  const [data, setData] = useState({ entries: [], byProject: [], todayMin: 0 });
  const [projects, setProjects] = useState([]);
  const [form, setForm] = useState({ minutes: '', label: '', projectId: '' });
  const load = () => { api.get('/gestion/time').then(setData).catch(() => {}); api.get('/gestion/projects').then((r) => setProjects(r.projects)).catch(() => {}); };
  useEffect(() => { load(); }, []);

  async function add(e) {
    e.preventDefault();
    const m = Number(form.minutes); if (!m) return;
    await api.post('/gestion/time', { minutes: m, label: form.label, projectId: form.projectId || null });
    setForm({ minutes: '', label: '', projectId: '' }); load();
  }
  async function del(id) { await api.del(`/gestion/time/${id}`); load(); }

  return (
    <div className="pane">
      <div className="pane-head"><h2>Suivi du temps</h2><span className="meta">Aujourd'hui : {fmtMin(data.todayMin)}</span></div>
      <form className="card" style={{ padding: 14, marginBottom: 16, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={add}>
        <div className="field" style={{ flex: 1, minWidth: 160 }}><label>Activité</label><input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="Ex. Réunion produit" /></div>
        <div className="field" style={{ width: 130 }}><label>Projet</label><select value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}><option value="">—</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
        <div className="field" style={{ width: 110 }}><label>Minutes</label><input type="number" min="1" value={form.minutes} onChange={(e) => setForm({ ...form, minutes: e.target.value })} /></div>
        <button className="btn"><Icon name="plus" size={16} /> Ajouter</button>
      </form>
      <div className="dash-cols">
        <div>
          <div className="setting-title" style={{ margin: '4px 0 8px' }}>Entrées récentes</div>
          <div className="card">
            {data.entries.length === 0 && <div className="empty" style={{ padding: 18 }}>Aucune entrée.</div>}
            {data.entries.map((e) => <div key={e.id} className="admin-row"><Icon name="clock" size={15} /><div className="ar-info"><div className="ar-name">{e.label || '(sans libellé)'}</div><div className="ar-mail">{e.day} · {fmtMin(e.minutes)}</div></div><button className="icon-btn" title="Supprimer" onClick={() => del(e.id)}><Icon name="trash" size={14} /></button></div>)}
          </div>
        </div>
        <div>
          <div className="setting-title" style={{ margin: '4px 0 8px' }}>Par projet</div>
          <div className="card" style={{ padding: 14 }}>
            {data.byProject.length === 0 && <div className="empty" style={{ padding: 8 }}>Aucune donnée.</div>}
            {data.byProject.map((x, i) => <div key={i} className="bar-row"><span className="bar-lbl">{x.name || '(sans projet)'}</span><span className="bar-val">{fmtMin(x.minutes || 0)}</span></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}
