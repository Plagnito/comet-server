// Paramètres → Tri et catégories : catégories (dossiers personnels + conservation) et règles.
import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { retentionText } from '../../categories.js';
import Icon from '../Icon.jsx';
import { tr } from '../../i18n.js';

// Champs d'une catégorie (création et modification) : nom, couleur, conservation.
function CatFields({ f, set, cats, selfFolder = null, colors }) {
  const targets = cats.filter((c) => c.folder !== selfFolder);
  const sansDuree = f.retentionDays === '';
  return (
    <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder={tr("Nom : Newsletters, Factures, Réseaux sociaux…")} maxLength={40} value={f.name} onChange={(e) => set({ ...f, name: e.target.value })} />
        <div className="cat-colors" role="radiogroup" aria-label={tr("Couleur")}>
          {colors.map((col) => (
            <button key={col} type="button" role="radio" aria-checked={f.color === col} aria-label={col} className={`cat-swatch ${f.color === col ? 'on' : ''}`} style={{ background: col }} onClick={() => set({ ...f, color: col })} />
          ))}
        </div>
      </div>
      <div className="setting-desc" style={{ margin: '8px 0 0', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{tr("Après{el1}jours", { el1: <input className="input" type="number" min="1" max="3650" placeholder="—" style={{ width: 72, padding: '5px 8px' }} value={f.retentionDays} onChange={(e) => set({ ...f, retentionDays: e.target.value.replace(/[^0-9]/g, '') })} /> })}
        </label>
        <select value={f.retentionAction} disabled={sansDuree} onChange={(e) => set({ ...f, retentionAction: e.target.value })}>
          <option value="trash">{tr("supprimer (corbeille)")}</option>
          <option value="move">{tr("déplacer vers…")}</option>
        </select>
        {f.retentionAction === 'move' && (
          <select value={f.retentionTarget} disabled={sansDuree} onChange={(e) => set({ ...f, retentionTarget: e.target.value })}>
            <option value="archive">{tr("Archives")}</option>
            <option value="inbox">{tr("Boîte de réception")}</option>
            {targets.length > 0 && <optgroup label={tr("Catégories")}>{targets.map((c) => <option key={c.id} value={c.folder}>{c.name}</option>)}</optgroup>}
          </select>
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={f.keepStarred} onChange={(e) => set({ ...f, keepStarred: e.target.checked })} /> {tr("Garder les messages étoilés")}</label>
      </div>
      {sansDuree && <div className="setting-desc" style={{ margin: '4px 0 0' }}>{tr("Sans durée, les messages sont conservés indéfiniment.")}</div>}
    </>
  );
}

export default function Tri({ onAccountsChanged }) {
  const CAT_COLORS = ['#5b6cff', '#16a34a', '#d97706', '#dc2626', '#0891b2', '#9333ea', '#64748b'];
  const emptyCat = { name: '', color: CAT_COLORS[0], retentionDays: '', retentionAction: 'trash', retentionTarget: 'archive', keepStarred: true };
  const [cats, setCats] = useState([]);
  const [catForm, setCatForm] = useState(emptyCat);
  const [catEdit, setCatEdit] = useState(null); // { id, ...formulaire } de la catégorie en cours d'édition
  const [catErr, setCatErr] = useState('');
  const loadCats = () => api.get('/categories').then((r) => setCats(r.categories)).catch(() => {});
  useEffect(() => { loadCats(); }, []);
  // Le formulaire porte une durée vide = « conserver indéfiniment ».
  const catPayload = (f) => ({
    name: f.name, color: f.color, keepStarred: f.keepStarred,
    retentionDays: f.retentionDays === '' ? null : Number(f.retentionDays),
    retentionAction: f.retentionDays === '' ? null : f.retentionAction,
    retentionTarget: f.retentionAction === 'move' ? f.retentionTarget : null,
  });
  async function addCat(e) {
    e.preventDefault(); setCatErr('');
    if (!catForm.name.trim()) return;
    try { await api.post('/categories', catPayload(catForm)); setCatForm(emptyCat); await loadCats(); onAccountsChanged?.(); }
    catch (err) { setCatErr(err.message); }
  }
  function startEditCat(c) {
    setCatErr('');
    setCatEdit({ id: c.id, name: c.name, color: c.color, keepStarred: c.keepStarred,
      retentionDays: c.retentionDays ? String(c.retentionDays) : '', retentionAction: c.retentionAction || 'trash',
      retentionTarget: c.retentionTarget || 'archive' });
  }
  async function saveCat(e) {
    e.preventDefault(); setCatErr('');
    try { await api.patch(`/categories/${catEdit.id}`, catPayload(catEdit)); setCatEdit(null); await loadCats(); onAccountsChanged?.(); }
    catch (err) { setCatErr(err.message); }
  }
  async function delCat(c) {
    const n = c.total ? tr(" Ses {total} message(s) retourneront dans la boîte de réception.", { total: c.total }) : '';
    if (!window.confirm(tr("Supprimer la catégorie « {name} » ?{n}", { name: c.name, n }))) return;
    await api.del(`/categories/${c.id}`);
    await loadCats(); api.get('/rules').then((r) => setRules(r.rules)).catch(() => {}); onAccountsChanged?.();
  }

  const [rules, setRules] = useState([]);
  const emptyRule = { matchFrom: '', matchSubject: '', actionFolder: '', actionStar: false, actionRead: false };
  const [ruleForm, setRuleForm] = useState(emptyRule);
  const [ruleMsg, setRuleMsg] = useState('');
  useEffect(() => { api.get('/rules').then((r) => setRules(r.rules)).catch(() => {}); }, []);
  async function addRule(e) {
    e.preventDefault(); setRuleMsg('');
    if (!ruleForm.matchFrom.trim() && !ruleForm.matchSubject.trim()) return;
    try { const r = await api.post('/rules', ruleForm); setRules((l) => [...l, r.rule]); setRuleForm(emptyRule); }
    catch (err) { setRuleMsg(err.message); }
  }
  async function delRule(rl) { await api.del(`/rules/${rl.id}`); setRules((l) => l.filter((x) => x.id !== rl.id)); }
  async function toggleRule(rl) { const r = await api.patch(`/rules/${rl.id}`, { enabled: !rl.enabled }); setRules((l) => l.map((x) => (x.id === rl.id ? r.rule : x))); }
  async function applyRule(rl) {
    const r = await api.post(`/rules/${rl.id}/apply`);
    setRuleMsg(r.moved ? tr("{moved} message(s) de la boîte de réception rangé(s).", { moved: r.moved }) : tr("Aucun message de la boîte de réception ne correspond."));
    await loadCats(); onAccountsChanged?.();
  }
  const folderName = (f) => (f === 'archive' ? tr("Archives") : f === 'trash' ? tr("Corbeille") : f === 'inbox' ? tr("Boîte de réception") : cats.find((c) => c.folder === f)?.name || tr("catégorie supprimée"));
  const ruleWhen = (rl) => [
    rl.matchFrom && <span key="f">{tr("De <1>{matchFrom}</1>", { matchFrom: rl.matchFrom }, [<span className="alias-email" />])}</span>,
    rl.matchSubject && <span key="s">{tr("Objet contient <1>{matchSubject}</1>", { matchSubject: rl.matchSubject }, [<span className="alias-email" />])}</span>,
  ].filter(Boolean).reduce((acc, x, i) => (i ? [...acc, tr(" et "), x] : [x]), []);
  const ruleActions = (rl) => [rl.actionFolder && (rl.actionFolder === 'trash' ? tr("Corbeille") : rl.actionFolder === 'archive' ? tr("Archiver") : tr("Classer dans « {v1} »", { v1: folderName(rl.actionFolder) })), rl.actionStar && tr("Étoiler"), rl.actionRead && tr("Marquer lu")].filter(Boolean).join(' · ') || tr("Aucune action");

  return (
    <>
        {/* Catégories de courrier */}
        <div className="ss-section ss-tri">
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="archive" size={16} /> {tr("Catégories")}</div>
          <div className="setting-desc">{tr("Des dossiers à vous, remplis automatiquement par les règles de tri plus bas. Chaque catégorie peut faire le ménage toute seule : après un certain nombre de jours, ses messages partent à la corbeille ou dans un autre dossier. Le délai se compte à partir de l'arrivée du message dans la catégorie.")}</div>
          <div className="card" style={{ marginTop: 10 }}>
            {cats.length === 0 && <div className="empty" style={{ padding: 16 }}>{tr("Aucune catégorie.")}</div>}
            {cats.map((c) => (catEdit?.id === c.id ? (
              <form key={c.id} className="cat-edit" onSubmit={saveCat}>
                <CatFields f={catEdit} set={setCatEdit} cats={cats} selfFolder={c.folder} colors={CAT_COLORS} />
                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <button className="btn"><Icon name="check" size={15} /> {tr("Enregistrer")}</button>
                  <button type="button" className="btn ghost" onClick={() => { setCatEdit(null); setCatErr(''); }}>{tr("Annuler")}</button>
                </div>
              </form>
            ) : (
              <div key={c.id} className="alias-row">
                <span className="cat-dot" style={{ background: c.color }} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{tr("{name}  <1>· {total} message(s)</1>", { name: c.name, total: c.total }, [<span className="setting-desc" style={{ margin: 0, fontWeight: 400 }} />])}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{retentionText(c, cats) || tr("Conservés indéfiniment.")}</div>
                </div>
                <button className="icon-btn" onClick={() => startEditCat(c)}><Icon name="pen" size={15} /> {tr("Modifier")}</button>
                <button className="icon-btn" title={tr("Supprimer")} onClick={() => delCat(c)}><Icon name="trash" size={15} /></button>
              </div>
            )))}
          </div>
          <form onSubmit={addCat} className="cat-edit card" style={{ marginTop: 10 }}>
            <CatFields f={catForm} set={setCatForm} cats={cats} colors={CAT_COLORS} />
            <button className="btn" style={{ marginTop: 10 }}><Icon name="plus" size={16} /> {tr("Créer la catégorie")}</button>
          </form>
          {catErr && <div className="setting-desc" style={{ color: 'var(--danger)', marginTop: 8 }}>{catErr}</div>}
        </div>

        {/* Règles de tri */}
        <div className="ss-section ss-tri" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flag" size={16} /> {tr("Règles de tri")}</div>
          <div className="setting-desc">{tr("Chaque message qui arrive passe les règles dans l'ordre ; la première qui correspond s'applique. Le critère <1>expéditeur</1> marche sur tout le courrier. Le critère <2>objet</2> ne s'applique qu'au courrier que le serveur peut lire (messages venus de l'extérieur, messages système) : un message chiffré de bout en bout n'est jamais lu par le serveur, il ne sera donc jamais trié sur son objet.", null, [<b />, <b />])}</div>
          <div className="card" style={{ marginTop: 10 }}>
            {rules.length === 0 && <div className="empty" style={{ padding: 16 }}>{tr("Aucune règle.")}</div>}
            {rules.map((rl) => (
              <div key={rl.id} className="alias-row" style={{ opacity: rl.enabled ? 1 : 0.5 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{ruleWhen(rl)}</div>
                  <div className="setting-desc" style={{ margin: 0 }}>{ruleActions(rl)}</div>
                </div>
                <button className="icon-btn" title={tr("Ranger aussi les messages déjà présents dans la boîte de réception")} onClick={() => applyRule(rl)}>{tr("Appliquer maintenant")}</button>
                <button className="icon-btn" onClick={() => toggleRule(rl)}>{rl.enabled ? tr("Active") : tr("Inactive")}</button>
                <button className="icon-btn" title={tr("Supprimer")} onClick={() => delRule(rl)}><Icon name="trash" size={15} /></button>
              </div>
            ))}
          </div>
          <form onSubmit={addRule} style={{ marginTop: 10 }}>
            <input className="input" placeholder={tr("Expéditeur : marc@crymios.mail ou @newsletter.com")} value={ruleForm.matchFrom} onChange={(e) => setRuleForm({ ...ruleForm, matchFrom: e.target.value })} />
            <input className="input" style={{ marginTop: 6 }} placeholder={tr("et/ou un mot dans l'objet (courrier externe) : facture, promo…")} value={ruleForm.matchSubject} onChange={(e) => setRuleForm({ ...ruleForm, matchSubject: e.target.value })} />
            <div className="setting-desc" style={{ margin: '8px 0', display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{tr("Envoyer vers")}
                <select value={ruleForm.actionFolder} onChange={(e) => setRuleForm({ ...ruleForm, actionFolder: e.target.value })}>
                  <option value="">{tr("Ne pas déplacer")}</option>
                  {cats.length > 0 && <optgroup label={tr("Catégories")}>{cats.map((c) => <option key={c.id} value={c.folder}>{c.name}</option>)}</optgroup>}
                  <option value="archive">{tr("Archives")}</option>
                  <option value="trash">{tr("Corbeille")}</option>
                </select>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={ruleForm.actionStar} onChange={(e) => setRuleForm({ ...ruleForm, actionStar: e.target.checked })} /> {tr("Étoiler")}</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}><input type="checkbox" checked={ruleForm.actionRead} onChange={(e) => setRuleForm({ ...ruleForm, actionRead: e.target.checked })} /> {tr("Marquer lu")}</label>
            </div>
            <button className="btn"><Icon name="plus" size={16} /> {tr("Ajouter la règle")}</button>
          </form>
          {ruleMsg && <div className="setting-desc" style={{ marginTop: 8 }}>{ruleMsg}</div>}
        </div>
    </>
  );
}
