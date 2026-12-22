import { beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';

const route = '/api/mail-ia';
const session = (user) => ({ Authorization: 'Bearer ' + signToken(user) });
const automation = (link) => ({ Authorization: 'Bearer ' + link.token });
const makeLink = (user, label) => request(app).post(route + '/liaison').set(session(user)).send({ label });
const mailItems = (user, folder = 'inbox') => request(app).get('/api/mail').set(session(user)).query({ folder });
const putException = (user, id, allowed = true) => request(app).put(route + '/exceptions/' + id).set(session(user)).send({ allowed });
const body = {
  ciphertext: Buffer.alloc(40, 4).toString('base64'),
  iv: Buffer.alloc(12, 1).toString('base64'),
  senderKey: Buffer.alloc(256, 2).toString('base64'),
  recipientKey: Buffer.alloc(256, 3).toString('base64'),
  contentHash: 'a'.repeat(64),
};

let sender, target, stranger;
beforeAll(() => {
  const create = (name) => {
    const email = name + '@crymios.mail';
    const { lastInsertRowid } = db.prepare('INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, ?, ?, ?)').run(email, name, 'test', 'public-' + name);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
  };
  sender = create('metis-test-source');
  target = create('metis-test-cible');
  stranger = create('metis-test-autre');
});

async function prepare(link, where = target.email) {
  const result = await request(app).post(route + '/preparer').set(automation(link)).send({ to: where });
  expect(result.status).toBe(200);
  return result.body.revision;
}

function send(link, requestId, revision, changes = {}) {
  return request(app).post(route + '/envoyer').set(automation(link))
    .send({ ...body, requestId, revision, to: target.email, ...changes });
}

it('sépare le droit d’envoi de la session de la boîte et attribue le message côté serveur', async () => {
  const created = await makeLink(sender, 'Métis essais');
  expect(created.status).toBe(201);
  const link = created.body;
  expect((await request(app).get(route + '/connexion').set(automation(link))).body.email).toBe(sender.email);
  expect((await request(app).get('/api/mail').set(automation(link))).status).toBe(401);
  expect((await request(app).patch(route + '/filtre').set(automation(link)).send({ blocked: true })).status).toBe(401);
  expect((await request(app).post(route + '/envoyer').set(session(sender)).send(body)).status).toBe(401);
  expect((await request(app).get(route).set(session(sender))).body.link).toEqual({ id: link.id, label: link.label, active: true });

  const revision = await prepare(link);
  const delivered = await send(link, 'livraison', revision);
  expect(delivered.status).toBe(201);
  expect((await send(link, 'livraison', revision)).body).toEqual({ ...delivered.body, replayed: true });
  expect((await send(link, 'livraison', revision, { contentHash: 'b'.repeat(64) })).status).toBe(409);
  const items = (await mailItems(target)).body.items;
  const item = items.find((m) => m.messageId === delivered.body.id);
  expect(items.filter((m) => m.messageId === delivered.body.id)).toHaveLength(1);
  expect(item).toMatchObject({ aiOrigin: { id: link.id, label: link.label }, isEncrypted: true, subject: null });
  const detail = await request(app).get('/api/mail/' + item.itemId).set(session(target));
  expect(detail.body.item).toMatchObject({ aiOrigin: item.aiOrigin, encKey: body.recipientKey, body: null });
  const stored = db.prepare('SELECT sender_id, subject, body, ciphertext FROM messages WHERE id = ?').get(delivered.body.id);
  expect(stored).toMatchObject({ sender_id: sender.id, subject: '', body: '', ciphertext: body.ciphertext });
  expect((await request(app).post(route + '/preparer').set(automation(link)).send({ to: 'absent@example.org' })).status).toBe(404);
});

it('bloque la remise à la boîte et autorise une liaison précise, même après rotation', async () => {
  const first = (await makeLink(sender, 'Premier agent')).body;
  const other = (await makeLink(stranger, 'Autre agent')).body;
  expect((await request(app).patch(route + '/filtre').set(session(target)).send({ blocked: true })).status).toBe(200);
  const rejected = await send(first, 'filtered', await prepare(first));
  expect(rejected.status).toBe(201);
  expect((await mailItems(target)).body.items.some((m) => m.messageId === rejected.body.id)).toBe(false);
  expect(db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(rejected.body.id, target.id)).toBeUndefined();
  expect((await putException(target, first.id)).body.allowed).toMatchObject([{ id: first.id, email: sender.email }]);
  const rotated = (await makeLink(sender, 'Premier agent')).body;
  expect(rotated.id).toBe(first.id);
  expect((await request(app).get(route + '/connexion').set(automation(first))).status).toBe(401);
  const [yes, no] = [
    await send(rotated, 'allow', await prepare(rotated)),
    await send(other, 'deny', await prepare(other)),
  ];
  const delivered = (await mailItems(target)).body.items.map((m) => m.messageId);
  expect(delivered).toContain(yes.body.id);
  expect(delivered).not.toContain(no.body.id);
  expect((await putException(target, first.id, false)).body.allowed).toEqual([]);
  expect((await request(app).delete(route + '/liaison').set(session(sender))).status).toBe(200);
  expect((await request(app).get(route + '/connexion').set(automation(rotated))).status).toBe(401);
});

it('refuse une rotation de clés entre préparation et remise et conserve les messages humains', async () => {
  const link = (await makeLink(sender, 'Métis essais')).body;
  const revision = await prepare(link);
  db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run('changed-key', target.id);
  const changed = await send(link, 'rotation', revision);
  expect(changed.status).toBe(409);
  expect(changed.body.code).toBe('AI_MAIL_KEYS_CHANGED');

  const human = await request(app).post('/api/mail').set(session(sender)).send({
    to: [target.email], subject: 'Courrier humain', body: 'Bonjour', aiOrigin: { id: link.id, label: 'Usurpation' },
  });
  expect(human.status).toBe(201);
  const copied = (await mailItems(target)).body.items.find((m) => m.messageId === human.body.message.id);
  expect(copied.aiOrigin).toBeNull();
  db.prepare('UPDATE users SET auth_version = auth_version + 1 WHERE id = ?').run(sender.id);
  expect((await request(app).get(route + '/connexion').set(automation(link))).status).toBe(401);
});
