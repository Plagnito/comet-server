import { Router } from 'express';
import { db } from '../db.js';
import { authRequired, publicUser } from '../auth.js';
import { joignableEnPairAPair } from '../ws.js';
import { voit, ontEchange } from '../services/visibilite.js';
import { versAdresseInterne, decouper, estDomaineDistant } from '../federation/config.js';
import { resoudreDistants } from '../federation/service.js';
import { cleSignatureValide, enveloppeSignatureValide, verifierCertificat, verifierCertificatPQ } from '../services/signature-auteur.js';
import { verifierEnveloppe, enveloppePorteGrainePQ } from '../util/kdf.js';
import { consommer, inconnuesLocales, REPONSE_BUDGET } from '../services/sondage-annuaire.js';

import { adresseEnregistree } from '../services/address-reservation.js';
const router = Router();

const norm0 = (e) => adresseEnregistree(e); // nom nu ou adresse maison (crymios.mail = comet.mail)
// Une adresse au nom de NOTRE domaine fédéré désigne le compte local : l'adresse exacte
// si un compte la porte, sinon « x@comet.mail ».
const norm = (e) => {
  const v = norm0(e);
  if (!v || db.prepare('SELECT 1 FROM users WHERE email = ?').get(v)) return v;
  return adresseEnregistree(versAdresseInterne(v));
};

// Annuaire interne (hors comptes système) — composition / autocomplétion
router.get('/', authRequired, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const me = req.user.id;
  const org = req.user.org_id || null;
  // Annuaire SCOPÉ PAR ORGANISATION (plus d'« entreprise par défaut ») : on ne voit
  // que ses collègues de la MÊME organisation (listés, opt-in) + soi-même. Sans org,
  // l'annuaire ne contient que soi (Comet personnel : aucun collègue exposé).
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = db.prepare('SELECT * FROM users WHERE is_system = 0 AND is_box = 0 AND ((listed = 1 AND org_id IS NOT NULL AND org_id = ?) OR id = ?) AND (LOWER(email) LIKE ? OR LOWER(display_name) LIKE ?) ORDER BY display_name LIMIT 20').all(org, me, like, like);
  } else {
    rows = db.prepare('SELECT * FROM users WHERE is_system = 0 AND is_box = 0 AND ((listed = 1 AND org_id IS NOT NULL AND org_id = ?) OR id = ?) ORDER BY display_name LIMIT 50').all(org, me);
  }
  res.json({ users: rows.map(publicUser) });
});

// Les 5 dernières personnes à qui j'ai écrit (métadonnée serveur : la liste des
// destinataires ; le contenu reste chiffré). Pour la suggestion à la composition.
router.get('/recent-recipients', authRequired, (req, res) => {
  const rows = db.prepare(`
    SELECT u.id, u.email, u.display_name, u.avatar_color, MAX(m.sent_at) AS last
    FROM messages m
    JOIN recipients r ON r.message_id = m.id
    JOIN users u ON u.id = r.user_id
    WHERE m.sender_id = ? AND u.is_system = 0 AND u.is_box = 0 AND u.id != ?
    GROUP BY u.id
    ORDER BY last DESC
    LIMIT 5
  `).all(req.user.id, req.user.id);
  res.json({ recipients: rows.map((u) => ({ email: u.email, displayName: u.display_name, avatarColor: u.avatar_color })) });
});

