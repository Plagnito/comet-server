import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { tr } from '../i18n.js';

export default function CourrierIA() {
  const [settings, setSettings] = useState(null);
  const [label, setLabel] = useState(tr("Métis"));
  const [source, setSource] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get('/mail-ia').then(setSettings).catch((err) => setError(err.message));
  }, []);

  async function update(action) {
    setBusy(true);
    setError('');
    try { setSettings(await action()); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  function connect(event) {
    event.preventDefault();
    setToken('');
    update(async () => {
      const link = await api.post('/mail-ia/liaison', { label });
      setToken(link.token);
      return { ...settings, link: { id: link.id, label: link.label, active: true } };
    });
  }

  function allow(event) {
    event.preventDefault();
    update(async () => {
      const next = await api.put('/mail-ia/exceptions/' + encodeURIComponent(source.trim()), { allowed: true });
      setSource('');
      return next;
    });
  }

  return (
    <div className="ss-section ss-courrier" style={{ marginTop: 20 }}>
      <div className="setting-title">{tr("Courrier rédigé par IA")}</div>
      {error && <p role="alert" className="setting-desc">{error}</p>}
      {settings && <>
        <label className="setting-desc">
          <input type="checkbox" checked={settings.blocked} disabled={busy}
            onChange={(event) => {
              const blocked = event.target.checked;
              update(() => api.patch('/mail-ia/filtre', { blocked }));
            }} /> {tr("Bloquer les messages rédigés par IA")}
        </label>
        <form onSubmit={allow} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          <input className="input" aria-label={tr("Identifiant de l’agent à autoriser")} placeholder={tr("Identifiant de l’agent")}
            value={source} onChange={(event) => setSource(event.target.value)} maxLength={36} required />
          <button type="submit" className="btn subtle" disabled={busy}>{tr("Autoriser")}</button>
        </form>
        {settings.allowed.length > 0 && <ul>
          {settings.allowed.map((entry) => <li key={entry.id}>
            {entry.label} ({entry.email}){' '}
            <button type="button" className="btn ghost" disabled={busy}
              onClick={() => update(() => api.put('/mail-ia/exceptions/' + entry.id, { allowed: false }))}>{tr("Retirer")}</button>
          </li>)}
        </ul>}

        <div className="setting-title" style={{ marginTop: 16 }}>{tr("Liaison Métis")}</div>
        {settings.link && <p className="setting-desc">{settings.link.label} · {settings.link.active ? tr("Active") : tr("Révoquée")} · <code>{settings.link.id}</code></p>}
        <form onSubmit={connect} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          <input className="input" aria-label={tr("Nom de la liaison Métis")} value={label}
            onChange={(event) => setLabel(event.target.value)} maxLength={60} required />
          <button type="submit" className="btn" disabled={busy}>{settings.link?.active ? tr("Remplacer la clé") : tr("Créer une clé")}</button>
          {settings.link?.active && <button type="button" className="btn ghost" disabled={busy} onClick={() => {
            setToken('');
            update(() => api.del('/mail-ia/liaison'));
          }}>{tr("Révoquer")}</button>}
        </form>
        {token && <p className="setting-desc">
          {tr("Clé affichée une seule fois. À fournir à Métis dans <1>METIS_CRYMIOS_TOKEN</1>.{el1}<2>{token}</2>{v3}", { el1: <br />, token, v3: ' ' }, [<code />, <code style={{ overflowWrap: 'anywhere' }} />])}<button type="button" className="btn ghost" onClick={() => setToken('')}>{tr("Masquer")}</button>
        </p>}
      </>}
    </div>
  );
}
