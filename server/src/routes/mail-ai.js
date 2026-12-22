import { Router } from 'express';
import { z } from 'zod';
import { authRequired } from '../auth.js';
import * as mail from '../services/mail-ai.js';

const router = Router();
const email = z.string().trim().toLowerCase().email().max(254);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const sealed = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);
const wrapped = z.string().max(1800).regex(/^(?:xw1:)?[A-Za-z0-9+/]+={0,2}$/);
const send = z.object({
  to: email, revision: digest, contentHash: digest,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  iv: sealed.length(16), ciphertext: sealed.min(24).max(90000),
  senderKey: wrapped, recipientKey: wrapped,
}).strict();

function input(schema, handler) {
  return (req, res) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Paramètres de courrier IA invalides.' });
    return handler(req, res, parsed.data);
  };
}

function respond(res, result, status = 200) {
  if (!result.error) return res.status(status).json(result);
  const { status: refused, ...error } = result;
  return res.status(refused).json(error);
}

function linkRequired(req, res, next) {
  const token = (req.get('Authorization') || '').match(/^Bearer (\S+)$/)?.[1];
  req.mailAiLink = mail.fromToken(token);
  if (!req.mailAiLink) return res.status(401).json({ error: 'Clé de liaison Métis invalide ou révoquée.' });
  res.set('Cache-Control', 'no-store');
  return next();
}

router.get('/connexion', linkRequired, (req, res) => {
  const { id, label, email: address } = req.mailAiLink;
  res.json({ id, label, email: address });
});
router.post('/preparer', linkRequired, input(z.object({ to: email }).strict(), (req, res, { to }) => {
  const { recipientId, ...result } = mail.prepareMail(req.mailAiLink, to);
  return respond(res, result);
}));
router.post('/envoyer', linkRequired, input(send, (req, res, data) => {
  const result = mail.sendMail(req.mailAiLink, data);
  return respond(res, result, result.replayed ? 200 : 201);
}));

router.use(authRequired);
router.get('/', (req, res) => res.json(mail.preferences(req.user)));
router.post('/liaison', input(z.object({ label: z.string().trim().min(1).max(60) }).strict(), (req, res, { label }) => {
  res.set('Cache-Control', 'no-store');
  return respond(res, mail.createLink(req.user, label), 201);
}));
router.delete('/liaison', (req, res) => {
  mail.revokeLink(req.user.id);
  res.json(mail.preferences(req.user));
});
router.patch('/filtre', input(z.object({ blocked: z.boolean() }).strict(), (req, res, { blocked }) => {
  mail.setBlocked(req.user.id, blocked);
  res.json(mail.preferences(req.user));
}));
router.put('/exceptions/:source', input(z.object({ allowed: z.boolean() }).strict(), (req, res, { allowed }) => {
  if (!mail.SOURCE_ID.test(req.params.source) || !mail.setAllowed(req.user.id, req.params.source, allowed)) {
    return res.status(404).json({ error: 'Liaison Métis introuvable.' });
  }
  return res.json(mail.preferences(req.user));
}));

export default router;
