// Graphiques du tableau de bord d'administration, en SVG, sans dépendance.
//
// Règles tenues partout : un seul axe des valeurs ; une couleur suit une grandeur (les requêtes
// sont toujours bleues) ; le texte reste dans les encres du texte, la couleur est portée par le
// trait ou la pastille à côté ; une tranche NON MESURÉE (serveur arrêté) est un trou dans la
// courbe, jamais un zéro ; chaque graphique a sa vue en tableau.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { tr as trd, locale, unite } from '../../i18n.js';

const fmtCompact = new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 });
const fmtEntier = new Intl.NumberFormat(locale());
export const compact = (n) => (n == null ? '—' : n < 1000 ? fmtEntier.format(n) : fmtCompact.format(n));
export const entier = (n) => (n == null ? '—' : fmtEntier.format(n));
export const heure = (iso) => new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
export const jourHeure = (iso) => new Date(iso).toLocaleString(locale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' });

function useLargeur() {
  const ref = useRef(null);
  const [largeur, setLargeur] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setLargeur(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setLargeur(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, largeur];
}

// Graduations « rondes » : 0, 1, 2, 5 × 10^n.
function graduations(max, n = 4) {
  if (!(max > 0)) return [0, 1];
  const brut = max / n;
  const p = 10 ** Math.floor(Math.log10(brut));
  const pas = [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= brut) || 10 * p;
  const fin = Math.ceil(max / pas) * pas;
  const l = [];
  for (let v = 0; v <= fin + pas / 2; v += pas) l.push(v);
  return l;
}

/**
 * Regroupe des tranches de 5 minutes en lots de `minutes`, calés sur l'horloge (une heure va de
 * 14:00 à 14:59, pas de l'heure du démarrage). Un lot est « non mesuré » si aucune tranche ne l'est.
 */
export function regrouper(points, minutes, cles) {
  const pas = minutes * 60_000;
  const lots = new Map();
  for (const p of points) {
    const debut = Math.floor(Date.parse(p.t) / pas) * pas;
    if (!lots.has(debut)) lots.set(debut, []);
    lots.get(debut).push(p);
  }
  return [...lots].map(([debut, lot]) => {
    const mesures = lot.filter((p) => p.mesure);
    const g = { t: new Date(debut).toISOString(), mesure: mesures.length > 0 };
    for (const c of cles) g[c] = mesures.length ? mesures.reduce((s, p) => s + (p[c] || 0), 0) : null;
    return g;
  });
}

const MARGE = { haut: 10, droite: 44, bas: 24, gauche: 8 };

/**
 * Courbe d'une grandeur dans le temps, aire légère dessous. Curseur et info-bulle au survol.
 * points : [{ t, mesure, [cle]: n }]
 */
export function Courbe({ points, cle, libelle, couleur = 'var(--serie-1)', hauteur = 220, format = entier }) {
  const [ref, largeur] = useLargeur();
  const [survol, setSurvol] = useState(null);
  const L = Math.max(0, largeur - MARGE.gauche - MARGE.droite);
  const H = hauteur - MARGE.haut - MARGE.bas;
  const max = Math.max(1, ...points.filter((p) => p.mesure).map((p) => p[cle] || 0));
  const ticks = graduations(max);
  const haut = ticks.at(-1);
  const x = (i) => MARGE.gauche + (points.length < 2 ? 0 : (i * L) / (points.length - 1));
  const y = (v) => MARGE.haut + H - (v / haut) * H;

  // Une ligne par suite de tranches mesurées : un trou là où le serveur ne mesurait pas.
  const segments = useMemo(() => {
    const s = []; let cour = [];
    points.forEach((p, i) => {
      if (p.mesure) cour.push([x(i), y(p[cle] || 0)]);
      else if (cour.length) { s.push(cour); cour = []; }
    });
    if (cour.length) s.push(cour);
    return s;
  }, [points, cle, largeur, hauteur, haut]); // eslint-disable-line react-hooks/exhaustive-deps

  const reperes = points.map((p, i) => ({ p, i })).filter(({ p }) => new Date(p.t).getMinutes() === 0 && new Date(p.t).getHours() % 4 === 0);

  function bouger(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left - MARGE.gauche;
    const i = Math.round((px / (L || 1)) * (points.length - 1));
    setSurvol(i >= 0 && i < points.length ? i : null);
  }
  const p = survol != null ? points[survol] : null;

  return (
    <div className="adm-graphe" ref={ref} style={{ height: hauteur }}>
      {largeur > 0 && (
        <svg width={largeur} height={hauteur} role="img" aria-label={trd("{libelle} sur les dernières 24 heures", { libelle })}
          onMouseMove={bouger} onMouseLeave={() => setSurvol(null)}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={MARGE.gauche} x2={MARGE.gauche + L} y1={y(v)} y2={y(v)} className="adm-grille" />
              <text x={MARGE.gauche + L + 6} y={y(v) + 4} className="adm-axe">{compact(v)}</text>
            </g>
          ))}
          {reperes.map(({ p: q, i }) => (
            <text key={q.t} x={x(i)} y={hauteur - 6} className="adm-axe" textAnchor="middle">{heure(q.t)}</text>
          ))}
          {segments.map((s, k) => (
            <g key={k}>
              {s.length > 1 && (
                <path d={`M${s[0][0]},${y(0)} ${s.map(([a, b]) => `L${a},${b}`).join(' ')} L${s.at(-1)[0]},${y(0)} Z`} fill={couleur} opacity=".1" />
              )}
              <path d={s.map(([a, b], j) => `${j ? 'L' : 'M'}${a},${b}`).join(' ')} fill="none" stroke={couleur} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {s.length === 1 && <circle cx={s[0][0]} cy={s[0][1]} r="4" fill={couleur} />}
            </g>
          ))}
          {p && (
            <g>
              <line x1={x(survol)} x2={x(survol)} y1={MARGE.haut} y2={MARGE.haut + H} className="adm-curseur" />
              {p.mesure && <circle cx={x(survol)} cy={y(p[cle] || 0)} r="4.5" fill={couleur} stroke="var(--surface-plein)" strokeWidth="2" />}
            </g>
          )}
        </svg>
      )}
      {p && (
        <div className="adm-bulle" style={{ left: Math.min(Math.max(x(survol) - 80, 0), Math.max(0, largeur - 170)) }}>
          <div className="adm-bulle-t">{jourHeure(p.t)}</div>
          {p.mesure
            ? <div><span className="adm-pastille" style={{ background: couleur }} /> {libelle} <b>{format(p[cle] || 0)}</b></div>
            : <div className="adm-muet">{trd("Serveur arrêté : rien de mesuré")}</div>}
        </div>
      )}
    </div>
  );
}

