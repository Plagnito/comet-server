// Paramètres → Courrier : signature, réponse d'absence, modèles, listes de diffusion, alias.
import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { useAuth } from '../../auth.jsx';
import Icon from '../Icon.jsx';
import { useCopie } from './outils.js';
import { tr } from '../../i18n.js';

export function Signature() {
  const { user, refreshUser } = useAuth();
  const [sig, setSig] = useState(user.signature || '');
  const [sigSaved, setSigSaved] = useState(false);
  async function saveSig() {
    await api.patch('/auth/profile', { signature: sig });
    await refreshUser();
    setSigSaved(true); setTimeout(() => setSigSaved(false), 1500);
  }
  return (
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="pen" size={16} /> {tr("Signature")}</div>
          <div className="setting-desc">{tr("Ajoutée automatiquement au bas de vos nouveaux messages.")}</div>
          <textarea className="input" style={{ resize: 'vertical', minHeight: 72, marginTop: 8 }} value={sig} onChange={(e) => setSig(e.target.value)} placeholder={tr("Nom Prénom\nPoste — Société\n+33 …")} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <button className="btn" onClick={saveSig}>{tr("Enregistrer la signature")}</button>
            {sigSaved && <span className="setting-desc" style={{ margin: 0, color: '#16a34a' }}>{tr("Enregistré ✓")}</span>}
          </div>
        </div>
  );
}

export function ReponseAbsence() {
  const { user, refreshUser } = useAuth();
  const [away, setAway] = useState(user.away || { enabled: false, message: '', until: null });
  async function saveAway() { const r = await api.patch('/auth/profile', { away }); setAway(r.user.away); await refreshUser(); }
  return (
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="clock" size={16} /> {tr("Réponse automatique d'absence")}</div>
          <div className="setting-desc">{tr("Renvoyée automatiquement à quiconque vous écrit pendant votre absence.")}</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={away.enabled} onChange={(e) => setAway({ ...away, enabled: e.target.checked })} /> {tr("Activer la réponse d'absence")}
          </label>
          <textarea className="input" style={{ resize: 'vertical', minHeight: 60 }} value={away.message} onChange={(e) => setAway({ ...away, message: e.target.value })} placeholder={tr("Je suis absent(e) et répondrai à mon retour.")} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
            <label className="setting-desc" style={{ margin: 0 }}>{tr("Jusqu'au")} <input type="date" value={away.until || ''} onChange={(e) => setAway({ ...away, until: e.target.value || null })} style={{ marginLeft: 6 }} /></label>
            <button className="btn" style={{ marginLeft: 'auto' }} onClick={saveAway}>{tr("Enregistrer")}</button>
          </div>
        </div>
  );
}

