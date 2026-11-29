// L'agent @ia d'un canal envoie les derniers messages du canal DÉCHIFFRÉS par le client.
// Avant : ces questions restaient en clair dans ai_jobs indéfiniment (et dans chaque
// sauvegarde), alors que l'interface promettait « le temps du traitement ». Ce fichier
// vérifie que le serveur n'en garde rien après le traitement.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';

const login = async (email) => (await request(app).post('/api/auth/login').send({ email, password: 'comet1234' })).body.token;
const setS = (k, v) => db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
const ligne = (id) => db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id);
const SECRET = 'Le code du coffre est 4417 — message chiffré du canal';

let admin, membre, cle;
beforeAll(async () => {
  db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'lea@comet.mail'").run();
  admin = await login('lea@comet.mail');
  membre = await login('marc@comet.mail');
  cle = (await request(app).post('/api/connector/key').set('Authorization', `Bearer ${admin}`)).body.key;
});
afterAll(() => {
  db.prepare("UPDATE users SET is_admin = 0 WHERE email = 'lea@comet.mail'").run();
  db.prepare('DELETE FROM ai_jobs').run();
  db.prepare('DELETE FROM connector_keys').run();
});
beforeEach(() => {
  db.prepare('DELETE FROM ai_jobs').run();
  const now = new Date().toISOString();
  setS('ai_enabled', '1'); setS('connector_last_seen', now); setS('connector_ai_seen', now); setS('connector_ai_ready', '1');
});

const demander = (body) => request(app).post('/api/assistant/ask').set('Authorization', `Bearer ${membre}`).send(body);
const repondre = async (id, answer) => {
  await request(app).get('/api/connector/ai/pending?ready=1').set('Authorization', `Bearer ${cle}`);
  return request(app).post('/api/connector/ai/answer').set('Authorization', `Bearer ${cle}`).send({ jobId: id, answer });
};

describe('agent @ia : rien ne reste sur le serveur après le traitement', () => {
  it('la question déchiffrée est effacée dès la réponse, la réponse dès sa lecture', async () => {
    const id = (await demander({ prompt: `Contexte : ${SECRET}`, contexteChiffre: true })).body.job.id;
    expect(ligne(id).prompt).toContain(SECRET);           // en transit : nécessaire au connecteur

    expect((await repondre(id, `Résumé : ${SECRET}`)).status).toBe(200);
    expect(ligne(id).prompt).toBe('');                    // la question n'existe plus

    const lu = await request(app).get(`/api/assistant/job/${id}`).set('Authorization', `Bearer ${membre}`);
    expect(lu.body.job.answer).toContain(SECRET);         // remise une fois au demandeur
    expect(ligne(id).answer).toBeNull();                  // puis effacée
  });

  it('une réponse jamais lue est effacée au plus tard une heure après', async () => {
    const id = (await demander({ prompt: `Contexte : ${SECRET}`, contexteChiffre: true })).body.job.id;
    await repondre(id, `Résumé : ${SECRET}`);
    db.prepare("UPDATE ai_jobs SET answered_at = datetime('now', '-2 hours') WHERE id = ?").run(id);
    await request(app).get('/api/assistant/history').set('Authorization', `Bearer ${membre}`); // déclenche le balayage
    expect(ligne(id)).toMatchObject({ prompt: '', answer: null });
  });

  it('les travaux de l’agent n’apparaissent pas dans l’historique de l’assistant', async () => {
    await demander({ prompt: `Contexte : ${SECRET}`, contexteChiffre: true });
    await demander({ prompt: 'Question ordinaire' });
    const h = await request(app).get('/api/assistant/history').set('Authorization', `Bearer ${membre}`);
    expect(h.body.jobs.map((j) => j.prompt)).toEqual(['Question ordinaire']);
  });

  it('une question ordinaire (sans contexte chiffré) garde son historique', async () => {
    const id = (await demander({ prompt: 'Combien de jours en novembre ?' })).body.job.id;
    await repondre(id, '30');
    await request(app).get(`/api/assistant/job/${id}`).set('Authorization', `Bearer ${membre}`);
    expect(ligne(id)).toMatchObject({ prompt: 'Combien de jours en novembre ?', answer: '30' });
  });
});
