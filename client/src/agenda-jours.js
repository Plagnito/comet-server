// Jours et heures de l'écran Agenda : sur quels jours paraît un événement, et ce que deviennent sa
// fin et sa durée quand on le modifie. Sans React ni réseau. Tout est en heures au mur, comme les
// horaires eux-mêmes (docs/agenda-entre-serveurs.md) : ni fuseau, ni changement d'heure ici.
import { tr, locale } from './i18n.js';

const JOUR_MS = 86400000;
const JOUR = /^(\d{4})-(\d{2})-(\d{2})$/;
const HEURE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Minuit de ce jour en ms (lu comme de l'UTC) ; NaN si ce jour n'existe pas. V8 lirait le 31 février comme le 3 mars. */
function msDuJour(jour) {
  const m = JOUR.exec(String(jour ?? ''));
  if (!m) return NaN;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return new Date(t).toISOString().slice(0, 10) === m[0] ? t : NaN;
}
export const jourExiste = (jour) => !Number.isNaN(msDuJour(jour));
const enJour = (ms) => new Date(ms).toISOString().slice(0, 10);
const jourDe = (mur) => String(mur ?? '').slice(0, 10);
const heureDe = (mur) => String(mur ?? '').slice(11, 16);

// ── Sur quels jours ──────────────────────────────────────────────────────────
/**
 * Le dernier jour que couvre un événement. Une fin à minuit pile ne compte pas pour le jour qui
 * commence. Une journée entière, elle, finit le jour écrit, compris : c'est ainsi qu'elle est importée
 * (sans fin, sa fin est son début) et que le serveur la répète (« 2026-09-12 » devient « 2026-09-12T00:00 »).
 */
export function dernierJour(ev) {
  const debut = jourDe(ev.startsAt); const fin = jourDe(ev.endsAt);
  if (!(fin > debut) || !jourExiste(fin)) return debut;
  return !ev.allDay && heureDe(ev.endsAt) === '00:00' ? enJour(msDuJour(fin) - JOUR_MS) : fin;
}

/**
 * Les événements par jour, entre `premier` et `dernier` compris : { jour: [{ ev, suite }] }. `suite` :
 * l'événement a commencé un jour précédent. Dans un jour, ce qui dure depuis avant vient d'abord.
 */
export function parJour(evenements, premier, dernier) {
  const jours = {};
  for (const ev of evenements) {
    const debut = jourDe(ev.startsAt); const fin = dernierJour(ev);
    const a = msDuJour(fin < dernier ? fin : dernier);
    for (let t = msDuJour(debut > premier ? debut : premier); t <= a; t += JOUR_MS) {
      const jour = enJour(t);
      (jours[jour] ||= []).push({ ev, suite: jour !== debut });
    }
  }
  for (const liste of Object.values(jours)) liste.sort((x, y) => String(x.ev.startsAt).localeCompare(String(y.ev.startsAt)));
  return jours;
}

/** Ce qui précède le titre dans une case : l'heure le premier jour, une flèche les suivants. */
export const reperes = ({ ev, suite }) => (suite ? '→ ' : ev.allDay || !heureDe(ev.startsAt) ? '' : `${heureDe(ev.startsAt)} `);

const ecrire = (jour, court) => new Date(`${jour}T12:00`).toLocaleDateString(locale(), { weekday: court ? 'short' : 'long', day: 'numeric', month: court ? 'short' : 'long' });
export const jourLisible = (mur, court = false) => ecrire(jourDe(mur), court);
/** « 09:00–10:00 », ou « 22:00 – mar. 4 août, 06:00 » si la fin est un autre jour. */
export const heures = (a, b) => (jourDe(a) === jourDe(b) ? `${heureDe(a)}–${heureDe(b)}` : `${heureDe(a)} – ${ecrire(jourDe(b), true)}, ${heureDe(b)}`);
/** L'horaire d'un événement, en toutes lettres. */
export function quand(ev) {
  if (!ev.allDay) return `${jourLisible(ev.startsAt)} · ${heures(ev.startsAt, ev.endsAt)}`;
  const fin = dernierJour(ev);
  return `${jourLisible(ev.startsAt)}${fin === jourDe(ev.startsAt) ? '' : ` – ${ecrire(fin)}`} · ${tr("toute la journée")}`;
}

// ── Dans le formulaire ───────────────────────────────────────────────────────
// Il porte `date`, `start`, `dateFin`, `end`, et `journee` pour une journée entière (`start` et `end`
// y gardent l'écriture d'origine, sans être montrés).
/** Les champs d'horaire du formulaire, pour un événement qu'on ouvre. */
export function champsHoraire(ev) {
  const journee = !!ev.allDay;
  const debut = jourDe(ev.startsAt);
  return {
    journee, date: debut, dateFin: jourDe(ev.endsAt) || debut,
    start: heureDe(ev.startsAt) || (journee ? '' : '09:00'), end: heureDe(ev.endsAt) || (journee ? '' : '10:00'),
  };
}
const ecrit = (jour, heure) => (heure ? `${jour}T${heure}` : jour);
/** L'horaire que dit le formulaire, tel qu'il s'enregistre. Une journée entière reste écrite en dates. */
export const horaireDe = (f) => ({ debut: ecrit(f.date, f.start), fin: ecrit(f.dateFin || f.date, f.end) });
export const memeHoraire = (a, b) => ['date', 'start', 'dateFin', 'end'].every((k) => (a[k] || '') === (b[k] || ''));

const instant = (f, jour, heure) => {
  if (f.journee) return msDuJour(jour);
  return HEURE.test(heure || '') ? msDuJour(jour) + (Number(heure.slice(0, 2)) * 60 + Number(heure.slice(3))) * 60000 : NaN;
};
const duree = (f) => instant(f, f.dateFin || f.date, f.end) - instant(f, f.date, f.start);

/** Ce qui ne va pas dans l'horaire du formulaire : une phrase, ou '' s'il peut s'enregistrer. */
export function defautHoraire(f) {
  const d = duree(f);
  if (Number.isNaN(d)) return tr("L’horaire n’est pas complet : indiquez une date et une heure de début et de fin.");
  return d < 0 ? tr("L’horaire n’est pas valable : la fin doit suivre le début.") : '';
}

/**
 * Le début change (`champs` : `date` ou `start`) : la fin le suit, la durée reste. Un champ de date
 * passe par le vide pendant la frappe : la durée d'avant est gardée de côté (`duree`) jusqu'à ce que le
 * début soit complet. Une fin déjà avant le début n'est pas une durée : elle ne bouge pas.
 */
export function changerDebut(form, champs) {
  const actuelle = duree(form);
  const d = Number.isNaN(actuelle) ? form.duree ?? null : actuelle;
  const suivant = { ...form, dateFin: form.dateFin || form.date, ...champs, duree: d };
  const t = instant(suivant, suivant.date, suivant.start) + d;
  if (d === null || d < 0 || Number.isNaN(t)) return suivant;
  const fin = new Date(t).toISOString();
  if (!jourExiste(fin.slice(0, 10))) return suivant; // au-delà de l'an 9999
  return { ...suivant, dateFin: fin.slice(0, 10), end: form.journee ? form.end : fin.slice(11, 16) };
}
/** La fin change (`dateFin` ou `end`) : elle seule. */
export const changerFin = (form, champs) => ({ ...form, dateFin: form.dateFin || form.date, ...champs, duree: null });
