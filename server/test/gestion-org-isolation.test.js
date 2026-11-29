// F-7012D7 : isolation inter-organisations des entrées de temps et agrégats.
// Comptes de démo et base SQLite jetable du setup Vitest, aucun service externe.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';

const auth = (token) => ({ Authorization: 'Bearer ' + token });
let aToken, bToken, aId, projectA, projectB, legacyId;

beforeAll(async () => {
  db.prepare("UPDATE users SET org_id = 8101, org_name = 'Org A', org_role = 'manager' WHERE email = 'lea@comet.mail'").run();
  db.prepare("UPDATE users SET org_id = 8102, org_name = 'Org B', org_role = 'manager' WHERE email = 'sophie@comet.mail'").run();
  aId = db.prepare("SELECT id FROM users WHERE email = 'lea@comet.mail'").get().id;
  const a = await request(app).post('/api/auth/login').send({ email: 'lea@comet.mail', password: 'comet1234' });
  const b = await request(app).post('/api/auth/login').send({ email: 'sophie@comet.mail', password: 'comet1234' });
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  aToken = a.body.token; bToken = b.body.token;
  const pa = await request(app).post('/api/gestion/projects').set(auth(aToken)).send({ name: 'Projet autorisé A' });
  const pb = await request(app).post('/api/gestion/projects').set(auth(bToken)).send({ name: 'Projet confidentiel B' });
  expect(pa.status).toBe(201); expect(pb.status).toBe(201);
  projectA = pa.body.project.id; projectB = pb.body.project.id;
});

describe('F-7012D7 — temps cloisonné par organisation', () => {
  it('refuse le projet étranger sans écrire d’entrée', async () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ?').get(aId).n;
    const r = await request(app).post('/api/gestion/time').set(auth(aToken))
      .send({ projectId: projectB, label: 'Tentative isolée', minutes: 1 });
    expect(r.status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE user_id = ?').get(aId).n).toBe(before);
  });

  it('accepte le projet de sa propre organisation et les entrées sans projet', async () => {
    const own = await request(app).post('/api/gestion/time').set(auth(aToken))
      .send({ projectId: projectA, label: 'Travail normal', minutes: 15 });
    const free = await request(app).post('/api/gestion/time').set(auth(aToken))
      .send({ label: 'Sans projet', minutes: 5 });
    expect(own.status).toBe(201); expect(free.status).toBe(201);
    expect(db.prepare('SELECT project_id FROM time_entries WHERE id = ?').get(own.body.id).project_id).toBe(projectA);
    expect(db.prepare('SELECT project_id FROM time_entries WHERE id = ?').get(free.body.id).project_id).toBeNull();
  });

  it('masque les données étrangères héritées dans /time et /reports', async () => {
    // Ancienne ligne invalide : on teste sa lecture sans modifier le projet B.
    const info = db.prepare("INSERT INTO time_entries (user_id, project_id, label, minutes, day) VALUES (?, ?, ?, 7, date('now'))")
      .run(aId, projectB, 'Entrée historique');
    legacyId = Number(info.lastInsertRowid);
    const r = await request(app).get('/api/gestion/time').set(auth(aToken));
    expect(r.status).toBe(200);
    const legacy = r.body.entries.find((e) => e.id === legacyId);
    expect(legacy).toBeTruthy();
    expect(legacy.projectId).toBeNull();
    expect(JSON.stringify(r.body.byProject)).not.toContain('Projet confidentiel B');
    expect(JSON.stringify(r.body.byProject)).toContain('Projet autorisé A');

    const report = await request(app).get('/api/gestion/reports').set(auth(aToken));
    expect(report.status).toBe(200);
    expect(JSON.stringify(report.body.timeByProject)).not.toContain('Projet confidentiel B');
  });

  it('refuse les identifiants invalides sans casser les entrées sans projet', async () => {
    for (const projectId of [-1, 'not-a-number', 0, 1.5]) {
      const r = await request(app).post('/api/gestion/time').set(auth(aToken)).send({ projectId, minutes: 1 });
      expect(r.status).toBe(404);
    }
  });
});
