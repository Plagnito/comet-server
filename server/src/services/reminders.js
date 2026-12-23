import { db, SYSTEM_EMAIL } from '../db.js';
import { deliverMessage } from './mail.js';
import { invitationsARappeler, marquerRappel } from '../federation/agenda.js';
import { msDuMur, instantDe, occurrenceARappeler } from './agenda-occurrences.js';

function fmtWhen(startsAt, allDay) {
  const d = new Date(msDuMur(startsAt)); // l'heure au mur telle quelle : elle peut ne pas exister ici ce jour-là
  if (isNaN(d)) return startsAt;
  return d.toLocaleString('fr-FR', { timeZone: 'UTC', dateStyle: 'full', ...(allDay ? {} : { timeStyle: 'short' }) });
}
function humanDelay(mins) {
  if (mins >= 1440) return `${Math.round(mins / 1440)} jour(s)`;
  if (mins >= 60) return `${Math.round(mins / 60)} h`;
  return `${mins} min`;
}

/** Un an, en minutes. Au-delà, SQLite garde un nombre que Node refuse de relire. */
export const RAPPEL_MAX = 366 * 1440;

// Un passage : envoie les rappels dûs, marque-les comme envoyés (idempotent).
export function runReminderTick() {
  const sys = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
  if (!sys) return 0;
  const REPETE = "COALESCE(recurrence, '') IN ('daily', 'weekly', 'monthly')";
  const candidates = db.prepare(`SELECT * FROM events WHERE reminder_minutes BETWEEN 1 AND ${RAPPEL_MAX} AND reminder_sent = 0 AND NOT ${REPETE}`).all();
  const now = Date.now();
  const mark = db.prepare('UPDATE events SET reminder_sent = 1 WHERE id = ?');
  let sent = 0;
  /** Prévient l'organisateur et ceux qui ont accepté. `e` : l'événement, ou l'occurrence d'une série. */
  const prevenir = (e) => {
    const recipients = new Set([e.owner_id]);
    for (const r of db.prepare("SELECT user_id FROM event_invites WHERE event_id = ? AND status = 'accepted'").all(e.id)) recipients.add(r.user_id);
    try {
      deliverMessage({
        senderId: sys.id,
        to: [...recipients],
        // Événement chiffré : le serveur n'en connaît que l'heure ; le titre se lit dans l'agenda.
        subject: e.chiffre ? `Rappel : un événement à ${fmtWhen(e.starts_at, e.all_day)}` : `Rappel : ${e.title}`,
        body:
          (e.chiffre
            ? `Un événement de votre agenda commence dans ${humanDelay(e.reminder_minutes)}. Son titre est chiffré : ouvrez l'agenda pour le lire.\n\n`
            : `« ${e.title} » commence dans ${humanDelay(e.reminder_minutes)}.\n\n`) +
          `Quand : ${fmtWhen(e.starts_at, e.all_day)}\n` +
          (e.location ? `Où : ${e.location}\n` : '') +
          (e.description ? `\n${e.description}\n` : '') +
          `\n— Rappel automatique Crymios`,
        copyToSender: false,
      });
      sent++;
    } catch { /* destinataire invalide : on marque quand même */ }
  };
  // Une date absurde (au bout du calendrier) ne vaut que pour SON événement : les autres rappels partent.
  const instant = (e) => { try { return instantDe(e.starts_at, e.all_day ? null : e.fuseau); } catch { return NaN; } };
  for (const e of candidates) {
    const start = instant(e);
    if (isNaN(start)) { mark.run(e.id); continue; }
    const remindAt = start - e.reminder_minutes * 60000;
    if (now < remindAt) continue; // pas encore l'heure du rappel
    // Dû. On n'envoie que dans une fenêtre raisonnable (évite de spammer d'anciens événements
    // si le serveur a été éteint), mais on marque toujours comme traité.
    if (now <= start + 5 * 60000) prevenir(e);
    mark.run(e.id);
  }
  // Événements répétés : un rappel par occurrence, à son heure si elle a été déplacée.
  for (const e of db.prepare(`SELECT * FROM events WHERE reminder_minutes BETWEEN 1 AND ${RAPPEL_MAX} AND ${REPETE}`).all()) {
    const exceptions = {};
    for (const x of db.prepare('SELECT * FROM event_exceptions WHERE event_id = ?').all(e.id)) exceptions[x.occ_date] = { ...x, annulee: !!x.cancelled, debut: x.starts_at, fin: x.ends_at };
    let o = null;
    try {
      o = occurrenceARappeler({ debut: e.starts_at, fin: e.ends_at, repetition: e.recurrence, jusqua: e.recurrence_until }, exceptions,
        { rappel: e.reminder_minutes, fait: e.reminder_fait, fuseau: e.all_day ? null : e.fuseau, maintenant: now });
    } catch { /* date absurde */ }
    if (!o) continue;
    const x = o.exception || {};
    prevenir({ ...e, starts_at: o.debut, title: x.title ?? e.title, location: x.location ?? e.location, description: x.description ?? e.description });
    db.prepare('UPDATE events SET reminder_fait = ? WHERE id = ?').run(o.debut, e.id);
  }
  // Invitations acceptées d'autres serveurs : chacun a choisi son rappel, à l'heure de l'organisateur.
  for (const r of invitationsARappeler(now)) {
    try {
      const ailleurs = r.fuseau ? ` (heure de ${r.fuseau})` : '';
      deliverMessage({
        senderId: sys.id, to: [r.membreId], copyToSender: false,
        subject: `Rappel : un événement à ${fmtWhen(r.debut, r.jour)}${ailleurs}`,
        body: `Un événement de ${r.organisateur}, que vous avez accepté, commence dans ${humanDelay(r.rappel)}. Son titre est chiffré : ouvrez l'agenda pour le lire.\n\n`
          + `Quand : ${fmtWhen(r.debut, r.jour)}${ailleurs}\n\n— Rappel automatique Crymios`,
      });
      sent++;
    } catch { /* boîte pleine ou fermée : on marque quand même */ }
    marquerRappel(r);
  }
  return sent;
}

export function startReminderScheduler(intervalMs = 30000) {
  const t = setInterval(() => {
    try { runReminderTick(); } catch (e) { console.error('reminder tick failed:', e.message); }
  }, intervalMs);
  t.unref?.();
  return t;
}
