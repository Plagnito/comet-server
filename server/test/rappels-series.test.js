// Rappels des événements répétés : un par occurrence, et non pour la seule première date.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import '../src/server.js';
import { db } from '../src/db.js';
import { runReminderTick } from '../src/services/reminders.js';

const mur = (t) => new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short' }).format(t).replace(' ', 'T');
const JOUR = 86_400_000;
const lea = db.prepare("SELECT * FROM users WHERE email LIKE 'lea@%'").get();
const marc = db.prepare("SELECT * FROM users WHERE email LIKE 'marc@%'").get();
const MIDI = new Date(2027, 1, 10, 12, 0).getTime(); // loin de minuit et d'un changement d'heure
const passer = (t) => { vi.setSystemTime(t); runReminderTick(); };
const recus = (u) => db.prepare("SELECT m.subject FROM messages m JOIN recipients r ON r.message_id = m.id WHERE r.user_id = ? AND m.subject LIKE 'Rappel : Série%' ORDER BY m.id").all(u.id).map((x) => x.subject.slice(9));

function creer(plus = {}) {
  const e = { title: 'Série', starts_at: mur(MIDI), ends_at: mur(MIDI + 1800_000), reminder_minutes: 10, recurrence: 'daily', recurrence_until: null, fuseau: null, ...plus };
  const { lastInsertRowid: id } = db.prepare(`INSERT INTO events (owner_id, title, starts_at, ends_at, reminder_minutes, recurrence, recurrence_until, fuseau) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(lea.id, e.title, e.starts_at, e.ends_at, e.reminder_minutes, e.recurrence, e.recurrence_until, e.fuseau);
  return Number(id);
}
const exception = (id, date, x) => db.prepare('INSERT INTO event_exceptions (event_id, occ_date, cancelled, title, starts_at, ends_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, date, x.annulee ? 1 : 0, x.titre ?? null, x.debut ?? null, x.fin ?? null);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); db.exec("DELETE FROM events; DELETE FROM messages WHERE subject LIKE 'Rappel : %'"); });
afterEach(() => { vi.useRealTimers(); });

describe('rappels d’une série', () => {
  it('chaque jour, une seule fois, à l’organisateur et à qui a accepté', () => {
    const id = creer();
    db.prepare("INSERT INTO event_invites (event_id, user_id, status) VALUES (?, ?, 'accepted')").run(id, marc.id);
    for (let j = 0; j < 3; j += 1) {
      passer(MIDI + j * JOUR - 11 * 60_000); expect(recus(lea)).toHaveLength(j);
      for (const m of [-10, -9, 0, 4]) passer(MIDI + j * JOUR + m * 60_000);
      expect(recus(lea)).toHaveLength(j + 1);
    }
    expect(recus(marc)).toHaveLength(3);
  });
  it('annulée : rien ; déplacée : à sa nouvelle heure, avec son titre', () => {
    const id = creer();
    exception(id, mur(MIDI + JOUR).slice(0, 10), { annulee: true });
    exception(id, mur(MIDI + 2 * JOUR).slice(0, 10), { titre: 'Série déplacée', debut: mur(MIDI + 2 * JOUR + 3600_000), fin: mur(MIDI + 2 * JOUR + 5400_000) });
    passer(MIDI + JOUR - 60_000); passer(MIDI + 2 * JOUR - 60_000);
    expect(recus(lea)).toEqual([]);
    passer(MIDI + 2 * JOUR + 55 * 60_000);
    expect(recus(lea)).toEqual(['Série déplacée']);
  });
  it('finie, ou manquée pendant un arrêt : rien', () => {
    creer({ recurrence_until: mur(MIDI + JOUR).slice(0, 10) });
    passer(MIDI + 6 * 60_000); passer(MIDI + 2 * JOUR - 60_000);
    expect(recus(lea)).toEqual([]);
  });
  it('une série déjà rappelée une fois par l’ancienne version repart à la prochaine date', () => {
    const id = creer();
    db.prepare('UPDATE events SET reminder_sent = 1 WHERE id = ?').run(id);
    passer(MIDI + 5 * JOUR - 60_000);
    expect(recus(lea)).toHaveLength(1);
  });
  it('à l’heure de l’organisateur, même si le serveur vit ailleurs ; un événement simple aussi, une fois', () => {
    const tokyo = (t) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' }).format(t).replace(' ', 'T');
    for (const recurrence of ['daily', null]) creer({ recurrence, fuseau: 'Asia/Tokyo', starts_at: tokyo(MIDI), ends_at: tokyo(MIDI + 1800_000) });
    passer(MIDI - 11 * 60_000); expect(recus(lea)).toHaveLength(0);
    passer(MIDI - 9 * 60_000); passer(MIDI - 8 * 60_000);
    expect(recus(lea)).toHaveLength(2);
  });
});