// Clés publiques par adresse (pour chiffrer un message côté client)
router.get('/keys', authRequired, (req, res) => {
  // La réponse est indexée par l'adresse DEMANDÉE (un nom nu : par son adresse enregistrée) :
  // l'appareil y cherche la clé sous ce qu'il a écrit. Le compte, lui, est trouvé sous son
  // adresse enregistrée — « lea@crymios.mail » et « lea@comet.mail » sont le même compte, et
  // une application installée qui demande « x@comet.mail » trouve un compte créé en @crymios.mail.
  const demandes = String(req.query.emails || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
    .map((e) => ({ demande: e.includes('@') ? e : norm(e), email: norm(e) })).filter((d) => d.email);

  const keys = {};
  const signatureKeys = {};
  const certificats = {};
  const inconnues = [];
  for (const { demande, email } of demandes) {
    let u = db.prepare('SELECT public_key, sign_public_key, cert_cle_chiffrement, is_box FROM users WHERE email = ?').get(email);
    if (!u) {
      // Adresse alias active → clé publique du propriétaire
      const a = db.prepare('SELECT owner_id FROM aliases WHERE alias_email = ? AND active = 1').get(email);
      if (a) u = db.prepare('SELECT public_key, sign_public_key, cert_cle_chiffrement, is_box FROM users WHERE id = ?').get(a.owner_id);
    }
    keys[demande] = u ? (u.public_key || null) : null; // null = inconnu / inactif / sans clé
    signatureKeys[demande] = u && !u.is_box ? (u.sign_public_key || null) : null;
    certificats[demande] = u && !u.is_box ? (u.cert_cle_chiffrement || null) : null;
    if (!u) inconnues.push(demande);
  }
  if (!consommer(req.user.id, inconnuesLocales(inconnues))) return res.status(429).json(REPONSE_BUDGET);
  // `?signature=1` : clés de signature en plus. Sans le paramètre, la réponse reste
  // exactement celle que lisent les applications déjà installées.
  res.json(req.query.signature === '1' ? { keys, signatureKeys, certificats } : { keys });
});

// Publication de la clé de signature de l'auteur (docs/signature-auteur.md §2). Le serveur
// ne peut pas vérifier l'enveloppe (elle est scellée sous la clé privée RSA) ; il en
// contrôle la forme et refuse de remplacer une clé déjà publiée : seul un remplacement de
// la clé RSA l'efface (déclencheur dans db.js), et l'appareil en publie alors une neuve.
router.post('/cle-signature', authRequired, (req, res) => {
  const { publicKey, enveloppe, certificat = null } = req.body || {};
  if (!cleSignatureValide(publicKey) || !enveloppeSignatureValide(enveloppe)) {
    return res.status(400).json({ error: 'Clé de signature mal formée.', code: 'cle_signature_invalide' });
  }
  const u = db.prepare('SELECT public_key, sign_public_key, enc_sign_key, is_box, is_system FROM users WHERE id = ?').get(req.user.id);
  if (!u.public_key || u.is_box || u.is_system) return res.status(409).json({ error: 'Ce compte n’a pas de clé de chiffrement.', code: 'sans_cle_rsa' });
  // Certificat facultatif (anciennes applications) ; s'il est là, il doit être juste.
  if (certificat !== null && !verifierCertificat(publicKey, u.public_key, certificat)) {
    return res.status(400).json({ error: 'Certificat de clé invalide.', code: 'certificat_invalide' });
  }
  if (u.sign_public_key) {
    if (u.sign_public_key === publicKey && u.enc_sign_key === enveloppe) return res.json({ ok: true, signPublicKey: publicKey });
    return res.status(409).json({ error: 'Une clé de signature est déjà publiée pour ce compte.', code: 'cle_signature_existe', signPublicKey: u.sign_public_key, encSignKey: u.enc_sign_key });
  }
  const r = db.prepare('UPDATE users SET sign_public_key = ?, enc_sign_key = ?, cert_cle_chiffrement = ? WHERE id = ? AND sign_public_key IS NULL').run(publicKey, enveloppe, certificat, req.user.id);
  if (!r.changes) return res.status(409).json({ error: 'Une clé de signature est déjà publiée pour ce compte.', code: 'cle_signature_existe' });
  res.status(201).json({ ok: true, signPublicKey: publicKey });
});

// Certificat de la clé de chiffrement (docs/confidentialite-persistante.md §2), pour un
// compte dont l'identité existe déjà. Vérifié contre les clés ACTUELLES du compte : un
// certificat d'un ancien couple de clés est refusé.
router.put('/certificat-cle', authRequired, (req, res) => {
  const certificat = req.body?.certificat;
  const u = db.prepare('SELECT public_key, sign_public_key, cert_cle_chiffrement, is_box, is_system FROM users WHERE id = ?').get(req.user.id);
  if (!u.public_key || !u.sign_public_key || u.is_box || u.is_system) {
    return res.status(409).json({ error: 'Ce compte n’a pas encore de clé de signature.', code: 'sans_identite' });
  }
  if (!verifierCertificat(u.sign_public_key, u.public_key, certificat)) {
    return res.status(400).json({ error: 'Certificat de clé invalide.', code: 'certificat_invalide' });
  }
  db.prepare('UPDATE users SET cert_cle_chiffrement = ? WHERE id = ? AND public_key = ? AND sign_public_key = ?')
    .run(certificat, req.user.id, u.public_key, u.sign_public_key);
  res.json({ ok: true });
});

// Clé post-quantique X-Wing (docs/post-quantique.md). L'appareil la tire, la certifie avec son
// identité et scelle sa graine dans la même enveloppe que la clé RSA (enc_private_key). On
// vérifie ici le certificat contre les clés ACTUELLES du compte, et que la nouvelle enveloppe
// porte bien la graine : sans elle, plus aucun appareil ne saurait ouvrir ce qui lui est chiffré.
router.put('/cle-pq', authRequired, (req, res) => {
  const { pqPublicKey, certPq, encPrivateKey } = req.body || {};
  const u = db.prepare('SELECT public_key, sign_public_key, pq_public_key, kdf, is_box, is_system FROM users WHERE id = ?').get(req.user.id);
  if (!u.public_key || !u.sign_public_key || !u.kdf || u.is_box || u.is_system) {
    return res.status(409).json({ error: 'Ce compte n’est pas prêt pour une clé post-quantique.', code: 'pq_pas_pret' });
  }
  if (!verifierCertificatPQ(u.sign_public_key, u.public_key, pqPublicKey, certPq)) {
    return res.status(400).json({ error: 'Certificat de clé post-quantique invalide.', code: 'certificat_invalide' });
  }
  if (u.pq_public_key && u.pq_public_key !== pqPublicKey) {
    return res.status(409).json({ error: 'Une clé post-quantique est déjà publiée pour ce compte.', code: 'cle_pq_existe' });
  }
  if (typeof encPrivateKey !== 'string' || encPrivateKey.length > 64000) return res.status(400).json({ error: 'Enveloppe manquante.' });
  verifierEnveloppe(encPrivateKey, u.kdf);
  if (!enveloppePorteGrainePQ(encPrivateKey)) return res.status(400).json({ error: 'L’enveloppe ne contient pas la clé post-quantique.', code: 'pq_manquant' });
  db.prepare('UPDATE users SET pq_public_key = ?, cert_pq = ?, enc_private_key = ? WHERE id = ? AND public_key = ? AND sign_public_key = ?')
    .run(pqPublicKey, certPq, encPrivateKey, req.user.id, u.public_key, u.sign_public_key);
  res.json({ ok: true });
});

// Résolution complète des destinataires (étend listes + alias) → { email, publicKey, online }
const CERT = 'u.sign_public_key AS sign, u.cert_cle_chiffrement AS cert, u.is_box AS box, u.pq_public_key AS pq, u.cert_pq AS certPq';
const certifie = (r) => (r.box ? {} : { sign: r.sign || null, cert: r.cert || null, pq: r.pq || null, certPq: r.certPq || null });
// Une adresse hors des domaines maison n'est PAS forcément sur un autre serveur : un compte,
// un alias ou une liste peuvent porter une adresse pro hébergée ici (« support@acme.mail »),
// et tout le domaine pro d'une organisation d'ici l'est aussi (une faute de frappe y reste
// « inconnue » au lieu de partir chercher un serveur « acme.mail » qui n'existe pas).
// Un compte d'un autre serveur déjà connu (distant_domaine) reste, lui, distant.
const hebergeeIci = (email, domaine) => !!(
  db.prepare('SELECT 1 FROM users WHERE email = ? AND distant_domaine IS NULL').get(email)
  || db.prepare('SELECT 1 FROM aliases WHERE alias_email = ?').get(email)
  || db.prepare('SELECT 1 FROM groups WHERE group_email = ?').get(email)
  || db.prepare('SELECT 1 FROM org_mail_domains WHERE domain = ?').get(domaine));
router.get('/recipients', authRequired, async (req, res, next) => {
  const inputs = String(req.query.emails || '').split(',').map(norm).filter(Boolean);
  const recipients = new Map(); // email -> { pk, id }
  const unknown = [];
  const distants = []; // adresses d'autres serveurs Crymios (même déjà connues : clé à revérifier)
  for (const email of inputs) {
    const p = decouper(email);
    if (p && estDomaineDistant(p.domaine) && !hebergeeIci(email, p.domaine)) { distants.push(email); continue; }
    const g = db.prepare('SELECT id FROM groups WHERE group_email = ?').get(email);
    if (g) {
      const members = db.prepare(`SELECT u.id, u.email, u.public_key AS pk, ${CERT} FROM group_members gm JOIN users u ON u.id = gm.member_id WHERE gm.group_id = ?`).all(g.id);
      for (const m of members) if (m.pk) recipients.set(m.email, { pk: m.pk, id: m.id, ...certifie(m) });
      continue;
    }
    const u = db.prepare(`SELECT u.id, u.email, u.public_key AS pk, ${CERT} FROM users u WHERE u.email = ?`).get(email);
    if (u) { if (u.pk) recipients.set(email, { pk: u.pk, id: u.id, ...certifie(u) }); else unknown.push(email); continue; }
    const a = db.prepare('SELECT owner_id FROM aliases WHERE alias_email = ? AND active = 1').get(email);
    if (a) {
      const o = db.prepare(`SELECT u.id, u.public_key AS pk, ${CERT} FROM users u WHERE u.id = ?`).get(a.owner_id);
      if (o && o.pk) { recipients.set(email, { pk: o.pk, id: o.id, ...certifie(o) }); continue; }
    }
    unknown.push(email);
  }
  if (!consommer(req.user.id, inconnuesLocales(unknown))) return res.status(429).json(REPONSE_BUDGET);
  // Fédération : on demande la clé au serveur du destinataire (requête signée). Ce qui n'y
  // est pas Comet reste « unknown » (envoi externe habituel) ; ce qui y est Comet mais
  // injoignable, bloqué ou à la clé douteuse part dans `federationErrors` — jamais en clair.
  let fed = { trouves: [], inconnus: [], erreurs: [] };
  if (distants.length) {
    try { fed = await resoudreDistants(distants); } catch (e) { return next(e); }
  }
  res.json({
    recipients: [
      // « En ligne » décide entre l'envoi des pièces jointes en pair-à-pair et le relais
      // chiffré du serveur. Il n'est vrai que pour un compte dont on voit la présence ou
      // avec qui l'on a déjà échangé : sinon, taper une adresse suffirait à savoir si la
      // personne est connectée. À défaut, la pièce jointe passe par le relais.
      // Et seulement si TOUTES ses sessions savent recevoir en pair-à-pair : un compte ouvert
      // sur Android (qui ne le sait pas) a besoin du relais, sinon sa pièce est introuvable.
      ...[...recipients].map(([email, v]) => ({
        email, publicKey: v.pk, online: joignableEnPairAPair(v.id) && (voit(req.user.id, v.id) || ontEchange(req.user.id, v.id)),
        // Ce que l'appareil vérifie avant de chiffrer : l'identité qu'il a retenue doit
        // avoir signé cette clé (docs/confidentialite-persistante.md §2).
        signPublicKey: v.sign || null, certificat: v.cert || null,
        // Clé X-Wing : l'appareil ne s'en sert que si ce certificat la relie à l'identité.
        pqPublicKey: v.pq || null, certPq: v.certPq || null,
      })),
      ...fed.trouves,
    ],
    unknown: [...unknown, ...fed.inconnus],
    federationErrors: fed.erreurs,
  });
});

export default router;
