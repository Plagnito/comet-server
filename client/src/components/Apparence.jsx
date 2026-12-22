// Paramètres → Apparence : l'arrière-plan de l'application (fonds.js).
import { useEffect, useRef, useState } from 'react';
import {
  FONDS, choixFond, reglerChoix, voileFond, reglerVoile, appliquerFond, appliquerVoile,
  lireImagePerso, enregistrerImagePerso, effacerImagePerso, VOILE_MIN, VOILE_MAX,
} from '../fonds.js';
import Icon from './Icon.jsx';
import ChoixLangue from './ChoixLangue.jsx';
import { tr } from '../i18n.js';

export default function Apparence() {
  const [choix, setChoix] = useState(choixFond);
  const [voile, setVoile] = useState(voileFond);
  const [apercuPerso, setApercuPerso] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const fichierRef = useRef(null);

  useEffect(() => {
    let url = null;
    lireImagePerso().then((b) => { if (b) { url = URL.createObjectURL(b); setApercuPerso(url); } });
    return () => { if (url) URL.revokeObjectURL(url); };
  }, []);

  async function choisir(c) {
    setMsg('');
    reglerChoix(c); setChoix(c);
    await appliquerFond();
  }

  async function importer(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy(true); setMsg('');
    try {
      const blob = await enregistrerImagePerso(f);
      setApercuPerso((ancien) => { if (ancien) URL.revokeObjectURL(ancien); return URL.createObjectURL(blob); });
      await choisir('perso');
    } catch (err) { setMsg(err.message || String(err)); } finally { setBusy(false); }
  }

  async function retirerPerso() {
    setBusy(true);
    try {
      await effacerImagePerso();
      setApercuPerso((ancien) => { if (ancien) URL.revokeObjectURL(ancien); return null; });
      if (choix === 'perso') await choisir('alterner');
    } finally { setBusy(false); }
  }

  const tuile = (id, contenu, nom, titre) => (
    <button type="button" className={`fond-tuile ${choix === id ? 'actif' : ''}`} aria-pressed={choix === id}
      title={titre || nom} onClick={() => choisir(id)} disabled={busy}>
      {contenu}
      {nom && <span className="fond-nom">{nom}</span>}
    </button>
  );

  return (
    <div className="ss-section ss-apparence">
      <ChoixLangue />

      <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 15, marginTop: 22 }}><Icon name="sun" size={17} /> {tr("Arrière-plan")}</div>
      <div className="setting-desc">
        {tr("Par défaut, les fonds de Crymios alternent : un autre à chaque démarrage. Vous pouvez aussi en garder un, mettre votre propre image ou revenir à un fond uni.")}
      </div>

      <div className="fonds-choix" role="group" aria-label={tr("Arrière-plan")}>
        {tuile('alterner',
          <span style={{ display: 'grid', gridTemplateColumns: `repeat(${FONDS.length}, 1fr)`, height: '100%' }}>
            {FONDS.map((f) => <img key={f.id} src={f.vignette} alt="" />)}
          </span>,
          tr("Alterner"), tr("Un fond différent à chaque démarrage"))}
        {FONDS.map((f) => tuile(f.id, <img src={f.vignette} alt="" />, f.nom))}
        {apercuPerso && tuile('perso', <img src={apercuPerso} alt="" />, tr("Mon image"))}
        {tuile('aucun', <span className="fond-sans">{tr("Fond uni")}</span>, null, tr("Sans image"))}
      </div>

      <div className="conservation-actions" style={{ marginTop: 12 }}>
        <button className="btn ghost" disabled={busy} onClick={() => fichierRef.current?.click()}>
          <Icon name="plus" size={15} /> {apercuPerso ? tr("Changer mon image") : tr("Mettre mon image")}
        </button>
        {apercuPerso && <button className="btn ghost" disabled={busy} onClick={retirerPerso}>{tr("Retirer mon image")}</button>}
        <input ref={fichierRef} type="file" accept="image/*" hidden onChange={importer} aria-label={tr("Choisir une image de fond")} />
      </div>
      <div className="setting-desc" style={{ margin: '6px 0 0' }}>
        {tr("Votre image reste sur cet appareil : elle n’est pas envoyée au serveur, ni à vos autres appareils.")}
      </div>
      {msg && <div className="setting-desc" style={{ marginTop: 6, color: 'var(--danger)' }}>{msg}</div>}

      {choix !== 'aucun' && (
        <label style={{ display: 'block', marginTop: 16 }}>
          <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Transparence des panneaux")}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6, fontSize: 12.5, color: 'var(--muted)' }}>
            {tr("<1>Plus de fond</1>{el1}<2>Plus lisible</2>", { el1: <input type="range" min={VOILE_MIN} max={VOILE_MAX} step="0.01" value={voile} style={{ flex: 1 }}
              aria-label={tr("Opacité des panneaux")}
              onChange={(e) => { const v = Number(e.target.value); setVoile(v); reglerVoile(v); appliquerVoile(); }} /> }, [<span />, <span />])}
          </div>
        </label>
      )}
    </div>
  );
}