export function Modeles() {
  const [tpls, setTpls] = useState([]);
  const [tplForm, setTplForm] = useState({ name: '', subject: '', body: '' });
  useEffect(() => { api.get('/templates').then((r) => setTpls(r.templates)).catch(() => {}); }, []);
  async function addTpl() {
    if (!tplForm.name.trim()) return;
    const r = await api.post('/templates', tplForm);
    setTpls((t) => [...t, r.template]); setTplForm({ name: '', subject: '', body: '' });
  }
  async function delTpl(t) { await api.del(`/templates/${t.id}`); setTpls((l) => l.filter((x) => x.id !== t.id)); }
  return (
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="draft" size={16} /> {tr("Modèles d'e-mails")}</div>
          <div className="setting-desc">{tr("Textes réutilisables, insérables en un clic à la composition.")}</div>
          <div className="card" style={{ marginTop: 10 }}>
            {tpls.length === 0 && <div className="empty" style={{ padding: 18 }}>{tr("Aucun modèle.")}</div>}
            {tpls.map((t) => (
              <div key={t.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{t.name}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{t.subject || tr("(sans objet)")}</div>
                </div>
                <button className="icon-btn" title={tr("Supprimer")} onClick={() => delTpl(t)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <input className="input" style={{ marginTop: 8 }} placeholder={tr("Nom du modèle")} value={tplForm.name} onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })} />
          <input className="input" style={{ marginTop: 6 }} placeholder={tr("Objet")} value={tplForm.subject} onChange={(e) => setTplForm({ ...tplForm, subject: e.target.value })} />
          <textarea className="input" style={{ marginTop: 6, resize: 'vertical', minHeight: 56 }} placeholder={tr("Corps du message")} value={tplForm.body} onChange={(e) => setTplForm({ ...tplForm, body: e.target.value })} />
          <button className="btn" style={{ marginTop: 8 }} onClick={addTpl}><Icon name="plus" size={16} /> {tr("Ajouter le modèle")}</button>
        </div>
  );
}

export function ListesDiffusion() {
  const [groups, setGroups] = useState([]);
  const [grpForm, setGrpForm] = useState({ name: '', members: '' });
  const [copied, copy] = useCopie();
  useEffect(() => { api.get('/groups').then((r) => setGroups(r.groups)).catch(() => {}); }, []);
  async function addGroup() {
    if (!grpForm.name.trim()) return;
    const members = grpForm.members.split(/[,;\s]+/).filter(Boolean);
    const r = await api.post('/groups', { name: grpForm.name, members });
    setGroups((g) => [r.group, ...g]); setGrpForm({ name: '', members: '' });
  }
  async function delGroup(g) { await api.del(`/groups/${g.id}`); setGroups((l) => l.filter((x) => x.id !== g.id)); }
  return (
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="users" size={16} /> {tr("Listes de diffusion")}</div>
          <div className="setting-desc">{tr("Une adresse de groupe qui distribue (chiffré) à tous ses membres.")}</div>
          <div className="card" style={{ marginTop: 10 }}>
            {groups.length === 0 && <div className="empty" style={{ padding: 18 }}>{tr("Aucune liste.")}</div>}
            {groups.map((g) => (
              <div key={g.id} className="alias-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{g.name}</div>
                  <div className="alias-email">{g.email}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{g.members.map((m) => m.displayName).join(', ') || tr("Aucun membre")}</div>
                </div>
                <button className="icon-btn" title={tr("Copier l'adresse")} onClick={() => copy(g.email)}>{copied === g.email ? <Icon name="check" size={15} /> : <Icon name="draft" size={15} />}</button>
                <button className="icon-btn" title={tr("Supprimer")} onClick={() => delGroup(g)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <input className="input" style={{ marginTop: 8 }} placeholder={tr("Nom de la liste (ex. Équipe Marketing)")} value={grpForm.name} onChange={(e) => setGrpForm({ ...grpForm, name: e.target.value })} />
          <input className="input" style={{ marginTop: 6 }} placeholder={tr("Membres : lea@crymios.mail, marc@crymios.mail…")} value={grpForm.members} onChange={(e) => setGrpForm({ ...grpForm, members: e.target.value })} />
          <button className="btn" style={{ marginTop: 8 }} onClick={addGroup}><Icon name="plus" size={16} /> {tr("Créer la liste")}</button>
        </div>
  );
}

export function AliasJetables() {
  const [aliases, setAliases] = useState([]);
  const [aliasLabel, setAliasLabel] = useState('');
  const [copied, copy] = useCopie();
  useEffect(() => { api.get('/aliases').then((r) => setAliases(r.aliases)).catch(() => {}); }, []);
  async function genAlias() {
    const r = await api.post('/aliases', { label: aliasLabel });
    setAliases((a) => [r.alias, ...a]); setAliasLabel('');
  }
  async function toggleAlias(a) {
    const r = await api.patch(`/aliases/${a.id}`, { active: !a.active });
    setAliases((list) => list.map((x) => (x.id === a.id ? r.alias : x)));
  }
  async function delAlias(a) {
    await api.del(`/aliases/${a.id}`);
    setAliases((list) => list.filter((x) => x.id !== a.id));
  }
  return (
        <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> {tr("Alias jetables")}</div>
          <div className="setting-desc">{tr("Adresses générées qui pointent vers votre boîte. Donnez-les à la place de votre vraie adresse : désactivez-les pour couper le spam.")}</div>
          <div className="add-row" style={{ margin: '10px 0' }}>
            <input placeholder={tr("Étiquette (ex. Newsletter, Boutique…)")} value={aliasLabel} onChange={(e) => setAliasLabel(e.target.value)} />
            <button className="btn" onClick={genAlias}><Icon name="plus" size={16} /> {tr("Générer")}</button>
          </div>
          <div className="card">
            {aliases.length === 0 && <div className="empty" style={{ padding: 22 }}>{tr("Aucun alias pour l'instant.")}</div>}
            {aliases.map((a) => (
              <div key={a.id} className="alias-row" style={{ opacity: a.active ? 1 : 0.5 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="alias-email">{a.email}</div>
                  {a.label && <div className="setting-desc" style={{ margin: 0 }}>{a.label}</div>}
                </div>
                <button className="icon-btn" title={tr("Copier")} onClick={() => copy(a.email)}>{copied === a.email ? <Icon name="check" size={15} /> : <Icon name="draft" size={15} />}</button>
                <button className="icon-btn" title={a.active ? tr("Désactiver") : tr("Réactiver")} onClick={() => toggleAlias(a)}>{a.active ? tr("Actif") : tr("Inactif")}</button>
                <button className="icon-btn" title={tr("Supprimer")} onClick={() => delAlias(a)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
        </div>
  );
}
