// Une pièce jointe chiffrée part en pair-à-pair quand le destinataire est « en ligne », et
// par le relais chiffré du serveur sinon (Compose.jsx). Android ne sait pas recevoir en
// pair-à-pair : un destinataire connecté seulement par Android ne doit donc PAS compter comme
// « en ligne », sinon le web n'envoie aucune copie et le téléphone trouve une pièce introuvable.
import { beforeAll, afterAll, afterEach, describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { attachWebSocket } from '../src/ws.js';

let server; let wss;
const sockets = new Set();
function compte() {
  const email = `p2p-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, 'P2P', ?, 'cle')")
    .run(email, hashPassword('Comet-P2p-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
/** Les deux comptes ont échangé : la présence de l'un est visible de l'autre. */
function echanger(a, b) {
  const m = db.prepare("INSERT INTO messages (thread_id, sender_id) VALUES (?, ?)").run(randomUUID(), a.id).lastInsertRowid;
  db.prepare('INSERT INTO recipients (message_id, user_id) VALUES (?, ?)').run(m, b.id);
}
async function connecter(u, auth) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  sockets.add(ws);
  await new Promise((r) => ws.once('open', r));
  const pret = new Promise((r) => ws.once('message', r));
  ws.send(JSON.stringify({ type: 'auth', token: u.token, ...auth }));
  await pret; // presence:init : la session est installée
  return ws;
}
const fermer = async (ws) => { ws.close(); await new Promise((r) => ws.once('close', r)); await new Promise((r) => setTimeout(r, 30)); };
async function enLigne(expediteur, destinataire) {
  const r = await request(app).get(`/api/users/recipients?emails=${encodeURIComponent(destinataire.email)}`)
    .set('Authorization', `Bearer ${expediteur.token}`);
  expect(r.status).toBe(200);
  return r.body.recipients[0].online;
}

beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  wss = attachWebSocket(server);
});
afterEach(() => { for (const ws of sockets) ws.terminate(); sockets.clear(); });
afterAll(async () => { await new Promise((r) => wss.close(r)); await new Promise((r) => server.close(r)); });

describe('« en ligne » pour une pièce jointe : seulement si le destinataire sait recevoir en pair-à-pair', () => {
  it('connecté seulement par Android (pas de p2p annoncé) : hors ligne, la pièce passe par le relais', async () => {
    const marc = compte(); const lea = compte(); echanger(marc, lea);
    await connecter(lea, {}); // ServiceCourrier.kt : { type: 'auth', token }
    expect(await enLigne(marc, lea)).toBe(false);
  });

  it('connecté seulement par le web (p2p annoncé) : en ligne, pair-à-pair comme avant', async () => {
    const marc = compte(); const lea = compte(); echanger(marc, lea);
    await connecter(lea, { p2p: true });
    expect(await enLigne(marc, lea)).toBe(true);
  });

  it('web ET Android ouverts : hors ligne (elle lira peut-être sur son téléphone)', async () => {
    const marc = compte(); const lea = compte(); echanger(marc, lea);
    await connecter(lea, { p2p: true });
    const android = await connecter(lea, {});
    expect(await enLigne(marc, lea)).toBe(false);
    await fermer(android); // le téléphone se déconnecte : le web seul reste
    expect(await enLigne(marc, lea)).toBe(true);
  });

  it('une valeur p2p qui n’est pas exactement true ne compte pas', async () => {
    const marc = compte(); const lea = compte(); echanger(marc, lea);
    await connecter(lea, { p2p: 'oui' });
    expect(await enLigne(marc, lea)).toBe(false);
  });

  it('la présence reste privée : sans échange ni visibilité, jamais en ligne', async () => {
    const marc = compte(); const lea = compte();
    await connecter(lea, { p2p: true });
    expect(await enLigne(marc, lea)).toBe(false);
  });
});
