// Box maison — le panneau d'administration : santé de l'appareil (température, alimentation,
// mémoire, disque), contrôles d'intégrité, réglages techniques et journal ; plus les quotas
// des invités (un plafond par invitation, ou un espace commun). Tout passe par le canal
// chiffré de bout en bout (server/box/index.js, opérations systeme:* et quotas:*) : le
// serveur central ne voit ni ces mesures ni ces réglages.
import { useEffect, useState } from 'react';
import { requeteBox } from '../../boxcanal-app.js';
import Icon from '../Icon.jsx';
import { tr, locale, unite } from '../../i18n.js';

const octets = (n) => (n == null ? '?' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} ${unite('Go')}` : n >= 1e6 ? `${Math.round(n / 1e6)} ${unite('Mo')}` : `${Math.round(n / 1e3)} ${unite('ko')}`);
const duree = (s) => {
  if (s == null) return '?';
  const j = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
  return j ? `${j} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
};
// Tailles proposées, en unités décimales comme le reste de l'affichage.
const PLAFONDS = [50e6, 100e6, 200e6, 500e6, 1e9, 2e9, 5e9, 10e9];
const ESPACES_COMMUNS = [500e6, 1e9, 2e9, 5e9, 10e9, 20e9, 50e9, 100e9, 200e9, 500e9];
const COULEUR = { ok: 'var(--success, #15803d)', attention: 'var(--warning, #b45309)', critique: 'var(--danger)', erreur: 'var(--danger)' };

function useAction(apres) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  async function faire(op, params, confirmation, message) {
    if (confirmation && !window.confirm(confirmation)) return null;
    setBusy(true); setMsg('');
    try {
      const r = await requeteBox(op, params);
      if (message) setMsg(typeof message === 'function' ? message(r) : message);
      await apres?.(r);
      return r;
    } catch (e) { setMsg(e.message || String(e)); return null; } finally { setBusy(false); }
  }
  return { busy, msg, faire, setMsg };
}

const options = (liste, actuel) => [...new Set([...liste, actuel].filter(Boolean))].sort((a, b) => a - b);

/** Quotas des invités : individuels (un plafond par invitation) ou collectif (un espace commun). */
export function QuotasInvites({ quotas, nbInvitations, recharger }) {
  const { busy, msg, faire } = useAction(recharger);
  const [espace, setEspace] = useState(quotas?.collectif || 1e9);
  useEffect(() => { if (quotas?.collectif) setEspace(quotas.collectif); }, [quotas?.collectif]);
  if (!quotas) return null;
  const collectif = quotas.mode === 'collectif';
  return (
    <div style={{ margin: '10px 0 4px' }}>
      <div className="setting-title" style={{ fontSize: 13 }}>{tr("Place prêtée aux invités")}</div>
      <div role="radiogroup" aria-label={tr("Partage de la place entre invités")} style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13.5, margin: '4px 0' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="quota-mode" checked={!collectif} disabled={busy}
            onChange={() => faire('quotas:regler', { mode: 'individuel' }, null, 'Chaque invitation a maintenant son propre plafond.')} />
          {tr("Un plafond par invité")}
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="quota-mode" checked={collectif} disabled={busy}
            onChange={() => faire('quotas:regler', { mode: 'collectif', collectif: espace }, null, tr("Vos invités partagent maintenant un espace commun."))} />
          {tr("Un espace commun à tous")}
        </label>
      </div>
      {collectif ? (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <label style={{ fontSize: 13 }}>{tr("Espace commun{v1}{el2}", { v1: ' ', el2: <select value={espace} disabled={busy} onChange={(e) => setEspace(Number(e.target.value))}>
              {options(ESPACES_COMMUNS, quotas.collectif).map((o) => <option key={o} value={o}>{octets(o)}</option>)}
            </select> })}
          </label>
          <button className="btn ghost" disabled={busy || espace === quotas.collectif}
            onClick={() => faire('quotas:regler', { collectif: espace }, espace < quotas.utiliseParTous
              ? tr("Vos invités occupent déjà {v1}. Avec {v2}, rien de nouveau n’entrera tant qu’ils ne relèvent pas leur courrier. Continuer ?", { v1: octets(quotas.utiliseParTous), v2: octets(espace) }) : null,
            `Espace commun : ${octets(espace)}.`)}>{tr("Enregistrer")}</button>
          <span className="setting-desc" style={{ margin: 0 }}>{tr("{v1} utilisés par {nbInvitations} invitation{v3}.", { v1: octets(quotas.utiliseParTous), nbInvitations, v3: nbInvitations > 1 ? 's' : '' })}</span>
        </div>
      ) : (
        <div className="setting-desc" style={{ margin: 0 }}>
          {tr("Réglez le plafond de chaque invité dans la liste ci-dessous. Ensemble, ils occupent {v1}.", { v1: octets(quotas.utiliseParTous) })}
        </div>
      )}
      {msg && <div className="setting-desc" style={{ marginTop: 4 }}>{msg}</div>}
    </div>
  );
}

