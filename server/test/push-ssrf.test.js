// Web Push et SSRF, avec un serveur CONFIGURÉ (clés VAPID de test, sans valeur ailleurs).
//
// L'endpoint d'un abonnement vient du navigateur, donc de n'importe quel compte, et c'est
// le serveur qui y envoie un POST à chaque courrier reçu. Ce fichier vérifie qu'aucune
// requête ne part vers autre chose qu'un service de push, y compris pour un abonnement
// enregistré AVANT la garde (base existante).
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

vi.hoisted(() => {
  process.env.COMET_VAPID_PUBLIC = 'BNm2V74YPX-whu7ezVx8ZWXtqxVeOIlvJkDcc2n3T0WoUzORURvWF0KbMjGJBGg6i2Q4ZwFCMX8f0GQ_NqRxPmA';
  process.env.COMET_VAPID_PRIVATE = 'q3Rd3gJaL62W86ZBagyII2SGtwQ3lGoRwB_JvF19Qxc';
});

const { default: webpush } = await import('web-push');
const { db } = await import('../src/db.js');
const { isConfigured, pushToUser, newMailPayload, subscribe } = await import('../src/services/push.js');

let userId; let envoi;
beforeAll(() => {
  userId = db.prepare('SELECT id FROM users WHERE email = ?').get('marc@comet.mail').id;
  envoi = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201 });
});
afterAll(() => envoi.mockRestore());

describe('Web Push configuré : aucun POST hors des services de push', () => {
  it('le module est bien configuré dans ce fichier', () => {
    expect(isConfigured()).toBe(true);
  });

  it('un abonnement ancien visant le réseau interne est purgé, et rien ne lui est envoyé', async () => {
    db.prepare('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)')
      .run(userId, 'https://192.168.1.1/admin', 'k', 'a');
    expect(subscribe(userId, { endpoint: 'https://fcm.googleapis.com/fcm/send/vrai', keys: { p256dh: 'k', auth: 'a' } }).ok).toBe(true);
    envoi.mockClear();

    const r = await pushToUser(userId, newMailPayload('new'));

    expect(r).toEqual({ sent: 1, dropped: 1 });
    const cibles = envoi.mock.calls.map(([sub]) => sub.endpoint);
    expect(cibles).toEqual(['https://fcm.googleapis.com/fcm/send/vrai']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = 'https://192.168.1.1/admin'").get().n).toBe(0);
  });

  it('une adresse interne ne peut pas être enregistrée par l’API', async () => {
    const { default: request } = await import('supertest');
    const { app } = await import('../src/server.js');
    const token = (await request(app).post('/api/auth/login').send({ email: 'marc@comet.mail', password: 'comet1234' })).body.token;
    const r = await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${token}`)
      .send({ subscription: { endpoint: 'https://127.0.0.1:8443/x', keys: { p256dh: 'k', auth: 'a' } } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('push_endpoint_refuse');
  });
});
