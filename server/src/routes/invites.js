import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { db, SYSTEM_EMAIL } from '../db.js';
import { authRequired } from '../auth.js';
import { deliverMessage } from '../services/mail.js';
import { provisionMember } from '../services/orgmail.js';
import { estEntrepriseCrymios, rejoindre } from '../services/entreprises.js';

import { adresseEnregistree } from '../services/address-reservation.js';
// Invitations à rejoindre une organisation, par adresse @comet.mail. L'appartenance
// est créée dans Atlas (source de vérité) lorsque l'invité accepte ; Comet porte
// l'UX + le mail interne. Inviter = responsable de l'org (org_role='manager').
const router = Router();
router.use(authRequired);

const norm = (e) => adresseEnregistree(e); // nom nu ou adresse maison (crymios.mail = comet.mail)

function inviteView(i) {
  const inviter = db.prepare('SELECT display_name, email FROM users WHERE id = ?').get(i.inviter_id);
  return {
    id: i.id, orgId: i.org_id, orgName: i.org_name, role: i.role, status: i.status,
    inviteeEmail: i.invitee_email, createdAt: i.created_at,
    inviter: inviter ? { name: inviter.display_name, email: inviter.email } : null,
  };
}
const isManager = (u) => u.org_role === 'manager' && !!u.org_id;

// Invitations reçues (en attente) + envoyées par l'org (si responsable).
router.get('/', (req, res) => {
  const received = db.prepare("SELECT * FROM org_invites WHERE invitee_id = ? AND status = 'pending' ORDER BY id DESC").all(req.user.id).map(inviteView);
  const sent = isManager(req.user)
    ? db.prepare('SELECT * FROM org_invites WHERE org_id = ? ORDER BY id DESC LIMIT 100').all(req.user.org_id).map(inviteView)
    : [];
  res.json({ received, sent, canInvite: isManager(req.user) });
});

// Créer une invitation (responsable) — par adresse @comet.mail.
router.post('/', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Seul le responsable de l\'organisation peut inviter.', code: 'no_perm' });
  // Une entreprise Crymios n'a pas besoin d'Atlas ; une organisation Atlas, si.
  const crymios = estEntrepriseCrymios(req.user.org_id);
  if (!crymios) return res.status(404).json({ error: 'Organisation introuvable.' });
  const email = norm(req.body.email);
  if (!email) return res.status(400).json({ error: 'Adresse Crymios requise.' });
  const invitee = db.prepare('SELECT * FROM users WHERE email = ? AND is_system = 0 AND is_box = 0').get(email);
  if (!invitee) return res.status(404).json({ error: 'Aucun compte Crymios avec cette adresse. La personne doit d\'abord créer son compte.' });
  if (invitee.id === req.user.id) return res.status(400).json({ error: 'Vous ne pouvez pas vous inviter vous-même.' });
  if (invitee.org_id === req.user.org_id) return res.status(409).json({ error: 'Cette personne fait déjà partie de votre organisation.' });
  const dup = db.prepare("SELECT id FROM org_invites WHERE org_id = ? AND invitee_id = ? AND status = 'pending'").get(req.user.org_id, invitee.id);
  if (dup) return res.status(409).json({ error: 'Une invitation est déjà en attente pour cette personne.' });

  const token = randomBytes(18).toString('hex');
  const orgName = req.user.org_name || `Organisation #${req.user.org_id}`;
  const info = db.prepare("INSERT INTO org_invites (org_id, org_name, inviter_id, inviter_player_id, invitee_email, invitee_id, token, role) VALUES (?, ?, ?, ?, ?, ?, ?, 'member')")
    .run(req.user.org_id, orgName, req.user.id, null, email, invitee.id, token);

  // Mail interne d'invitation (message système, non chiffré).
  try {
    const system = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
    if (system) {
      deliverMessage({
        senderId: system.id, to: [invitee.id],
        subject: `Invitation à rejoindre ${orgName}`,
        body:
          `${req.user.display_name || req.user.email} vous invite à rejoindre l'organisation « ${orgName} » sur Crymios.\n\n` +
          `Ouvrez l'onglet « Invitations » (annuaire d'équipe) pour accepter.\n\n` +
          `Une fois membre, vous accéderez à l'annuaire, l'agenda et les espaces partagés de l'équipe.`,
        copyToSender: false,
      });
    }
  } catch (e) { /* le mail ne doit jamais bloquer l'invitation */ }

  res.status(201).json({ invite: inviteView(db.prepare('SELECT * FROM org_invites WHERE id = ?').get(info.lastInsertRowid)) });
});

// Accepter une invitation → Atlas crée le rattachement, puis on resynchronise.
router.post('/:id/accept', async (req, res) => {
  const inv = db.prepare("SELECT * FROM org_invites WHERE id = ? AND invitee_id = ? AND status = 'pending'").get(req.params.id, req.user.id);
  if (!inv) return res.status(404).json({ error: 'Invitation introuvable ou déjà traitée.' });
  // Entreprise Crymios : l'appartenance s'écrit ici, sans Atlas.
  if (estEntrepriseCrymios(inv.org_id)) {
    const org = rejoindre(req.user, inv);
    db.prepare("UPDATE org_invites SET status = 'accepted', resolved_at = datetime('now') WHERE id = ?").run(inv.id);
    try { provisionMember(inv.org_id, req.user.id); } catch { /* l'adresse pro ne doit pas bloquer l'adhésion */ }
    return res.json({ ok: true, org });
  }
  // Édition publique : toute organisation est une entreprise Crymios, traitée plus haut.
  res.status(410).json({ error: 'Cette organisation n’existe plus.' });
});

// Refuser une invitation reçue.
router.post('/:id/decline', (req, res) => {
  const inv = db.prepare("SELECT * FROM org_invites WHERE id = ? AND invitee_id = ? AND status = 'pending'").get(req.params.id, req.user.id);
  if (!inv) return res.status(404).json({ error: 'Invitation introuvable.' });
  db.prepare("UPDATE org_invites SET status = 'declined', resolved_at = datetime('now') WHERE id = ?").run(inv.id);
  res.json({ ok: true });
});

// Révoquer une invitation envoyée (responsable).
router.delete('/:id', (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ error: 'Réservé au responsable.' });
  const inv = db.prepare('SELECT * FROM org_invites WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!inv) return res.status(404).json({ error: 'Invitation introuvable.' });
  db.prepare("UPDATE org_invites SET status = 'revoked', resolved_at = datetime('now') WHERE id = ?").run(inv.id);
  res.json({ ok: true });
});

export default router;