export const jour = (iso) => new Date(iso).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
/** Mégaoctets (10^6 octets) : l'unité des débits, lisible sans conversion. */
export const mo = (n) => {
  if (n == null) return '—';
  const v = n / 1e6;
  if (v >= 1000) return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format(v / 1000)} ${unite('Go')}`;
  return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: v < 10 ? 2 : v < 100 ? 1 : 0 }).format(v)} ${unite('Mo')}`;
};

/**
 * Plusieurs grandeurs dans le temps, une ligne chacune, sur le même axe (même unité).
 * series : [{ cle, libelle, couleur }] ; `parJour` : un point par jour (étiquettes de date).
 */
export function Courbes({ points, series, hauteur = 240, format = entier, formatAxe = compact, parJour = false }) {
  const [ref, largeur] = useLargeur();
  const [survol, setSurvol] = useState(null);
  const L = Math.max(0, largeur - MARGE.gauche - MARGE.droite - 14);
  const H = hauteur - MARGE.haut - MARGE.bas;
  const max = Math.max(1, ...points.flatMap((p) => (p.mesure ? series.map((s) => p[s.cle] || 0) : [])));
  const ticks = graduations(max);
  const haut = ticks.at(-1);
  const x = (i) => MARGE.gauche + (points.length < 2 ? L / 2 : (i * L) / (points.length - 1));
  const y = (v) => MARGE.haut + H - (v / haut) * H;
  const tous = Math.max(1, Math.ceil(points.length / 7));
  const reperes = points.map((p, i) => ({ p, i })).filter(({ p, i }) => (parJour
    ? (points.length - 1 - i) % tous === 0
    : new Date(p.t).getMinutes() === 0 && new Date(p.t).getHours() % (points.length > 30 ? 24 : 4) === 0));

  function bouger(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - MARGE.gauche) / (L || 1)) * (points.length - 1));
    setSurvol(i >= 0 && i < points.length ? i : null);
  }
  const p = survol != null ? points[survol] : null;
  // Seuls les points mesurés sont tracés : avant le premier relevé, la courbe est absente.
  const mesures = points.map((q, i) => ({ q, i })).filter(({ q }) => q.mesure);
  const chemin = (cle) => mesures.map(({ q, i }, k) => `${k ? 'L' : 'M'}${x(i)},${y(q[cle] || 0)}`).join(' ');

  return (
    <div className="adm-graphe" ref={ref} style={{ height: hauteur }}>
      {largeur > 0 && (
        <svg width={largeur} height={hauteur} role="img" aria-label={series.map((s) => s.libelle).join(', ')}
          onMouseMove={bouger} onMouseLeave={() => setSurvol(null)}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={MARGE.gauche} x2={MARGE.gauche + L} y1={y(v)} y2={y(v)} className="adm-grille" />
              <text x={MARGE.gauche + L + 6} y={y(v) + 4} className="adm-axe">{formatAxe(v)}</text>
            </g>
          ))}
          {reperes.map(({ p: q, i }) => (
            <text key={q.t} x={x(i)} y={hauteur - 6} className="adm-axe" textAnchor="middle">{parJour || points.length > 30 ? jour(q.t) : heure(q.t)}</text>
          ))}
          {series.map((s) => (
            <g key={s.cle}>
              {mesures.length > 1 && <path d={`${chemin(s.cle)} L${x(mesures.at(-1).i)},${y(0)} L${x(mesures[0].i)},${y(0)} Z`} fill={s.couleur} opacity=".08" />}
              {mesures.length > 1 && <path d={chemin(s.cle)} fill="none" stroke={s.couleur} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
              {mesures.length === 1 && <circle cx={x(mesures[0].i)} cy={y(mesures[0].q[s.cle] || 0)} r="4" fill={s.couleur} />}
            </g>
          ))}
          {p && (
            <g>
              <line x1={x(survol)} x2={x(survol)} y1={MARGE.haut} y2={MARGE.haut + H} className="adm-curseur" />
              {p.mesure && series.map((s) => <circle key={s.cle} cx={x(survol)} cy={y(p[s.cle] || 0)} r="4.5" fill={s.couleur} stroke="var(--surface-plein)" strokeWidth="2" />)}
            </g>
          )}
        </svg>
      )}
      {p && (
        <div className="adm-bulle" style={{ left: Math.min(Math.max(x(survol) - 90, 0), Math.max(0, largeur - 200)) }}>
          <div className="adm-bulle-t">{parJour ? jour(p.t) : jourHeure(p.t)}</div>
          {p.mesure ? series.map((s) => (
            <div key={s.cle}><span className="adm-pastille" style={{ background: s.couleur }} /> {s.libelle} <b>{format(p[s.cle] || 0)}</b></div>
          )) : <div className="adm-muet">{trd("Pas encore mesuré")}</div>}
        </div>
      )}
    </div>
  );
}

