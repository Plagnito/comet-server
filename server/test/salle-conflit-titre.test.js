// Le refus de réservation d'une salle (409) renvoyait le TITRE de l'événement qui
// l'occupe, quel qu'en soit le propriétaire. /rooms/:id/bookings le masque pourtant
// (« Occupé ») : en tentant de réserver la même salle à différents moments, n'importe
// quel compte lisait les titres des réunions des autres.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';

function compte(prefixe) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash) VALUES (?, ?, ?)")
    .run(email, prefixe, hashPassword('Comet-Salle-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const reserver = (u, salle, titre) => request(app).post('/api/calendar').set('Authorization', `Bearer ${u.token}`)
  .send({ title: titre, startsAt: '2031-03-04T10:00', endsAt: '2031-03-04T11:00', roomId: salle });

describe('conflit de salle', () => {
  it('ne révèle pas le titre de la réunion d’un autre', async () => {
    const salle = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Salle Privée')").run().lastInsertRowid);
    const direction = compte('direction'), curieux = compte('curieux');
    expect((await reserver(direction, salle, 'Plan social — confidentiel')).status).toBe(201);

    const r = await reserver(curieux, salle, 'Point hebdo');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain('Plan social');
    expect(r.body.conflict).toMatchObject({ title: 'Occupé', startsAt: '2031-03-04T10:00', endsAt: '2031-03-04T11:00' });
  });

  it('montre le titre à son propriétaire', async () => {
    const salle = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Salle Comet')").run().lastInsertRowid);
    const moi = compte('moi');
    expect((await reserver(moi, salle, 'Revue de sprint')).status).toBe(201);
    const r = await reserver(moi, salle, 'Doublon');
    expect(r.status).toBe(409);
    expect(r.body.conflict.title).toBe('Revue de sprint');
  });
});
