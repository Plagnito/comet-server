import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { versAdresseInterne } from '../federation/config.js';
import { notifyUser } from '../ws.js';
import { adresseEnregistree } from './address-reservation.js';
import { refusTransit } from './hors-serveur.js';
import { suivreLivraison } from './remisedirecte.js';
import { applyRules } from './rules.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
export const SOURCE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const limitPerDay = 30;

const account = (id) => db.prepare(`
  SELECT id, email, public_key, pq_public_key, cert_pq, sign_public_key
  FROM users WHERE id = ? AND distant_domaine IS NULL AND is_system = 0 AND is_box = 0 AND email_provisional = 0
`).get(id);

function recipient(email) {
  const internal = adresseEnregistree(versAdresseInterne(email.trim().toLowerCase()));
  const exact = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
  const owner = exact || db.prepare('SELECT id FROM users WHERE email = ?').get(internal)
    || db.prepare('SELECT owner_id AS id FROM aliases WHERE alias_email IN (?, ?) AND active = 1').get(email.trim().toLowerCase(), internal);
  return owner ? account(owner.id) : null;
}

function publicKeys(user) {
  return {
    email: user.email,
    publicKey: user.public_key,
    pqPublicKey: user.pq_public_key,
    certPq: user.cert_pq,
    signPublicKey: user.sign_public_key,
  };
}

export function preferences(user) {
  const link = db.prepare('SELECT id, label, auth_version, token_hash IS NOT NULL AS enabled FROM mail_ai_links WHERE user_id = ?').get(user.id);
  const allowed = db.prepare(`
    SELECT l.id, l.label, u.email FROM mail_ai_allowed a
    JOIN mail_ai_links l ON l.id = a.source_id JOIN users u ON u.id = l.user_id
    WHERE a.user_id = ? ORDER BY l.label, l.id
  `).all(user.id);
  return {
    blocked: !!db.prepare('SELECT mail_ai_blocked FROM users WHERE id = ?').get(user.id).mail_ai_blocked,
    allowed,
    link: link ? { id: link.id, label: link.label, active: !!link.enabled && link.auth_version === user.auth_version } : null,
  };
}

export function createLink(user, label) {
  if (!account(user.id)?.public_key) return failure(409, 'Activez d’abord le chiffrement de votre boîte Crymios.');
  const token = 'cmai_' + randomBytes(32).toString('base64url');
  const { id } = db.prepare(`
    INSERT INTO mail_ai_links (id, user_id, label, token_hash, auth_version) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET label = excluded.label, token_hash = excluded.token_hash,
      auth_version = excluded.auth_version
    RETURNING id
  `).get(randomUUID(), user.id, label, hash(token), user.auth_version);
  return { id, label, token };
}

export function revokeLink(userId) {
  db.prepare('UPDATE mail_ai_links SET token_hash = NULL WHERE user_id = ?').run(userId);
}

export function setBlocked(userId, blocked) {
  db.prepare('UPDATE users SET mail_ai_blocked = ? WHERE id = ?').run(Number(blocked), userId);
}

export function setAllowed(userId, sourceId, allowed) {
  if (!allowed) {
    db.prepare('DELETE FROM mail_ai_allowed WHERE user_id = ? AND source_id = ?').run(userId, sourceId);
    return true;
  }
  if (!db.prepare('SELECT 1 FROM mail_ai_links WHERE id = ?').get(sourceId)) return false;
  db.prepare('INSERT OR IGNORE INTO mail_ai_allowed (user_id, source_id) VALUES (?, ?)').run(userId, sourceId);
  return true;
}

export function fromToken(token) {
  if (!/^cmai_[A-Za-z0-9_-]{43}$/.test(token || '')) return null;
  return db.prepare(`
    SELECT l.id, l.label, l.user_id AS userId, u.email FROM mail_ai_links l
    JOIN users u ON u.id = l.user_id
    WHERE l.token_hash = ? AND l.auth_version = u.auth_version
      AND u.distant_domaine IS NULL AND u.is_system = 0 AND u.is_box = 0 AND u.email_provisional = 0
  `).get(hash(token)) || null;
}

