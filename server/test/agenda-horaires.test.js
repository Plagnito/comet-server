// Horaires de l'agenda : ce que le serveur refuse d'enregistrer (la fin avant le début, un jour qui
// n'existe pas), et ce qu'il doit laisser passer (anciens événements, journées entières, instants).
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { defautHoraire, jourExiste, occurrencesDe } from '../src/services/agenda-occurrences.js';

let lea;
const http = (m, chemin, corps) => request(app)[m](`/api/calendar${chemin}`).set({ Authorization: `Bearer ${signToken(lea)}` }).send(corps);
const inserer = (debut, fin, plus = {}) => Number(db.prepare('INSERT INTO events (owner_id, title, starts_at, ends_at, all_day, recurrence) VALUES (?, ?, ?, ?, ?, ?)')
  .run(lea.id, 'Ancien', debut, fin, plus.journee ? 1 : 0, plus.repetition || null).lastInsertRowid);
const garde = (id) => ({ ...db.prepare('SELECT title, starts_at, ends_at FROM events WHERE id = ?').get(id) });
beforeAll(() => { lea = db.prepare("SELECT * FROM users WHERE email LIKE 'lea@%' AND distant_domaine IS NULL").get(); });
beforeEach(() => { db.exec('DELETE FROM events'); });

describe('règle', () => {
  it('un jour qui n’existe pas n’est pas un jour', () => {
    expect(['2026-02-31', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026-2-3', '', null].filter(jourExiste)).toEqual([]);
    expect(['2026-02-28', '2028-02-29', '2026-12-31'].every(jourExiste)).toBe(true);
  });
  it('les écritures déjà en service sont comprises', () => {
    for (const [d, f, journee] of [
      ['2026-10-19T09:00', '2026-10-19T10:00'], ['2026-10-19T09:00', '2026-10-19T09:00'], ['2026-10-19 09:00:00', '2026-10-20 08:00'],
      ['2026-10-19T09:00:00.000Z', '2026-10-19T10:00:00.000Z'], ['2026-10-19T23:00:00+02:00', '2026-10-19T22:00:00Z'],
      ['2026-10-25T00:30:00Z', '2026-10-25T01:15:00Z'], // la nuit du passage à l'heure d'hiver
      ['2026-10-19', '2026-10-19', true], ['2026-10-19', '2026-10-21', true], ['2026-10-19T09:00', '2026-10-19', true],
    ]) expect(defautHoraire(d, f, journee), `${d} ${f}`).toBe(null);
  });
  it('une exception posée au 31 février n’ajoute rien à la série', () => {
    const ex = { '2026-02-31': { annulee: false, debut: '2026-03-20T09:00', fin: '2026-03-20T10:00' } };
    const o = occurrencesDe({ debut: '2026-01-01T09:00', fin: '2026-01-01T10:00', repetition: 'daily' }, ex, Date.UTC(2026, 2, 20), Date.UTC(2026, 2, 20, 23));
    expect(o.map((x) => x.date)).toEqual(['2026-03-20']);
  });
});

describe('créer', () => {
  it('refuse la fin avant le début, et un jour qui n’existe pas', async () => {
    const creer = (startsAt, endsAt, plus) => http('post', '/', { title: 'x', startsAt, endsAt, ...plus });
    for (const [d, f, code, plus] of [
      ['2027-03-10T09:00', '2027-03-10T08:00', 'horaire_invalide'], ['2027-03-10', '2027-03-09', 'horaire_invalide', { allDay: true }],
      ['2027-02-31T09:00', '2027-03-10T08:00', 'date_invalide'], ['2027-03-10T', '2027-03-10T08:00', 'date_invalide'],
      ['2027-03-10T09:00', '2027-03-10T10:00', 'date_invalide', { recurrence: 'daily', recurrenceUntil: '2027-04-31' }],
    ]) {
      const r = await creer(d, f, plus);
      expect([r.status, r.body.code], `${d} ${f}`).toEqual([400, code]);
      expect(r.body.error).toBeTruthy();
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(0);
    expect((await creer('2027-03-10T22:00', '2027-03-12T06:00')).status).toBe(201);
    expect((await creer('2027-03-10', '2027-03-12', { allDay: true })).status).toBe(201);
  });
});

describe('modifier', () => {
  it('l’horaire se juge avec ce que l’événement a déjà', async () => {
    const id = inserer('2027-03-10T09:00', '2027-03-10T10:00');
    expect((await http('patch', `/${id}`, { startsAt: '2027-03-10T11:00' })).body.code).toBe('horaire_invalide');
    expect((await http('patch', `/${id}`, { endsAt: '2027-03-09T10:00' })).body.code).toBe('horaire_invalide');
    expect((await http('patch', `/${id}`, { startsAt: null })).body.code).toBe('date_invalide');
    expect((await http('patch', `/${id}`, { recurrence: 'daily', recurrenceUntil: '2027-02-30' })).body.code).toBe('date_invalide');
    expect(garde(id)).toEqual({ title: 'Ancien', starts_at: '2027-03-10T09:00', ends_at: '2027-03-10T10:00' });
    expect((await http('patch', `/${id}`, { endsAt: '2027-03-11T07:00' })).status).toBe(200);
  });
  it('un ancien événement mal formé reste modifiable, même par une application qui renvoie tout', async () => {
    const id = inserer('2027-03-10 09:00', '2027-03-10T08:00');
    expect((await http('patch', `/${id}`, { title: 'Bis' })).status).toBe(200);
    expect((await http('patch', `/${id}`, { title: 'Ter', startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T08:00' })).status).toBe(200);
    expect(garde(id).title).toBe('Ter');
    expect((await http('patch', `/${id}`, { endsAt: '2027-03-10T07:00' })).status).toBe(400);
    expect((await http('patch', `/${id}`, { endsAt: '2027-03-10T10:00' })).status).toBe(200);
  });
  it('une seule occurrence : même règle, et la date doit exister', async () => {
    const id = inserer('2027-01-01T09:00', '2027-01-01T10:00', { repetition: 'daily' });
    const occ = (corps) => http('post', `/${id}/exception`, corps);
    expect((await occ({ date: '2027-02-31', cancelled: true })).status).toBe(400);
    expect((await occ({ date: '2027-02-10', startsAt: '2027-02-10T09:00', endsAt: '2027-02-10T08:00' })).body.code).toBe('horaire_invalide');
    expect((await occ({ date: '2027-02-10', startsAt: '2027-02-10T11:00' })).body.code).toBe('horaire_invalide'); // la série finit à 10 h
    expect(db.prepare('SELECT COUNT(*) AS n FROM event_exceptions').get().n).toBe(0);
    expect((await occ({ date: '2027-02-10', startsAt: '2027-02-10T08:00' })).status).toBe(200);
    expect((await occ({ date: '2027-02-10', startsAt: '2027-02-10T22:00', endsAt: '2027-02-11T06:00' })).status).toBe(200);
    expect((await occ({ date: '2027-02-10', cancelled: true })).status).toBe(200);
  });
});