/** Barres empilées (une barre par heure). series : [{ cle, libelle, couleur }] */
export function BarresEmpilees({ points, series, hauteur = 220 }) {
  const [ref, largeur] = useLargeur();
  const [survol, setSurvol] = useState(null);
  const L = Math.max(0, largeur - MARGE.gauche - MARGE.droite);
  const H = hauteur - MARGE.haut - MARGE.bas;
  const totaux = points.map((p) => (p.mesure ? series.reduce((s, c) => s + (p[c.cle] || 0), 0) : 0));
  const ticks = graduations(Math.max(1, ...totaux));
  const haut = ticks.at(-1);
  const y = (v) => MARGE.haut + H - (v / haut) * H;
  const pas = points.length ? L / points.length : 0;
  const larg = Math.max(2, Math.min(24, pas - 4));

  const p = survol != null ? points[survol] : null;
  return (
    <div className="adm-graphe" ref={ref} style={{ height: hauteur }}>
      {largeur > 0 && (
        <svg width={largeur} height={hauteur} role="img" aria-label={trd("{v1}, par heure", { v1: series.map((s) => s.libelle).join(' et ') })}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={MARGE.gauche} x2={MARGE.gauche + L} y1={y(v)} y2={y(v)} className="adm-grille" />
              <text x={MARGE.gauche + L + 6} y={y(v) + 4} className="adm-axe">{compact(v)}</text>
            </g>
          ))}
          {points.map((q, i) => {
            const cx = MARGE.gauche + i * pas + pas / 2;
            let base = 0;
            const visibles = series.filter((s) => (q[s.cle] || 0) > 0);
            return (
              <g key={q.t} onMouseEnter={() => setSurvol(i)} onMouseLeave={() => setSurvol(null)}>
                {/* Zone de survol plus large que la barre. */}
                <rect x={cx - pas / 2} y={MARGE.haut} width={pas} height={H} fill="transparent" />
                {q.mesure && visibles.map((s, k) => {
                  const v = q[s.cle];
                  const y1 = y(base + v); const y0 = y(base);
                  base += v;
                  const h = Math.max(1, y0 - y1 - (k ? 2 : 0)); // 2 px de surface entre deux segments
                  const dernier = k === visibles.length - 1;
                  return (
                    <path key={s.cle} fill={s.couleur} d={dernier
                      ? `M${cx - larg / 2},${y1 + h} V${y1 + Math.min(4, h)} Q${cx - larg / 2},${y1} ${cx - larg / 2 + Math.min(4, larg / 2)},${y1} H${cx + larg / 2 - Math.min(4, larg / 2)} Q${cx + larg / 2},${y1} ${cx + larg / 2},${y1 + Math.min(4, h)} V${y1 + h} Z`
                      : `M${cx - larg / 2},${y1} h${larg} v${h} h${-larg} Z`} />
                  );
                })}
                {new Date(q.t).getHours() % 4 === 0 && <text x={cx} y={hauteur - 6} className="adm-axe" textAnchor="middle">{heure(q.t)}</text>}
              </g>
            );
          })}
        </svg>
      )}
      {p && (
        <div className="adm-bulle" style={{ left: Math.min(Math.max(MARGE.gauche + survol * pas - 70, 0), Math.max(0, largeur - 180)) }}>
          <div className="adm-bulle-t">{trd("{v1} (une heure)", { v1: jourHeure(p.t) })}</div>
          {p.mesure ? series.map((s) => (
            <div key={s.cle}><span className="adm-pastille" style={{ background: s.couleur }} /> {s.libelle} <b>{entier(p[s.cle] || 0)}</b></div>
          )) : <div className="adm-muet">{trd("Serveur arrêté : rien de mesuré")}</div>}
        </div>
      )}
    </div>
  );
}