const failure = (status, error, code) => ({ status, error, ...(code ? { code } : {}) });

export function prepareMail(link, to) {
  const sender = account(link.userId);
  const target = recipient(to);
  if (!target) return failure(404, 'Destinataire Crymios introuvable sur ce serveur.');
  if (!sender?.public_key || !target.public_key) return failure(409, 'Les deux boîtes doivent avoir activé le chiffrement.');
  const readers = { sender: publicKeys(sender), recipient: publicKeys(target) };
  return { ...readers, revision: hash(JSON.stringify(readers)), recipientId: target.id };
}

function blocked(userId, sourceId) {
  return !!db.prepare(`
    SELECT 1 FROM users WHERE id = ? AND mail_ai_blocked = 1
      AND NOT EXISTS (SELECT 1 FROM mail_ai_allowed WHERE user_id = users.id AND source_id = ?)
  `).get(userId, sourceId);
}

export function sendMail(link, data) {
  db.exec('BEGIN IMMEDIATE');
  let result;
  try {
    result = insertMail(link, data);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const { deliveredTo, ...receipt } = result;
  if (deliveredTo) notifyUser(deliveredTo, { type: 'mail:new' });
  return receipt;
}

function insertMail(link, data) {
  const prior = db.prepare('SELECT target, content_hash, message_id FROM mail_ai_sends WHERE link_id = ? AND request_id = ?').get(link.id, data.requestId);
  if (prior) return prior.target === data.to && prior.content_hash === data.contentHash
    ? { id: prior.message_id, replayed: true }
    : failure(409, 'Cet identifiant désigne déjà un autre envoi.', 'AI_MAIL_REQUEST_CONFLICT');
  const prepared = prepareMail(link, data.to);
  if (prepared.error) return prepared;
  if (prepared.revision !== data.revision) return failure(409, 'Les clés ont changé. Préparez à nouveau le message.', 'AI_MAIL_KEYS_CHANGED');

  const count = db.prepare("SELECT COUNT(*) AS n FROM mail_ai_sends WHERE link_id = ? AND sent_at > datetime('now', '-1 day')").get(link.id).n;
  if (count >= limitPerDay) return failure(429, 'Plafond quotidien de la liaison Métis atteint.');
  const target = prepared.recipientId;
  const deliver = !blocked(target, link.id);
  const transit = deliver && target !== link.userId && refusTransit(target, data.ciphertext.length);
  if (transit) return failure(409, transit.message, transit.code);

  const message = db.prepare(`
    INSERT INTO messages (thread_id, sender_id, subject, body, is_sent, is_encrypted, ciphertext, iv, ai_source, ai_label)
    VALUES (?, ?, '', '', 1, 1, ?, ?, ?, ?)
  `).run(randomUUID(), link.userId, data.ciphertext, data.iv, link.id, link.label).lastInsertRowid;
  db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(message, target);
  const addItem = db.prepare('INSERT INTO mail_items (user_id, message_id, folder, is_read) VALUES (?, ?, ?, ?)');
  const addKey = db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)');
  addItem.run(link.userId, message, 'sent', 1);
  addKey.run(message, link.userId, data.senderKey);
  if (deliver) {
    const item = addItem.run(target, message, 'inbox', 0).lastInsertRowid;
    if (target !== link.userId) addKey.run(message, target, data.recipientKey);
    applyRules(target, link.userId, item);
    suivreLivraison(target, item);
  }
  db.prepare(`
    INSERT INTO mail_ai_sends (link_id, request_id, target, content_hash, message_id) VALUES (?, ?, ?, ?, ?)
  `).run(link.id, data.requestId, data.to, data.contentHash, message);
  return { id: Number(message), deliveredTo: deliver ? target : null };
}
