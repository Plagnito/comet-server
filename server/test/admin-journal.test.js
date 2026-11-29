// Console d'administration : les actions qui changent les droits ou suppriment un compte
// laissent une trace, et une boîte ou un compte système ne peut pas devenir administrateur.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

let admin;
const nouveau = (extra = {}) => {
  const email = `cible-${randomUUID().slice(0, 8)}@comet.mail`;
  const cols = { is_box: 0, is_system: 0, ...extra };
  const id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, is_box, is_system) VALUES (?, ?, ?, ?, ?)')
    .run(email, 'Cible', hashPassword('Comet-Cible-Solide-42!'), cols.is_box, cols.is_system).lastInsertRowid);
  return { id, email };
};
const patch = (id, body) => request(app).patch(`/api/admin/users/${id}`).set('Authorization', `Bearer ${admin}`).send(body);

beforeAll(async () => {
  db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'lea@comet.mail'").run();
  admin = (await request(app).post('/api/auth/login').send({ email: 'lea@comet.mail', password: 'comet1234' })).body.token;
});
afterAll(() => { db.prepare("UPDATE users SET is_admin = 0 WHERE email = 'lea@comet.mail'").run(); });

describe('journal des actions d’administration', () => {
  it('trace l’octroi et le retrait des droits, puis la suppression', async () => {
    const c = nouveau();
    expect((await patch(c.id, { isAdmin: true })).status).toBe(200);
    expect((await patch(c.id, { isAdmin: false })).status).toBe(200);
    expect((await request(app).delete(`/api/admin/users/${c.id}`).set('Authorization', `Bearer ${admin}`)).status).toBe(200);
    const j = (await request(app).get('/api/admin/journal').set('Authorization', `Bearer ${admin}`)).body.entrees
      .filter((e) => e.cible === c.email).map((e) => [e.action, e.acteur]);
    expect(j).toEqual([
      ['compte:supprimer', 'lea@comet.mail'], ['admin:retirer', 'lea@comet.mail'], ['admin:accorder', 'lea@comet.mail'],
    ]);
  });

  it('une requête sans changement réel ne pollue pas le journal', async () => {
    const c = nouveau();
    await patch(c.id, { isAdmin: false });
    const n = db.prepare('SELECT COUNT(*) AS n FROM admin_journal WHERE cible = ?').get(c.email).n;
    expect(n).toBe(0);
  });

  it('le journal est réservé aux administrateurs', async () => {
    const membre = (await request(app).post('/api/auth/login').send({ email: 'marc@comet.mail', password: 'comet1234' })).body.token;
    expect((await request(app).get('/api/admin/journal').set('Authorization', `Bearer ${membre}`)).status).toBe(403);
  });
});

describe('qui peut être administrateur', () => {
  it.each([['une boîte', { is_box: 1 }], ['un compte système', { is_system: 1 }]])('refuse %s', async (_, extra) => {
    const c = nouveau(extra);
    const r = await patch(c.id, { isAdmin: true });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('admin_interdit');
    expect(db.prepare('SELECT is_admin FROM users WHERE id = ?').get(c.id).is_admin).toBe(0);
  });
});