/** Petite courbe d'une tuile : la tendance, sans axe. */
export function MiniCourbe({ points, cle, couleur = 'var(--serie-1)' }) {
  const [ref, largeur] = useLargeur();
  const h = 44;
  const vals = points.map((p) => (p.mesure ? p[cle] || 0 : null));
  const max = Math.max(1, ...vals.filter((v) => v != null));
  const x = (i) => (vals.length < 2 ? 0 : (i * (largeur - 2)) / (vals.length - 1)) + 1;
  const y = (v) => h - 3 - (v / max) * (h - 8);
  let d = ''; let ouvert = false;
  vals.forEach((v, i) => {
    if (v == null) { ouvert = false; return; }
    d += `${ouvert ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `; ouvert = true;
  });
  // Un seul point mesuré (serveur qui vient de démarrer) : un point plutôt qu'une ligne invisible.
  const seuls = vals.map((v, i) => ({ v, i })).filter(({ v, i }) => v != null && vals[i - 1] == null && vals[i + 1] == null);
  return (
    <div ref={ref} className="adm-mini" aria-hidden="true">
      {largeur > 0 && (
        <svg width={largeur} height={h}>
          <path d={d} fill="none" stroke={couleur} strokeWidth="1.5" strokeLinejoin="round" />
          {seuls.map(({ v, i }) => <circle key={i} cx={x(i)} cy={y(v)} r="2.5" fill={couleur} />)}
        </svg>
      )}
    </div>
  );
}

