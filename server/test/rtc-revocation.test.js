// F-EF0C07 : l'autorisation de signalisation WebRTC (rtc:signal) était mise en cache pour
// toute la vie du socket. Une fois A autorisé à joindre B, il le restait après que leur
// lien (même organisation) avait été retiré, jusqu'à la fermeture de son socket.
// Le droit doit être recalculé à chaque signal.
import { beforeAll, afterAll, afterEach, describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { attachWebSocket } from '../src/ws.js';

let server; let wss;
const sockets = new Set();
const ORG = 900_000 + Math.floor(Math.random() * 1000);

function compte(org) {
  const email = `rtc-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, org_id) VALUES (?, 'RTC', ?, ?)")
    .run(email, hashPassword('Comet-Rtc-Solide-42!'), org).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}

async function connecter(u) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  sockets.add(ws);
  ws.recus = [];
  ws.on('message', (d) => ws.recus.push(JSON.parse(d)));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'auth', token: u.token }));
  await new Promise((r) => { const t = setInterval(() => { if (ws.recus.some((m) => m.type === 'presence:init')) { clearInterval(t); r(); } }, 10); });
  return ws;
}
const signauxDe = (ws, from) => ws.recus.filter((m) => m.type === 'rtc:signal' && m.from === from).length;
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  wss = attachWebSocket(server);
});
afterEach(() => { for (const ws of sockets) ws.terminate(); sockets.clear(); });
afterAll(async () => { await new Promise((r) => wss.close(r)); await new Promise((r) => server.close(r)); });

describe('signalisation WebRTC : le droit est recalculé à chaque signal (F-EF0C07)', () => {
  it('relaie entre collègues, puis plus du tout dès que le lien est retiré', async () => {
    const a = compte(ORG); const b = compte(ORG);
    const wsA = await connecter(a); const wsB = await connecter(b);

    wsA.send(JSON.stringify({ type: 'rtc:signal', to: b.id, data: { sdp: 'offre' } }));
    await attendre(150);
    expect(signauxDe(wsB, a.id)).toBe(1); // témoin positif : même organisation

    // B quitte l'organisation ; le socket de A, lui, reste ouvert.
    db.prepare('UPDATE users SET org_id = NULL WHERE id = ?').run(b.id);
    wsA.send(JSON.stringify({ type: 'rtc:signal', to: b.id, data: { candidate: 'apres-retrait' } }));
    await attendre(150);
    expect(signauxDe(wsB, a.id)).toBe(1); // aucun nouveau signal relayé
  });

  it('un lien créé après l’ouverture du socket est pris en compte (pas de refus figé)', async () => {
    const a = compte(ORG + 1); const b = compte(null);
    const wsA = await connecter(a); const wsB = await connecter(b);
    wsA.send(JSON.stringify({ type: 'rtc:signal', to: b.id, data: { sdp: 'refusee' } }));
    await attendre(150);
    expect(signauxDe(wsB, a.id)).toBe(0); // témoin négatif : aucun lien

    db.prepare('UPDATE users SET org_id = ? WHERE id = ?').run(ORG + 1, b.id);
    wsA.send(JSON.stringify({ type: 'rtc:signal', to: b.id, data: { sdp: 'acceptee' } }));
    await attendre(150);
    expect(signauxDe(wsB, a.id)).toBe(1);
  });
});