/** Le plafond d'une invitation, modifiable sur place (mode individuel). */
export function PlafondInvitation({ inv, recharger }) {
  const { busy, msg, faire } = useAction(recharger);
  return (
    <label style={{ fontSize: 12.5, display: 'inline-flex', gap: 4, alignItems: 'center' }} title={msg || undefined}>
      {tr("plafond{el1}", { el1: <select value={inv.quota} disabled={busy} aria-label={tr("Plafond de {nom}", { nom: inv.nom })}
        onChange={(e) => {
          const q = Number(e.target.value);
          faire('invitation:modifier', { reference: inv.reference, quota: q }, q < inv.utilise
            ? `${inv.nom} occupe déjà ${octets(inv.utilise)}. Avec ${octets(q)}, plus rien n’entrera chez vous pour lui tant qu’il ne relève pas. Continuer ?` : null);
        }}>
        {options(PLAFONDS, inv.quota).map((o) => <option key={o} value={o}>{octets(o)}</option>)}
      </select> })}
    </label>
  );
}

/** Courbe des températures des dernières 24 h (une mesure toutes les 5 min). */
function CourbeTemperature({ points }) {
  if (!points || points.length < 2) return null;
  const L = 280; const H = 48;
  const vals = points.map((p) => p.c);
  const min = Math.min(...vals, 30); const max = Math.max(...vals, 70);
  const x = (i) => (i / (points.length - 1)) * L;
  const y = (c) => H - ((c - min) / (max - min || 1)) * H;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.c).toFixed(1)}`).join(' ');
  const debut = new Date(points[0].t).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  return (
    <figure style={{ margin: '6px 0 0' }}>
      <svg width={L} height={H + 2} viewBox={`0 -1 ${L} ${H + 2}`} role="img"
        aria-label={tr("Température depuis {debut} : de {v2} à {v3} °C", { debut, v2: Math.min(...vals), v3: Math.max(...vals) })}>
        {max >= 70 && <line x1="0" x2={L} y1={y(70)} y2={y(70)} stroke="currentColor" strokeOpacity="0.25" strokeDasharray="3 3" />}
        <path d={d} fill="none" stroke="var(--accent, #6366f1)" strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
      <figcaption className="setting-desc" style={{ margin: 0 }}>
        {tr("Depuis {debut} : de {v2} à {v3} °C{v4}.", { debut, v2: Math.min(...vals), v3: Math.max(...vals), v4: max >= 70 ? tr(" (pointillé : 70 °C)") : '' })}
      </figcaption>
    </figure>
  );
}

function Ligne({ titre, children }) {
  return (
    <div style={{ display: 'flex', gap: 10, fontSize: 13, padding: '3px 0', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
      <span style={{ flex: '0 0 42%', color: 'var(--text-muted, #64748b)' }}>{titre}</span>
      <span style={{ flex: 1, minWidth: 0 }}>{children}</span>
    </div>
  );
}

function Sante() {
  const [s, setS] = useState(null);
  const [err, setErr] = useState('');
  const charger = () => requeteBox('systeme:sante').then((r) => { setS(r); setErr(''); }).catch((e) => setErr(e.message));
  useEffect(() => { charger(); const t = setInterval(charger, 30_000); return () => clearInterval(t); }, []);
  if (err && !s) return <div className="setting-desc">{/Opération inconnue/.test(err) ? tr("Mettez la box à jour pour voir sa santé.") : err}</div>;
  if (!s) return <div className="setting-desc">{tr("Mesure en cours…")}</div>;
  if (s.erreur) return <div className="setting-desc">{tr("Mettez la box à jour pour voir sa santé.")}</div>;
  const t = s.temperature;
  return (
    <div>
      {s.alertes?.length > 0 && (
        <div className="encart-etat neutre" style={{ margin: '4px 0 8px' }}>
          <Icon name="info" size={16} />
          <div>{s.alertes.map((a) => <div key={a}>{a}</div>)}</div>
        </div>
      )}
      <Ligne titre={tr("Température")}>
        {t.mesurable
          ? <><b style={{ color: COULEUR[t.niveau] }}>{t.max} °C</b>{t.capteurs.length > 1 ? ` (${t.capteurs.map((c) => `${c.capteur} ${c.celsius} °C`).join(', ')})` : ''}</>
          : tr("non mesurable sur ce système (Windows, macOS, ou capteur absent)")}
      </Ligne>
      {s.alimentation && (
        <Ligne titre="Alimentation">
          {s.alimentation.sousTension ? <b style={{ color: 'var(--danger)' }}>{tr("sous-tension en ce moment")}</b>
            : s.alimentation.sousTensionDepuisDemarrage ? <span style={{ color: COULEUR.attention }}>{tr("sous-tension depuis le démarrage")}</span> : 'correcte'}
          {(s.alimentation.bridageThermique || s.alimentation.frequenceBridee) ? tr(" · processeur bridé") : ''}
        </Ligne>
      )}
      <Ligne titre="Processeur">{tr("{coeurs} cœur{v2}{v3}", { coeurs: s.processeur.coeurs, v2: s.processeur.coeurs > 1 ? 's' : '', v3: s.processeur.charge ? ` · charge ${s.processeur.charge.join(' / ')} (1, 5, 15 min)` : '' })}</Ligne>
      <Ligne titre={tr("Mémoire")}>{tr("{v1} utilisés sur {v2} · la box {v3}", { v1: octets(s.memoire.totale - s.memoire.libre), v2: octets(s.memoire.totale), v3: octets(s.memoire.box) })}</Ligne>
      {s.espace && <Ligne titre={tr("Support des données")}>{tr("{v1} libres sur {v2}{v3}", { v1: octets(s.espace.libre), v2: octets(s.espace.total), v3: s.espace.externe ? ' (support externe)' : '' })}</Ligne>}
      <Ligne titre="En marche depuis">{tr("box : {v1} · système : {v2}", { v1: duree(s.disponibilite.box), v2: duree(s.disponibilite.systeme) })}</Ligne>
      <Ligne titre="Appareil">{tr("{v1} · {systeme} ({arch}) · Node {node}", { v1: s.machine.modele || s.machine.nom, systeme: s.machine.systeme, arch: s.machine.arch, node: s.machine.node })}</Ligne>
      <Ligne titre={tr("Version de la box")}>{/^[0-9a-f]{13,}$/.test(String(s.version)) ? String(s.version).slice(0, 12) : String(s.version || '?')}</Ligne>
      <CourbeTemperature points={s.historiqueTemperature} />
    </div>
  );
}

function Integrite() {
  const [r, setR] = useState(null);
  const { busy, msg, faire } = useAction();
  useEffect(() => { requeteBox('systeme:derniere-integrite').then((x) => setR(x.resultat || null)).catch(() => {}); }, []);
  const lancer = async (complet) => { const x = await faire('systeme:integrite', { complet }); if (x?.controles) setR(x); };
  const BILAN = { ok: tr("Tout est sain."), attention: tr("Sain, avec des points à surveiller."), erreur: tr("Anomalie détectée.") };
  return (
    <div>
      <div className="setting-desc" style={{ margin: '0 0 6px' }}>
        {tr("Relit la base, écrit puis relit un fichier d’essai sur le support (une carte SD fatiguée accepte l’écriture et rend autre chose), compare chaque objet déposé à son empreinte, vérifie les fichiers partagés, l’heure et la dernière sauvegarde. Rien n’est modifié.")}
      </div>
      <div className="conservation-actions" style={{ marginTop: 0 }}>
        <button className="btn ghost" disabled={busy} onClick={() => lancer(false)}>{busy ? tr("Contrôle en cours…") : tr("Contrôle rapide")}</button>
        <button className="btn ghost" disabled={busy} onClick={() => lancer(true)}
          title={tr("Relit chaque page de la base : quelques secondes par Go sur un Raspberry Pi")}>{tr("Contrôle complet")}</button>
      </div>
      {r && (
        <div style={{ marginTop: 6 }}>
          <div style={{ fontSize: 13, marginBottom: 4 }}>
            {tr("<1>{v1}</1>{v2}<2>{v3} du {v4}</2>", { v1: BILAN[r.resultat], v2: ' ', v3: r.complet ? tr("Contrôle complet") : tr("Contrôle rapide"), v4: new Date(r.faitLe).toLocaleString(locale()) }, [<b style={{ color: COULEUR[r.resultat] }} />, <span className="setting-desc" style={{ margin: 0 }} />])}
          </div>
          {r.controles.map((c) => (
            <Ligne key={c.id} titre={<><span style={{ color: COULEUR[c.niveau] }} aria-hidden="true">●</span> {c.nom}</>}>
              {tr("{detail}  <1>({ms} ms)</1>", { detail: c.detail, ms: c.ms }, [<span className="setting-desc" style={{ margin: 0 }} />])}
            </Ligne>
          ))}
        </div>
      )}
      {msg && <div className="setting-desc" style={{ marginTop: 4 }}>{msg}</div>}
    </div>
  );
}

const CHAMPS = [
  { nom: 'releveMinutes', titre: tr("Relève de secours"), unite: 'min', aide: tr("La box relève aussitôt qu’un message arrive ; ce tour de secours rattrape ce qu’un avis aurait manqué.") },
  { nom: 'sauvegardeHeures', titre: tr("Sauvegarde automatique toutes les"), unite: 'h', aide: tr("Sur le support choisi dans « Stockage ».") },
  { nom: 'sauvegardesGardees', titre: tr("Sauvegardes gardées"), unite: '', aide: tr("Les plus anciennes au-delà sont effacées du support.") },
  { nom: 'alerteTemperature', titre: tr("Alerte de température"), unite: '°C', aide: tr("Au-delà, la box l’inscrit dans son journal (au plus une fois par heure).") },
];

function Reglages() {
  const [r, setR] = useState(null);
  const [brouillon, setBrouillon] = useState({});
  const { busy, msg, faire } = useAction((x) => { if (x && !x.redemarrage) { setR(x); setBrouillon({}); } });
  useEffect(() => { requeteBox('systeme:reglages').then(setR).catch(() => setR(null)); }, []);
  if (!r || r.erreur) return null;
  const change = Object.keys(brouillon).length > 0;
  return (
    <div>
      {CHAMPS.map((c) => {
        const v = r[c.nom];
        if (!v) return null;
        return (
          <div key={c.nom} className="setting-row" style={{ padding: '4px 0', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13 }}>{c.titre}</div>
              <div className="setting-desc" style={{ margin: 0 }}>{tr("{aide} Entre {min} et {max}{v4} ; par défaut {defaut}.", { aide: c.aide, min: v.min, max: v.max, v4: c.unite ? ` ${c.unite}` : '', defaut: v.defaut })}</div>
            </div>
            <input className="input" type="number" min={v.min} max={v.max} style={{ width: 84 }} disabled={busy}
              aria-label={c.titre} value={brouillon[c.nom] ?? v.valeur}
              onChange={(e) => setBrouillon((b) => ({ ...b, [c.nom]: e.target.value }))} />
            <span style={{ fontSize: 13, width: 24 }}>{c.unite}</span>
          </div>
        );
      })}
      <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center', margin: '6px 0' }}>
        <input type="checkbox" disabled={busy} checked={brouillon.pageLocale ?? r.pageLocale}
          onChange={(e) => setBrouillon((b) => ({ ...b, pageLocale: e.target.checked }))} />
        {tr("Afficher la page de la box sur le réseau de la maison (code de vérification, état, journal)")}
      </label>
      <div className="conservation-actions" style={{ marginTop: 0 }}>
        <button className="btn ghost" disabled={busy || !change}
          onClick={() => faire('systeme:regler', Object.fromEntries(Object.entries(brouillon).map(([k, x]) => [k, k === 'pageLocale' ? x : Number(x)])), null, tr("Réglages enregistrés."))}>
          {tr("Enregistrer")}
        </button>
        <button className="btn ghost" disabled={busy}
          onClick={() => faire('systeme:redemarrer', {}, tr("Redémarrer le programme de la box ? Elle revient d’elle-même en quelques secondes."), tr("La box redémarre."))}>
          {tr("Redémarrer la box")}
        </button>
      </div>
      {msg && <div className="setting-desc" style={{ marginTop: 4 }}>{msg}</div>}
    </div>
  );
}

function Journal() {
  const [ev, setEv] = useState(null);
  const charger = () => requeteBox('systeme:sante').then((r) => setEv(r.evenements || [])).catch(() => setEv([]));
  useEffect(() => { charger(); }, []);
  if (!ev) return null;
  return (
    <div>
      <ol style={{ listStyle: 'none', padding: 0, margin: 0, maxHeight: 220, overflow: 'auto', fontSize: 12.5 }}>
        {ev.length ? ev.map((e, i) => (
          <li key={`${e.quand}-${i}`} style={{ padding: '3px 0', borderBottom: '1px solid var(--border, #e2e8f0)' }}>
            <time style={{ color: 'var(--text-muted, #64748b)', marginRight: 6, fontVariantNumeric: 'tabular-nums' }}>{new Date(e.quand).toLocaleString(locale())}</time>{e.texte}
          </li>
        )) : <li className="setting-desc">{tr("Aucun événement depuis le démarrage.")}</li>}
      </ol>
      <button className="btn ghost" style={{ marginTop: 6 }} onClick={charger}>{tr("Actualiser")}</button>
    </div>
  );
}

const ONGLETS = [
  { id: 'sante', titre: tr("Santé"), Composant: Sante },
  { id: 'integrite', titre: tr("Intégrité"), Composant: Integrite },
  { id: 'reglages', titre: tr("Réglages"), Composant: Reglages },
  { id: 'journal', titre: tr("Journal"), Composant: Journal },
];

/** Le panneau d'administration de la box, sous « Box maison ». */
export default function AdministrationBox() {
  const [onglet, setOnglet] = useState('sante');
  const { Composant } = ONGLETS.find((o) => o.id === onglet);
  return (
    <div style={{ marginTop: 14 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Administration de la box")}</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        {tr("Mesures et réglages passent par le canal chiffré entre cet appareil et la box : le serveur ne les voit pas.")}
      </div>
      <div role="tablist" aria-label={tr("Administration de la box")} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
        {ONGLETS.map((o) => (
          <button key={o.id} role="tab" aria-selected={onglet === o.id} className={onglet === o.id ? 'btn' : 'btn ghost'}
            onClick={() => setOnglet(o.id)}>{o.titre}</button>
        ))}
      </div>
      <div role="tabpanel"><Composant /></div>
    </div>
  );
}
