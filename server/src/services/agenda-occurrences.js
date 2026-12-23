// Occurrences d'un événement répété, et heures au mur (docs/agenda-entre-serveurs.md).
//
// Un horaire est une heure « au mur » (AAAA-MM-JJTHH:MM), sans fuseau. Toute l'arithmétique la traite
// comme de l'UTC : ainsi une série de 9 h reste à 9 h après un changement d'heure, quel que soit le
// fuseau de ce serveur.
const JOUR = 86_400_000;
const pad = (n) => String(n).padStart(2, '0');

/** Heure au mur → ms (comme si elle était en UTC). NaN si illisible. */
export function msDuMur(v) {
  const s = String(v || '').replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T00:00Z`);
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s) && s.includes('T')) { // un instant (agenda extérieur) : l'heure au mur d'ici
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? NaN : Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
  }
  return Date.parse(`${s}Z`);
}
/** Un jour « AAAA-MM-JJ » du calendrier. `Date.parse` ne suffit pas : il lit le 31 février comme le 3 mars. */
export function jourExiste(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

const INSTANT = /T.*(Z|[+-]\d{2}:?\d{2})$/;
const lisible = (v) => typeof v === 'string' && jourExiste(v.slice(0, 10)) && /^([T ]|$)/.test(v.slice(10)) && !Number.isNaN(msDuMur(v));
/**
 * Ce qui empêche d'enregistrer cet horaire : 'date_invalide', 'horaire_invalide' (la fin avant le
 * début), ou null. Une journée entière se compare au jour près, sa fin est comprise.
 */
export function defautHoraire(debut, fin, journee = false) {
  if (!lisible(debut) || !lisible(fin)) return 'date_invalide';
  if (journee) return fin.slice(0, 10) < debut.slice(0, 10) ? 'horaire_invalide' : null;
  // Deux instants se comparent entre eux : à l'heure d'ici, la nuit du changement d'heure les croiserait.
  const lire = INSTANT.test(debut) && INSTANT.test(fin) ? Date.parse : msDuMur;
  return lire(fin) < lire(debut) ? 'horaire_invalide' : null;
}
export const murDeMs = (t) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

// L'occurrence n, comptée depuis le début de la série. Un mois sans ce jour est sauté (null). NaN :
// au-delà de ce qu'une date sait écrire.
function occurrence(debut, repetition, n) {
  if (repetition !== 'monthly') return debut + n * (repetition === 'weekly' ? 7 : 1) * JOUR;
  const d = new Date(debut);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
  return Number.isNaN(t) || new Date(t).getUTCDate() === d.getUTCDate() ? t : null;
}

const OCCURRENCES_MAX = 500;

/**
 * Les occurrences d'une série qui touchent [de, a] (ms au mur ; ±Infinity admis). `exceptions` :
 * { 'AAAA-MM-JJ': { annulee, debut, fin, … } }. Rend [{ date, debut, fin, exception }].
 */
export function occurrencesDe({ debut, fin, repetition, jusqua }, exceptions, de, a) {
  const d0 = msDuMur(debut);
  const duree = msDuMur(fin) - d0;
  if (Number.isNaN(d0) || Number.isNaN(duree)) return [];
  if (!repetition) return d0 + duree >= de && d0 <= a ? [{ date: null, debut, fin, exception: null }] : [];
  const dernier = Math.min(a, jusqua ? msDuMur(`${String(jusqua).slice(0, 10)}T23:59`) : Infinity);
  const out = [];
  const duSerie = (date) => {
    if (!jourExiste(date)) return false;
    const j = (msDuMur(date) - msDuMur(murDeMs(d0).slice(0, 10))) / JOUR;
    if (!(j >= 0) || (jusqua && date > String(jusqua).slice(0, 10))) return false;
    return repetition === 'monthly' ? date.slice(8) === murDeMs(d0).slice(8, 10) : j % (repetition === 'weekly' ? 7 : 1) === 0;
  };
  // Une occurrence déplacée se cherche à sa nouvelle date, aussi loin soit-elle de l'ancienne.
  for (const [date, ex] of Object.entries(exceptions || {})) {
    if (ex.annulee || !ex.debut || !ex.fin || !duSerie(date)) continue; // restée d'une ancienne série : rien
    const [s, f] = [msDuMur(ex.debut), msDuMur(ex.fin)];
    if (f >= de && s <= a) out.push({ date, debut: ex.debut, fin: ex.fin, exception: ex });
  }
  const pas = repetition === 'monthly' ? 31 * JOUR : (repetition === 'weekly' ? 7 : 1) * JOUR;
  let n = Number.isFinite(de) ? Math.max(0, Math.floor((de - duree - d0) / pas)) : 0;
  for (let vues = 0; vues < OCCURRENCES_MAX; n += 1) {
    const t = occurrence(d0, repetition, n);
    if (t === null) continue;
    if (!(t <= dernier)) break; // NaN compris : sinon la boucle ne finit pas
    if (t + duree < de) continue;
    vues += 1;
    const date = murDeMs(t).slice(0, 10);
    const ex = exceptions?.[date];
    if (ex && (ex.annulee || (ex.debut && ex.fin))) continue;
    out.push({ date, debut: ex?.debut || murDeMs(t), fin: ex?.fin || murDeMs(t + duree), exception: ex || null });
  }
  return out;
}

const formats = new Map();
function format(fuseau) {
  if (!formats.has(fuseau)) {
    let f = null;
    try {
      f = new Intl.DateTimeFormat('en-CA', { timeZone: fuseau, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch { /* fuseau inconnu ici */ }
    if (formats.size > 1000) formats.clear();
    formats.set(fuseau, f);
  }
  return formats.get(fuseau);
}
export const fuseauConnu = (f) => typeof f === 'string' && f.length <= 64 && /^[A-Za-z0-9_+/-]+$/.test(f) && !!format(f);

function murDe(instant, f) {
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}
/**
 * L'instant (ms epoch) d'une heure au mur dans un fuseau ; sans fuseau connu, celui de ce serveur.
 * Même règle que l'appareil (client/src/agenda-distant.js) : heure doublée, la première ; heure
 * sautée, décalée d'autant que l'horloge.
 */
export function instantDe(mur, fuseau) {
  const m = msDuMur(mur);
  if (Number.isNaN(m)) return NaN;
  const f = fuseau ? format(fuseau) : null;
  if (!f) { const d = new Date(m); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()).getTime(); }
  const [avant, apres] = [m - JOUR, m + JOUR].map((t) => murDe(t, f) - t);
  const justes = [m - avant, m - apres].filter((t) => murDe(t, f) === m);
  return justes.length ? Math.min(...justes) : m - avant;
}
/** L'heure au mur d'ici, d'un instant. */
export const murIci = (t) => { const d = new Date(t); return murDeMs(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes())); };

/**
 * L'occurrence dont le rappel est dû maintenant, ou null. `fait` : le début de la dernière déjà
 * rappelée. Cinq minutes de grâce : un serveur qui redémarre ne rappelle pas ce qui est passé.
 */
export function occurrenceARappeler(serie, exceptions, { rappel, fait = null, fuseau = null, maintenant = Date.now() }) {
  const ici = msDuMur(murIci(maintenant));
  return occurrencesDe(serie, exceptions, ici - 2 * JOUR, ici + rappel * 60_000 + 2 * JOUR)
    .sort((x, y) => (x.debut < y.debut ? -1 : 1))
    .find((o) => {
      const debut = instantDe(o.debut, fuseau);
      return maintenant >= debut - rappel * 60_000 && maintenant <= debut + 5 * 60_000 && !(fait && o.debut <= fait);
    }) || null;
}
