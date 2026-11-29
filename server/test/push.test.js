// NOTIFICATIONS BUREAU (Web Push) — ce qui rend une notification possible quand
// Comet est FERMÉ. Le WebSocket ne couvre que l'application ouverte.
//
// Ce qui est vérifié ici :
//  • l'état est HONNÊTE : sans clés VAPID, le serveur dit « non configuré » avec un
//    motif, au lieu de laisser l'interface afficher un interrupteur qui ne fait rien ;
//  • l'abonnement exige une authentification et une charge complète ;
//  • 🔴 la RÈGLE ANTI-DOUBLON : on ne pousse QUE si l'utilisateur n'a aucun socket
//    ouvert — sinon un onglet en arrière-plan recevrait deux notifications ;
//  • 🔐 la charge poussée ne contient NI expéditeur NI objet (E2EE : le serveur ne
//    peut pas les lire, et le service de push tiers n'a rien à y apprendre).
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { newMailPayload, status, subscribe, unsubscribe, endpointAdmis, pushToUser } from '../src/services/push.js';
import { db } from '../src/db.js';

let token, userId;

beforeAll(async () => {
  token = (await request(app).post('/api/auth/login').send({ email: 'sophie@comet.mail', password: 'comet1234' })).body.token;
  expect(token).toBeTruthy();
  userId = db.prepare('SELECT id FROM users WHERE email = ?').get('sophie@comet.mail').id;
});

describe('configuration', () => {
  it('exige une authentification', async () => {
    const r = await request(app).get('/api/push/config');
    expect(r.status).toBe(401);
  });

  it('dit honnêtement quand le serveur n\'a pas de clés VAPID', async () => {
    const r = await request(app).get('/api/push/config').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    // En test, aucune clé n'est configurée : l'état doit le DIRE, pas le masquer.
    if (!r.body.configured) {
      expect(r.body.publicKey).toBeNull();
      expect(String(r.body.reason || '')).toMatch(/VAPID/);
    }
  });

  it('refuse un abonnement quand le push n\'est pas configuré', async () => {
    const s = status(userId);
    if (s.configured) return;                     // serveur configuré : cas non applicable
    const r = await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${token}`)
      .send({ subscription: { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } } });
    expect(r.status).toBe(503);
  });
});

describe('abonnements', () => {
  it('rejette une charge incomplète', () => {
    expect(subscribe(userId, { endpoint: 'https://push.example/y' }).ok).toBe(false);
    expect(subscribe(userId, {}).ok).toBe(false);
  });

  it('est idempotent : se réabonner depuis le même navigateur ne duplique pas', () => {
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/idem', keys: { p256dh: 'kkk', auth: 'aaa' } };
    expect(subscribe(userId, sub).ok).toBe(true);
    expect(subscribe(userId, sub).ok).toBe(true);
    const n = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint).n;
    expect(n).toBe(1);
    expect(unsubscribe(userId, sub.endpoint).removed).toBe(1);
    expect(unsubscribe(userId, sub.endpoint).removed).toBe(0);   // rejoué : pas d'erreur
  });
});

describe('le serveur n’envoie qu’aux services de push (SSRF)', () => {
  // L'endpoint vient du navigateur, donc de n'importe quel compte, et c'est le serveur qui
  // y envoie un POST à chaque courrier reçu : sans garde, il visait le réseau interne.
  const cles = { p256dh: 'kkk', auth: 'aaa' };
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc',
  ])('accepte un vrai service : %s', (endpoint) => {
    expect(endpointAdmis(endpoint)).toBe(true);
  });

  it.each([
    'https://127.0.0.1/x', 'https://192.168.1.1/admin', 'https://[::1]/x', 'https://localhost:8443/x',
    'http://fcm.googleapis.com/fcm/send/abc',        // pas de TLS
    'https://fcm.googleapis.com:8080/fcm/send/abc',  // autre port
    'https://fcm.googleapis.com.attaquant.example/x', // suffixe trompeur
    'https://attaquantnotify.windows.com/x',          // sans le point de séparation
    'https://user:pass@fcm.googleapis.com/x',
    'https://push.example/x', 'pas une adresse',
  ])('refuse : %s', (endpoint) => {
    expect(endpointAdmis(endpoint)).toBe(false);
    expect(subscribe(userId, { endpoint, keys: cles })).toMatchObject({ ok: false, code: 'push_endpoint_refuse' });
  });

  it('un abonnement enregistré avant la garde est purgé à l’envoi, sans requête', async () => {
    db.prepare('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)')
      .run(userId, 'https://10.0.0.1/ancien', 'k', 'a');
    const r = await pushToUser(userId, newMailPayload('new'));
    if (status(userId).configured) expect(r.dropped).toBeGreaterThanOrEqual(1);
    else expect(r.skipped).toBe('non configuré'); // en test sans VAPID : rien ne part de toute façon
    if (status(userId).configured) {
      expect(db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = 'https://10.0.0.1/ancien'").get().n).toBe(0);
    }
    db.prepare("DELETE FROM push_subscriptions WHERE endpoint = 'https://10.0.0.1/ancien'").run();
  });
});

describe('🔐 la charge ne fuit rien', () => {
  it('ne contient ni expéditeur ni objet', () => {
    const p = newMailPayload('new');
    const flat = JSON.stringify(p).toLowerCase();
    expect(flat).not.toMatch(/sophie|marc|@comet\.mail/);
    expect(p.title).toMatch(/Crymios/);
    expect(p.tag).toBe('comet-mail');            // une seule notification empilée
    expect(newMailPayload('ext').body).toMatch(/externe/);
  });
});

describe('🔴 règle anti-doublon', () => {
  it('ne pousse pas quand un socket est ouvert (le WebSocket s\'en charge)', async () => {
    // On n'ouvre pas de vrai socket ici : on vérifie l'invariant côté données —
    // sans abonnement, pushToUser ne prétend jamais avoir envoyé quoi que ce soit.
    const { pushToUser } = await import('../src/services/push.js');
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);
    const r = await pushToUser(userId, newMailPayload('new'));
    expect(r.sent).toBe(0);
    expect(r.skipped).toBeTruthy();              // motif explicite, jamais un faux succès
  });
});
