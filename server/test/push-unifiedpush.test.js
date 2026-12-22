// UnifiedPush (chantier B4) : le distributeur est choisi par l'utilisateur, donc l'endpoint
// vise un hôte QUELCONQUE. Ce fichier vérifie la garde qui remplace la liste fermée des
// services de push : HTTPS public seulement, résolution DNS épinglée au moment de la
// connexion, plafond par compte, et la règle d'envoi (un téléphone est réveillé même quand
// Comet est ouvert ailleurs, un navigateur jamais en double).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

vi.hoisted(() => {
  process.env.COMET_VAPID_PUBLIC = 'BNm2V74YPX-whu7ezVx8ZWXtqxVeOIlvJkDcc2n3T0WoUzORURvWF0KbMjGJBGg6i2Q4ZwFCMX8f0GQ_NqRxPmA';
  process.env.COMET_VAPID_PRIVATE = 'q3Rd3gJaL62W86ZBagyII2SGtwQ3lGoRwB_JvF19Qxc';
});

const { db } = await import('../src/db.js');
const push = await import('../src/services/push.js');
const { adressePublique, endpointUnifiedPushAdmis, lookupPublic, envoyerUnifiedPush, subscribe, pushToUser, status, MAX_UNIFIEDPUSH } = push;

const cles = () => {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { p256dh: e.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
};

// Un transport factice : il note ce qu'on lui demande et répond le code voulu, sans réseau.
function transportFactice(code = 201) {
  const appels = [];
  return {
    appels,
    request(url, options, rappel) {
      const req = new EventEmitter();
      req.end = (corps) => {
        appels.push({ url, options, corps });
        const res = new EventEmitter(); res.statusCode = code; res.resume = () => {};
        rappel(res); setImmediate(() => res.emit('end'));
      };
      req.destroy = () => {};
      return req;
    },
  };
}

let userId;
beforeAll(() => {
  userId = db.prepare('SELECT id FROM users WHERE email = ?').get('marc@comet.mail').id;
  db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(userId);
});

describe('adresses publiques', () => {
  it.each([
    ['8.8.8.8', true], ['2606:4700::1111', true], ['1.1.1.1', true],
    ['127.0.0.1', false], ['10.1.2.3', false], ['172.20.0.1', false], ['192.168.1.1', false],
    ['169.254.169.254', false], ['100.64.0.1', false], ['0.0.0.0', false], ['224.0.0.1', false],
    ['::1', false], ['::', false], ['fe80::1', false], ['fd00::1', false], ['ff02::1', false],
    ['::ffff:127.0.0.1', false], ['::ffff:7f00:1', false], ['::ffff:8.8.8.8', true], ['64:ff9b::a00:1', false],
    ['pas-une-ip', false], ['', false],
  ])('%s → %s', (ip, attendu) => {
    expect(adressePublique(ip)).toBe(attendu);
  });
});

describe('endpoint UnifiedPush', () => {
  it.each([
    ['https://ntfy.sh/upAbCdEf0123456789', true],
    ['https://push.exemple.org/up/xyz', true],
    ['http://ntfy.sh/up', false],
    ['https://ntfy.sh:8443/up', false],
    ['https://user:mdp@ntfy.sh/up', false],
    ['https://127.0.0.1/up', false],
    ['https://[::1]/up', false],
    ['https://localhost/up', false],
    ['https://box.local/up', false],
    ['https://intranet/up', false],
    ['https://ntfy.sh/' + 'a'.repeat(1000), false],
    ['pas une url', false],
  ])('%s → %s', (url, attendu) => {
    expect(endpointUnifiedPushAdmis(url)).toBe(attendu);
  });
});

describe('résolution DNS épinglée', () => {
  const resoudre = (adresses) => (hote, opts, rappel) => rappel(null, adresses);

  it('rend l’adresse publique résolue', async () => {
    const l = lookupPublic(resoudre([{ address: '93.184.216.34', family: 4 }]));
    const r = await new Promise((ok) => l('a.exemple', {}, (...args) => ok(args)));
    expect(r).toEqual([null, '93.184.216.34', 4]);
  });

  it('refuse TOUT dès qu’une adresse privée figure dans la réponse (DNS qui mélange)', async () => {
    const l = lookupPublic(resoudre([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]));
    const [err] = await new Promise((ok) => l('a.exemple', { all: true }, (...args) => ok(args)));
    expect(err.code).toBe('PUSH_ADRESSE_REFUSEE');
  });

  it('un nom public qui résout vers la boucle locale ne part pas', async () => {
    const code = await envoyerUnifiedPush({ endpoint: 'https://piege.exemple/up', keys: cles() }, '{"type":"mail"}',
      { resoudre: resoudre([{ address: '127.0.0.1', family: 4 }]) });
    expect(code).toBe(0);
  });
});

describe('abonnement et envoi', () => {
  it('l’abonnement exige des clés de chiffrement valides', () => {
    expect(subscribe(userId, { endpoint: 'https://ntfy.sh/upCles', keys: { p256dh: 'k', auth: 'a' } }, { genre: 'unifiedpush' }).code)
      .toBe('push_cles_invalides');
  });

  it('un endpoint UnifiedPush ne passe PAS par la voie navigateur (liste fermée)', () => {
    expect(subscribe(userId, { endpoint: 'https://ntfy.sh/upWeb', keys: cles() }).code).toBe('push_endpoint_refuse');
  });

  it('envoie un message chiffré, sans rien dire du courrier, au distributeur', async () => {
    expect(subscribe(userId, { endpoint: 'https://ntfy.sh/upMarc1', keys: cles() }, { genre: 'unifiedpush' }).ok).toBe(true);
    const t = transportFactice(201);
    const r = await pushToUser(userId, { type: 'mail', title: 'Comet', body: 'secret' }, { genres: ['unifiedpush'], transport: t });
    expect(r.sent).toBe(1);
    expect(t.appels).toHaveLength(1);
    const { url, options, corps } = t.appels[0];
    expect(url).toBe('https://ntfy.sh/upMarc1');
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Encoding']).toBe('aes128gcm');
    expect(options.headers.Urgency).toBe('high');
    expect(String(options.headers.Authorization)).toMatch(/^vapid /);
    expect(typeof options.lookup).toBe('function');
    // Chiffré : ni le titre ni le corps n'apparaissent en clair.
    expect(Buffer.from(corps).includes('secret')).toBe(false);
    expect(status(userId).unifiedpush).toBe(1);
  });

  it('un distributeur qui répond 410 voit son abonnement retiré', async () => {
    const r = await pushToUser(userId, { type: 'mail' }, { genres: ['unifiedpush'], transport: transportFactice(410) });
    expect(r).toEqual({ sent: 0, dropped: 1 });
    expect(status(userId).unifiedpush).toBe(0);
  });

  it(`au plus ${MAX_UNIFIEDPUSH} appareils par compte, le même appareil se réabonne librement`, () => {
    for (let i = 0; i < MAX_UNIFIEDPUSH; i++) {
      expect(subscribe(userId, { endpoint: `https://ntfy.sh/upPlaf${i}`, keys: cles() }, { genre: 'unifiedpush' }).ok).toBe(true);
    }
    expect(subscribe(userId, { endpoint: 'https://ntfy.sh/upPlafEnTrop', keys: cles() }, { genre: 'unifiedpush' }).code).toBe('push_trop');
    expect(subscribe(userId, { endpoint: 'https://ntfy.sh/upPlaf0', keys: cles() }, { genre: 'unifiedpush' }).ok).toBe(true);
    db.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND genre = 'unifiedpush'").run(userId);
  });

  it('restreint aux téléphones, un abonnement navigateur n’est pas sollicité', async () => {
    const { default: webpush } = await import('web-push');
    const envoi = vi.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201 });
    subscribe(userId, { endpoint: 'https://fcm.googleapis.com/fcm/send/navigateurUP', keys: { p256dh: 'k', auth: 'a' } });
    subscribe(userId, { endpoint: 'https://ntfy.sh/upTel', keys: cles() }, { genre: 'unifiedpush' });
    const t = transportFactice(201);
    const r = await pushToUser(userId, { type: 'mail' }, { genres: ['unifiedpush'], transport: t });
    expect(r.sent).toBe(1);
    expect(envoi).not.toHaveBeenCalled();
    expect(t.appels.map((a) => a.url)).toEqual(['https://ntfy.sh/upTel']);
    envoi.mockRestore();
  });

  it('par l’API : genre unifiedpush accepté, adresse interne refusée', async () => {
    const { default: request } = await import('supertest');
    const { app } = await import('../src/server.js');
    const token = (await request(app).post('/api/auth/login').send({ email: 'marc@comet.mail', password: 'comet1234' })).body.token;
    const ok = await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${token}`)
      .send({ genre: 'unifiedpush', subscription: { endpoint: 'https://ntfy.sh/upApi', keys: cles() } });
    expect(ok.status).toBe(200);
    const non = await request(app).post('/api/push/subscribe').set('Authorization', `Bearer ${token}`)
      .send({ genre: 'unifiedpush', subscription: { endpoint: 'https://10.0.0.1/up', keys: cles() } });
    expect(non.status).toBe(400);
    expect(non.body.code).toBe('push_endpoint_refuse');
    const conf = await request(app).get('/api/push/config').set('Authorization', `Bearer ${token}`);
    expect(conf.body.unifiedpush).toBeGreaterThanOrEqual(1);
  });
});
