import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from '../components/Icon.jsx';
import { tr } from '../i18n.js';

export default function Projects() {
  const [projects, setProjects] = useState([]);
  const [form, setForm] = useState({ name: '', description: '', color: '#4f46e5' });
  const [adding, setAdding] = useState(false);
  const load = () => api.get('/gestion/projects').then((r) => setProjects(r.projects)).catch(() => {});
  useEffect(() => { load(); }, []);

  async function create(e) {
    e.preventDefault();
    if (!form.name.trim()) return;
    await api.post('/gestion/projects', form);
    setForm({ name: '', description: '', color: '#4f46e5' }); setAdding(false); load();
  }
  async function del(p) { if (!window.confirm(tr("Supprimer « {name} » ?", { name: p.name }))) return; await api.del(`/gestion/projects/${p.id}`); load(); }

  return (
    <div className="pane">
      <div className="pane-head"><h2>{tr("Espaces de projet")}</h2><button className="btn" onClick={() => setAdding(true)}><Icon name="plus" size={16} /> {tr("Nouveau projet")}</button></div>
      {projects.length === 0 && <div className="empty" style={{ padding: 40 }}>{tr("Aucun projet. Créez-en un pour fédérer tâches, suivi et avancement.")}</div>}
      <div className="proj-grid">
        {projects.map((p) => {
          const pct = p.tasks ? Math.round((p.done / p.tasks) * 100) : 0;
          return (
            <div key={p.id} className="card proj-card">
              <div className="proj-top"><span className="proj-dot" style={{ background: p.color }} /><b style={{ flex: 1 }}>{p.name}</b><button className="icon-btn" title={tr("Supprimer")} onClick={() => del(p)}><Icon name="trash" size={14} /></button></div>
              {p.description && <div className="setting-desc" style={{ margin: '4px 0 8px' }}>{p.description}</div>}
              <div className="pipe-progress" style={{ maxWidth: 'none', marginTop: 'auto' }}><div className="pipe-progress-bar" style={{ width: pct + '%' }} /></div>
              <div className="setting-desc" style={{ margin: '6px 0 0' }}>{tr("{done}/{tasks} tâche(s) · {pct}%", { done: p.done, tasks: p.tasks, pct })}</div>
            </div>
          );
        })}
      </div>
      {adding && (
        <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) setAdding(false); }}>
          <form className="modal" onSubmit={create}>
            <h3>{tr("Nouveau projet")}</h3>
            <div className="field"><label>{tr("Nom *")}</label><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></div>
            <div className="field"><label>{tr("Description")}</label><textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
            <div className="field"><label>{tr("Couleur")}</label><input type="color" value={form.color} onChange={(e) => setForm({ ...form, color: e.target.value })} style={{ width: 56, height: 34, padding: 2 }} /></div>
            <div className="modal-foot"><button type="button" className="btn ghost" onClick={() => setAdding(false)}>{tr("Annuler")}</button><button className="btn">{tr("Créer")}</button></div>
          </form>
        </div>
      )}
    </div>
  );
}