/** Liste à barres (comme « Top paths ») : un nom, une barre proportionnelle, une valeur. */
export function ListeBarres({ lignes, vide = trd("Rien pour l’instant."), couleur = 'var(--serie-1)' }) {
  const max = Math.max(1, ...lignes.map((l) => l.valeur));
  if (!lignes.length) return <div className="adm-muet adm-vide">{vide}</div>;
  return (
    <div className="adm-liste">
      {lignes.map((l) => (
        <div key={l.cle} className="adm-liste-ligne" title={l.detail || ''}>
          <span className="adm-liste-nom">{l.nom}</span>
          <span className="adm-liste-piste"><span style={{ width: `${(100 * l.valeur) / max}%`, background: couleur }} /></span>
          <span className="adm-liste-val">{compact(l.valeur)}{l.suffixe ? <span className="adm-muet"> {l.suffixe}</span> : null}</span>
        </div>
      ))}
    </div>
  );
}

/** Vue en tableau d'une série par heure (accessibilité, lecture exacte). */
export function TableauSerie({ points, colonnes, parJour = false }) {
  return (
    <div className="adm-tableau-defile">
      <table className="adm-tableau">
        <thead><tr><th>{parJour ? trd("Jour") : trd("Heure")}</th>{colonnes.map((c) => <th key={c.cle} className="num">{c.libelle}</th>)}</tr></thead>
        <tbody>
          {[...points].reverse().map((p) => (
            <tr key={p.t}>
              <td>{parJour ? jour(p.t) : jourHeure(p.t)}</td>
              {colonnes.map((c) => <td key={c.cle} className="num">{p.mesure ? (c.format || entier)(p[c.cle] || 0) : <span className="adm-muet">{trd("non mesuré")}</span>}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Une carte de graphique : titre, légende, menu (vue tableau), contenu. */
export function CarteGraphe({ titre, legende, tableau, children, actions }) {
  const [voirTableau, setVoirTableau] = useState(false);
  useEffect(() => { if (!tableau) setVoirTableau(false); }, [tableau]);
  return (
    <section className="adm-carte">
      <div className="adm-carte-tete">
        <h3>{titre}</h3>
        <div className="adm-carte-actions">
          {actions}
          {tableau && (
            <button type="button" className="adm-bouton-discret" onClick={() => setVoirTableau((v) => !v)} aria-pressed={voirTableau}>
              {voirTableau ? trd("Graphique") : trd("Tableau")}
            </button>
          )}
        </div>
      </div>
      {legende && !voirTableau && <div className="adm-legende">{legende}</div>}
      {voirTableau ? tableau : children}
    </section>
  );
}

export function Pastille({ couleur, libelle, valeur }) {
  return <span className="adm-legende-item"><span className="adm-pastille" style={{ background: couleur }} />{libelle}{valeur != null && <b>{valeur}</b>}</span>;
}
