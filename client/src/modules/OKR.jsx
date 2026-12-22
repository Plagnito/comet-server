import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from '../components/Icon.jsx';
import { tr } from '../i18n.js';

export default function OKR() {
  const [objs, setObjs] = useState([]);
  const [form, setForm] = useState({ title: '', period: '', krs: '' });
  const load = () => api.get('/gestion/okr').then((r) => setObjs(r.objectives)).catch(() => {});
  useEffect(() => { load(); }, []);

  async function create(e) {
    e.preventDefault();
    if (!form.title.trim()) return;
    await api.post('/gestion/okr', { title: form.title, period: form.period, keyResults: form.krs.split('\n').map((s) => s.trim()).filter(Boolean) });
    setForm({ title: '', period: '', krs: '' }); load();
  }
  async function setKr(kr, progress) { await api.patch(`/gestion/okr/kr/${kr.id}`, { progress }); load(); }
  async function delObj(o) { if (!window.confirm(tr("Supprimer cet objectif ?"))) return; await api.del(`/gestion/okr/${o.id}`); load(); }

  return (
    <div className="pane">
      <div className="pane-head"><h2>{tr("Objectifs (OKR)")}</h2></div>
      <form className="card" style={{ padding: 14, marginBottom: 16 }} onSubmit={create}>
        <div className="row2">
          <div className="field"><label>{tr("Objectif")}</label><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder={tr("Ex. Lancer la v2")} /></div>
          <div className="field"><label>{tr("Période")}</label><input value={form.period} onChange={(e) => setForm({ ...form, period: e.target.value })} placeholder="T3 2026" /></div>
        </div>
        <div className="field" style={{ marginTop: 8 }}><label>{tr("Résultats clés (un par ligne)")}</label><textarea rows={3} value={form.krs} onChange={(e) => setForm({ ...form, krs: e.target.value })} placeholder={tr("Atteindre 1000 utilisateurs\nNPS supérieur à 50")} /></div>
        <button className="btn" style={{ marginTop: 8 }}><Icon name="plus" size={16} /> {tr("Ajouter l'objectif")}</button>
      </form>
      {objs.length === 0 && <div className="empty" style={{ padding: 40 }}>{tr("Aucun objectif défini.")}</div>}
      {objs.map((o) => (
        <div key={o.id} className="card" style={{ padding: 14, marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <b style={{ flex: 1 }}>{o.title}</b>
            {o.period && <span className="pill">{o.period}</span>}
            <span className="okr-pct">{o.progress}%</span>
            <button className="icon-btn" title={tr("Supprimer")} onClick={() => delObj(o)}><Icon name="trash" size={15} /></button>
          </div>
          {o.keyResults.length === 0 && <div className="setting-desc" style={{ marginTop: 6 }}>{tr("Aucun résultat clé.")}</div>}
          {o.keyResults.map((kr) => (
            <div key={kr.id} className="kr-row">
              <span className="kr-title">{kr.title}</span>
              <input type="range" min="0" max="100" value={kr.progress} onChange={(e) => setKr(kr, Number(e.target.value))} />
              <span className="kr-val">{kr.progress}%</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
