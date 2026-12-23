import { Router } from 'express';
import { db, SYSTEM_EMAIL } from '../db.js';
import { hashPassword, verifyPassword, empreinteAcceptable, EMPREINTE_FACTICE, signToken, signTmpToken, verifyTmpToken, publicUser, authRequired } from '../auth.js';
import { assertStrongPassword } from '../util/password.js';
import { validateBody, registerSchema, loginSchema } from '../util/validate.js';
import { langueBienvenue, messageBienvenue } from '../services/bienvenue.js';
import { deliverMessage } from '../services/mail.js';
import { generateSecret, verifyTotp, otpauthUri, generateRecoveryCodes } from '../services/totp.js';
import { INSCRIPTION_OUVERTE, BOOTSTRAP_TOKEN } from '../config.js';
import { matchesBootstrapToken } from '../util/bootstrap.js';
import { securityChange, consumeRecoveryCode, enrollmentToken } from '../services/reauth.js';
import { AppError, asyncHandler } from '../util/errors.js';
import {
  passkeysIci, nombrePasskeys, listerPasskeys, optionsAjout, examinerAjout, enregistrerPasskey,
  optionsAssertion, examinerAssertion, consommerAssertion, supprimerPasskey, preuvePasskey,
} from '../services/passkeys.js';
import { suspendreBox } from '../services/box.js';
import { adresseReservee, adresseEnregistree, adresseNouvelle } from '../services/address-reservation.js';
import { assertProofAllowed, failedProof, clearProofFailures } from '../services/auth-attempts.js';
import { validerKdf, validerAuthKey, verifierEnveloppe, garderGrainePQ, lireKdf, kdfAvantConnexion } from '../util/kdf.js';
import { marquerCompteNeuf, horsServeurActif } from '../services/hors-serveur.js';

const router = Router();
// Migration : conserver les administrateurs déjà présents sans rouvrir le setup.
db.prepare("INSERT OR IGNORE INTO settings (k, v) SELECT 'bootstrap_complete', '1' WHERE EXISTS (SELECT 1 FROM users WHERE is_admin = 1)").run();
const bootstrapComplete = () => db.prepare("SELECT v FROM settings WHERE k = 'bootstrap_complete'").get()?.v === '1';

const COLORS = ['#4f46e5', '#db2777', '#0d9488', '#ea580c', '#7c3aed', '#2563eb', '#c026d3', '#16a34a'];
const pickColor = () => COLORS[Math.floor(Math.random() * COLORS.length)];

// Un nom nu ou une adresse maison (@crymios.mail = @comet.mail) désigne l'adresse telle
// qu'ENREGISTRÉE (connexion, paramètres de connexion) ; une création s'écrit en @crymios.mail.
function normalizeEmail(raw, { creation = false } = {}) {
  const email = creation ? adresseNouvelle(raw) : adresseEnregistree(raw);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  return email;
}

// Réponse d'authentification : crée une session, puis renvoie jeton + profil + clé privée enveloppée
function authPayload(user, req, res) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  const ip = req.ip || req.socket?.remoteAddress || '';
  const sid = db.prepare('INSERT INTO sessions (user_id, user_agent, ip) VALUES (?, ?, ?)').run(user.id, ua, ip).lastInsertRowid;
  return {
    token: signToken(user, sid),
    user: publicUser(user),
    encPrivateKey: user.enc_private_key || null,
    kdf: lireKdf(user),
  };
}

/**
 * Le secret d'un nouveau mot de passe, selon le client qui l'envoie.
 *  • client v2 : `kdf` est fourni et `secret` est la clé d'authentification dérivée sur
 *    l'appareil. Le serveur ne voit jamais le mot de passe, il ne peut donc plus juger
 *    de sa force : c'est le client qui l'a vérifiée (même politique, zxcvbn).
 *  • ancien client : `secret` est le mot de passe lui-même, contrôlé ici comme avant.
 * Rend `{ secret, kdf }` avec `kdf` en JSON prêt à stocker (ou null).
 */
function nouveauSecret(secret, kdf, userInputs) {
  if (kdf != null) return { secret: validerAuthKey(secret), kdf: JSON.stringify(validerKdf(kdf)) };
  assertStrongPassword(secret, userInputs);
  return { secret, kdf: null };
}

// Paramètres de dérivation d'un compte, demandés AVANT la connexion. POST et non GET :
// l'adresse ne doit pas finir dans les journaux d'URL des proxys. Une adresse inconnue
// reçoit une réponse plausible et stable (cf. kdfAvantConnexion), jamais un « inconnu ».
router.post('/prelogin', (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Adresse e-mail invalide' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  res.json({ kdf: kdfAvantConnexion(email, user) });
});

// Ce que la page de connexion doit proposer, AVANT toute session.
router.get('/options', (req, res) => {
  const bootstrapRequired = !bootstrapComplete();
  // L7 : la page d'inscription le dit avant qu'on crée le compte.
  res.json({ inscription: INSCRIPTION_OUVERTE || bootstrapRequired, bootstrapRequired, courrierHorsServeur: horsServeurActif() });
});

const inscriptionFermee = (req, res, next) => (INSCRIPTION_OUVERTE || !bootstrapComplete() ? next()
  : res.status(403).json({ error: 'Les inscriptions sont fermées sur ce serveur.', code: 'inscription_fermee' }));

router.post('/register', inscriptionFermee, validateBody(registerSchema), (req, res) => {
  const authorizedSetup = matchesBootstrapToken(req.body.bootstrapToken, BOOTSTRAP_TOKEN);
  if (!bootstrapComplete() && !authorizedSetup) {
    return res.status(403).json({ error: "Code d'installation requis pour créer le premier administrateur.", code: 'bootstrap_required' });
  }
  const email = normalizeEmail(req.body.email, { creation: true });
  const displayName = String(req.body.displayName || '').trim();
  const password = String(req.body.password || '');
  const publicKey = req.body.publicKey || null;       // SPKI base64 (généré côté client)
  const encPrivateKey = req.body.encPrivateKey || null; // JSON {salt,iv,data} enveloppé par le mot de passe

  if (!email) return res.status(400).json({ error: 'Adresse e-mail invalide' });
  if (displayName.length < 2) return res.status(400).json({ error: 'Nom trop court' });
  // Politique de mot de passe (≥ 10 car. + score zxcvbn) ; lève une AppError typée
  // captée par le middleware d'erreurs central → { error, code: 'weak_password' }.
  // Client v2 : `password` porte la clé d'authentification, la force a été vérifiée
  // sur l'appareil (cf. nouveauSecret).
  const nouveau = nouveauSecret(password, req.body.kdf, [email, displayName]);
  if (encPrivateKey) verifierEnveloppe(encPrivateKey, nouveau.kdf);

  if (adresseReservee(email)) {
    return res.status(409).json({ error: 'Cette adresse est déjà utilisée' });
  }

  const passwordHash = hashPassword(nouveau.secret);
  let info;
  db.exec('BEGIN IMMEDIATE');
  try {
    const first = !bootstrapComplete();
    if ((first && !authorizedSetup) || (!first && !INSCRIPTION_OUVERTE)) {
      db.exec('ROLLBACK');
      return res.status(403).json({ error: 'Création de compte non autorisée' });
    }
    info = db.prepare('INSERT INTO users (email, display_name, password_hash, avatar_color, public_key, enc_private_key, listed, is_admin, kdf) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run(email, displayName, passwordHash, pickColor(), publicKey, encPrivateKey, first ? 1 : 0, nouveau.kdf);
    if (first) db.prepare("INSERT INTO settings (k, v) VALUES ('bootstrap_complete', '1') ON CONFLICT(k) DO UPDATE SET v = '1'").run();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (error.errcode === 2067 || error.code?.startsWith('ERR_SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'Cette adresse est déjà utilisée' });
    throw error;
  }
  // L7 : sur un serveur qui l'impose, ce compte gardera son courrier hors du serveur.
  marquerCompteNeuf(Number(info.lastInsertRowid));
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);

  // Mail de bienvenue (non chiffré : message système informatif)
  try {
    const system = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
    if (system) {
      deliverMessage({
        senderId: system.id,
        to: [user.id],
        ...messageBienvenue({
          langue: langueBienvenue(req.body.langue, req.get('accept-language')),
          displayName,
          email,
        }),
        copyToSender: false,
      });
    }
  } catch (e) {
    console.error('welcome mail failed:', e.message);
  }

  res.status(201).json(authPayload(user, req, res));
});

router.post('/login', validateBody(loginSchema), (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  if (!email) return res.status(400).json({ error: 'Adresse e-mail invalide' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  // Un correspondant d'un AUTRE serveur Comet est une ligne `users` sans mot de passe :
  // jamais de connexion, même si un hash venait à y être écrit.
  const connectable = !!user && !user.distant_domaine && empreinteAcceptable(user.password_hash);
  const juste = verifyPassword(password, connectable ? user.password_hash : EMPREINTE_FACTICE);
  if (!connectable || !juste) {
    // Un client antérieur au KDF v2 ne se signale pas (`protocole` absent) et envoie le
    // mot de passe lui-même : il ne peut plus ouvrir un compte déjà migré. On le lui dit
    // — pour TOUT échec de ce type de client, afin que le message ne révèle pas quels
    // comptes existent ou sont migrés.
    const ancien = req.body.protocole !== 2;
    return res.status(401).json({
      error: ancien ? 'Identifiants incorrects. Si votre application n\'est pas à jour, mettez-la à jour puis réessayez.' : 'Identifiants incorrects',
    });
  }
  if (user.totp_enabled) {
    // `passkey` : ce compte a une passkey utilisable sur CE domaine ; le client peut la
    // proposer à la place du code (un client qui l'ignore demande le code, comme avant).
    return res.json({ twoFactorRequired: true, tmpToken: signTmpToken(user), passkey: passkeysIci(user.id, req) > 0 });
  }
  res.json(authPayload(user, req, res));
});

// Seconde étape : vérification du code 2FA (ou code de récupération)
router.post('/2fa/verify', (req, res) => {
  let proofUser;
  db.exec('BEGIN IMMEDIATE');
  try {
    const payload = verifyTmpToken(req.body.tmpToken);
    if (!payload) throw new AppError('Session de connexion expirée', { status: 401 });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
    if (!user || !user.totp_enabled) throw new AppError('Session invalide', { status: 401 });
    proofUser = user.id;
    assertProofAllowed(user.id, 'login');
    const code = String(req.body.code || '').trim();
    if (!(user.totp_secret && verifyTotp(user.totp_secret, code)) && !consumeRecoveryCode(user, code)) {
      throw new AppError('Code incorrect', { status: 401, code: 'mfa_incorrect' });
    }
    const response = authPayload(user, req, res);
    clearProofFailures(user.id, 'login');
    db.exec('COMMIT');
    return res.json(response);
  } catch (error) {
    if (proofUser && error.code === 'mfa_incorrect') { failedProof(proofUser, 'login'); db.exec('COMMIT'); }
    else db.exec('ROLLBACK');
    throw error;
  }
});

// Seconde étape par passkey : le défi, puis la réponse de l'authentificateur.
function utilisateurEnAttente(tmpToken) {
  const payload = verifyTmpToken(tmpToken);
  if (!payload) throw new AppError('Session de connexion expirée', { status: 401 });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id);
  if (!user || !user.totp_enabled) throw new AppError('Session invalide', { status: 401 });
  return user;
}

router.post('/2fa/passkey/options', asyncHandler(async (req, res) => {
  const user = utilisateurEnAttente(req.body?.tmpToken);
  res.json({ options: await optionsAssertion(user, req, 'connexion') });
}));

router.post('/2fa/passkey/verify', asyncHandler(async (req, res) => {
  const user = utilisateurEnAttente(req.body?.tmpToken);
  assertProofAllowed(user.id, 'login');
  // Vérification asynchrone d'abord, HORS transaction ; la consommation, elle, s'y fait.
  const examen = await examinerAssertion(user.id, 'connexion', req.body?.reponse);
  db.exec('BEGIN IMMEDIATE');
  try {
    const actuel = utilisateurEnAttente(req.body?.tmpToken); // révoqué pendant la vérification ?
    if (!consommerAssertion(examen, actuel.id)) throw new AppError('Cette passkey n’a pas été acceptée.', { status: 401, code: 'mfa_incorrect' });
    const response = authPayload(actuel, req, res);
    clearProofFailures(actuel.id, 'login');
    db.exec('COMMIT');
    return res.json(response);
  } catch (error) {
    if (error.code === 'mfa_incorrect') { failedProof(user.id, 'login'); db.exec('COMMIT'); }
    else db.exec('ROLLBACK');
    throw error;
  }
}));

router.get('/me', authRequired, (req, res) => {
  res.json({
    user: publicUser(req.user), encPrivateKey: req.user.enc_private_key || null, kdf: lireKdf(req.user),
    signPublicKey: req.user.sign_public_key || null, encSignKey: req.user.enc_sign_key || null,
    certificatCle: req.user.cert_cle_chiffrement || null,
  });
});

/**
 * Migration d'un compte vers le KDF v2, faite par le client juste après une connexion
 * à l'ancienne (la dernière fois que le mot de passe transite).
 *
 * Preuve : la session ET le mot de passe actuel. Pas de second facteur ici, alors que
 * changer de mot de passe en exige un : la session vient d'être ouverte avec ce même
 * mot de passe (et ce facteur, s'il est actif), et l'opération ne change pas le mot de
 * passe, seulement ce que le serveur en connaît. Une seule fois par compte : une fois
 * en v2, tout changement repasse par /set-password et ses preuves complètes.
 *
 * Les sessions ouvertes ne sont PAS révoquées : rien de ce qu'elles détiennent ne change.
 */
router.post('/kdf-upgrade', authRequired, (req, res) => {
  const { currentPassword, authKey, encPrivateKey } = req.body || {};
  const kdf = JSON.stringify(validerKdf(req.body?.kdf));
  validerAuthKey(authKey);
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (user.kdf) throw new AppError('Ce compte utilise déjà la connexion protégée.', { status: 409, code: 'kdf_exists' });
    assertProofAllowed(user.id, 'change');
    const ok = user.password_set && typeof currentPassword === 'string' && currentPassword.length <= 200
      && verifyPassword(currentPassword, user.password_hash);
    if (!ok) throw new AppError('Mot de passe actuel incorrect.', { status: 403, code: 'reauth_required' });
    if (user.public_key) {
      if (typeof encPrivateKey !== 'string' || !encPrivateKey || encPrivateKey.length > 64000) {
        throw new AppError('Clé privée re-scellée requise.', { code: 'keys_required' });
      }
      verifierEnveloppe(encPrivateKey, kdf);
      garderGrainePQ(user, encPrivateKey);
    }
    db.prepare('UPDATE users SET password_hash = ?, kdf = ?, enc_private_key = COALESCE(?, enc_private_key) WHERE id = ?')
      .run(hashPassword(authKey), kdf, user.public_key ? encPrivateKey : null, user.id);
    clearProofFailures(user.id, 'change');
    db.exec('COMMIT');
  } catch (error) {
    if (error.code === 'reauth_required') { failedProof(req.user.id, 'change'); db.exec('COMMIT'); }
    else db.exec('ROLLBACK');
    throw error;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ ok: true, kdf: lireKdf(user), encPrivateKey: user.enc_private_key || null });
});

// Change le mot de passe avec preuve fraîche et re-scellement de la clé existante.
// Les comptes sans mot de passe choisi nécessitent un mécanisme d'enrôlement
// indépendant ; une session bearer seule ne peut pas en définir un.
router.post('/set-password', authRequired, preuvePasskey, (req, res) => {
  const newPassword = req.body.newPassword;
  if (typeof newPassword !== 'string' || newPassword.length > 200) throw new AppError('Nouveau mot de passe invalide');
  const nouveau = nouveauSecret(newPassword, req.body.kdf, [req.user.email, req.user.display_name]);
  req.body.currentPassword ??= req.body.oldPassword;
  const result = securityChange(req, (user) => {
    db.prepare('UPDATE users SET password_hash = ?, password_set = 1, enc_private_key = ?, kdf = ? WHERE id = ?')
      .run(hashPassword(nouveau.secret), req.body.encPrivateKey || user.enc_private_key, nouveau.kdf, user.id);
    // Comme les sessions : une box reliée avant ne lit plus rien tant qu'on ne l'a pas reprise.
    suspendreBox(user.id);
    return { ok: true };
  }, { validate(user) {
    if (user.public_key && (typeof req.body.encPrivateKey !== 'string' || !req.body.encPrivateKey || req.body.encPrivateKey.length > 64000)) {
      throw new AppError('Clé privée re-scellée avec le nouveau mot de passe requise.', { code: 'keys_required' });
    }
    if (user.public_key) verifierEnveloppe(req.body.encPrivateKey, nouveau.kdf);
    garderGrainePQ(user, req.body.encPrivateKey);
  } });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

// Réinitialisation DESTRUCTIVE du mot de passe Comet (E2EE). À utiliser quand
// l'utilisateur a OUBLIÉ son mot de passe Comet : sa clé privée RSA est enveloppée par
// ce mot de passe (cf. client/src/crypto.js) → sans lui, IMPOSSIBLE de la déchiffrer,
// donc impossible de re-sceller ses mails. On repart d'une clé NEUVE (fournie par le
// client, scellée avec le nouveau mot de passe) ; du coup TOUS les mails existants
// (leur clé AES est enveloppée pour l'ANCIENNE clé publique) deviennent illisibles →
// on PURGE la boîte de l'utilisateur. Irréversible : gardé derrière une confirmation
// explicite (confirm === true) côté serveur ET côté client. On NE touche PAS aux mails
// des autres : seules les vues personnelles de CET utilisateur sont supprimées ; les
// lignes `messages` partagées restent lisibles pour les autres destinataires (leur
// propre clé). C'est le mot de passe
// de CHIFFREMENT Comet qu'on réinitialise, distinct de l'identifiant de connexion.
router.post('/reset-password', authRequired, preuvePasskey, (req, res) => {
  const { newPassword, publicKey, encPrivateKey } = req.body || {};
  if (req.body?.confirm !== true) {
    return res.status(400).json({ error: 'Confirmation explicite requise (opération destructive).', code: 'confirm_required' });
  }
  if (typeof publicKey !== 'string' || !publicKey || publicKey.length > 8000
    || typeof encPrivateKey !== 'string' || !encPrivateKey || encPrivateKey.length > 64000) {
    return res.status(400).json({ error: 'Nouvelle clé de chiffrement manquante.', code: 'keys_missing' });
  }
  if (typeof newPassword !== 'string' || newPassword.length > 200) throw new AppError('Nouveau mot de passe invalide');
  const nouveau = nouveauSecret(newPassword, req.body.kdf, [req.user.email, req.user.display_name]);
  verifierEnveloppe(encPrivateKey, nouveau.kdf);

  const result = securityChange(req, (user) => {
    const uid = user.id;
    // Purge la boîte de CET utilisateur : ses copies (inbox/envoyés/brouillons/archive/
    // corbeille), ses clés de message enveloppées (inutilisables sans l'ancienne clé),
    // ses lignes destinataire et ses pièces jointes hors-ligne. On NE supprime PAS les
    // lignes `messages` (partagées) → les autres destinataires gardent leur copie.
    const purged = db.prepare('DELETE FROM mail_items WHERE user_id = ?').run(uid).changes;
    db.prepare('DELETE FROM message_keys WHERE user_id = ?').run(uid);
    db.prepare('DELETE FROM recipients WHERE user_id = ?').run(uid);
    db.prepare('DELETE FROM attachments WHERE recipient_id = ?').run(uid);
    // Nouvelle identité de chiffrement + nouveau mot de passe (déjà scellé côté client).
    db.prepare('UPDATE users SET password_hash = ?, password_set = 1, public_key = ?, enc_private_key = ?, kdf = ? WHERE id = ?')
      .run(hashPassword(String(nouveau.secret)), publicKey, encPrivateKey, nouveau.kdf, uid);
    suspendreBox(uid);
    return { ok: true, purged };
  }, { proof: 'recovery-reset' });
  // Journalisation (jamais silencieux) : une réinitialisation détruit du courrier.
  console.warn(`[reset-password] user #${result.user.id}: boîte purgée (${result.data.purged} éléments), identité remplacée.`);
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

// ── Configuration 2FA ───────────────────────────────────────────────────────
router.post('/2fa/setup', authRequired, preuvePasskey, (req, res) => {
  const result = securityChange(req, (user) => {
    const secret = generateSecret();
    db.prepare('UPDATE users SET pending_totp_secret = ?, pending_totp_until = ? WHERE id = ?').run(secret, Date.now() + 600_000, user.id);
    return { secret, otpauth: otpauthUri(secret, user.email) };
  });
  res.json({ ...result.data, ...authPayload(result.user, req, res), setupToken: enrollmentToken(result.user) });
});

router.post('/2fa/enable', authRequired, (req, res) => {
  const result = securityChange(req, (user) => {
    const recovery = generateRecoveryCodes();
    db.prepare('UPDATE users SET totp_secret = pending_totp_secret, totp_enabled = 1, pending_totp_secret = NULL, pending_totp_until = NULL, recovery_codes = ? WHERE id = ?')
      .run(JSON.stringify(recovery.map((code) => hashPassword(code))), user.id);
    return { ok: true, recoveryCodes: recovery };
  }, { proof: 'enrollment' });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

router.post('/2fa/disable', authRequired, preuvePasskey, (req, res) => {
  req.body.currentPassword ??= req.body.password;
  req.body.currentCode ??= req.body.code;
  const result = securityChange(req, (user) => {
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, pending_totp_secret = NULL, pending_totp_until = NULL, recovery_codes = NULL WHERE id = ?').run(user.id);
    return { ok: true };
  }, { validate(user) {
    // Sans code, une passkey resterait le seul second facteur : une app Android d'avant les
    // passkeys, ou un téléphone qui n'en gère pas, ne pourrait plus ouvrir le compte.
    if (nombrePasskeys(user.id)) {
      throw new AppError('Supprimez d’abord vos passkeys : elles s’ajoutent au code, elles ne le remplacent pas encore.', { status: 409, code: 'passkeys_actives' });
    }
  } });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

// ── Passkeys (second facteur, à côté du code) ──────────────────────────────────
router.get('/passkeys', authRequired, (req, res) => {
  res.json({ passkeys: listerPasskeys(req.user.id, req) });
});

router.post('/passkeys/options-ajout', authRequired, asyncHandler(async (req, res) => {
  if (!req.user.totp_enabled) {
    throw new AppError('Activez d’abord la double authentification par code : une passkey s’y ajoute.', { status: 409, code: 'totp_requis' });
  }
  res.json({ options: await optionsAjout(req.user, req) });
}));

// Le défi d'une preuve par passkey, avant un changement sensible (champ `currentPasskey`).
router.post('/passkeys/options-preuve', authRequired, asyncHandler(async (req, res) => {
  res.json({ options: await optionsAssertion(req.user, req, 'preuve') });
}));

router.post('/passkeys', authRequired, preuvePasskey, asyncHandler(async (req, res) => {
  if (!req.user.totp_enabled) {
    throw new AppError('Activez d’abord la double authentification par code : une passkey s’y ajoute.', { status: 409, code: 'totp_requis' });
  }
  const examen = await examinerAjout(req.user, req, req.body?.reponse);
  const result = securityChange(req, (user) => ({ ok: true, id: enregistrerPasskey(user.id, examen, req.body?.nom) }), {
    validate(user) {
      if (!user.totp_enabled) throw new AppError('Activez d’abord la double authentification par code.', { status: 409, code: 'totp_requis' });
    },
  });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
}));

router.post('/passkeys/supprimer', authRequired, preuvePasskey, (req, res) => {
  const id = Number(req.body?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError('Passkey invalide');
  const result = securityChange(req, (user) => { supprimerPasskey(user.id, id); return { ok: true }; });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

// Provisionnement paresseux des clés E2EE (comptes de démo / existants sans clés)
router.post('/keys', authRequired, (req, res) => {
  const { publicKey, encPrivateKey } = req.body;
  if (typeof publicKey !== 'string' || !publicKey || publicKey.length > 8000
    || typeof encPrivateKey !== 'string' || !encPrivateKey || encPrivateKey.length > 64000) return res.status(400).json({ error: 'Clés manquantes' });
  const result = securityChange(req, (user) => {
    db.prepare('UPDATE users SET public_key = ?, enc_private_key = ? WHERE id = ?').run(publicKey, encPrivateKey, user.id);
    return { ok: true };
  }, { proof: 'initial-keys', validate(user) {
    if (user.public_key) throw new AppError('Clés déjà définies', { status: 409, code: 'keys_exist' });
    verifierEnveloppe(encPrivateKey, user.kdf);
  } });
  res.json({ ...result.data, ...authPayload(result.user, req, res) });
});

router.post('/logout', authRequired, (req, res) => {
  if (req.sessionId) db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(req.sessionId, req.user.id);
  res.json({ ok: true });
});

// Profil (signature professionnelle)
router.patch('/profile', authRequired, (req, res) => {
  if (typeof req.body.signature === 'string') {
    db.prepare('UPDATE users SET signature = ? WHERE id = ?').run(req.body.signature.slice(0, 2000), req.user.id);
  }
  if (req.body.away && typeof req.body.away === 'object') {
    const a = req.body.away;
    db.prepare('UPDATE users SET away_enabled = ?, away_message = ?, away_until = ? WHERE id = ?')
      .run(a.enabled ? 1 : 0, String(a.message || '').slice(0, 1000), a.until || null, req.user.id);
  }
  if (['available', 'busy', 'away'].includes(req.body.presence)) {
    db.prepare('UPDATE users SET presence = ? WHERE id = ?').run(req.body.presence, req.user.id);
  }
  if (typeof req.body.jobTitle === 'string') db.prepare('UPDATE users SET job_title = ? WHERE id = ?').run(req.body.jobTitle.slice(0, 100), req.user.id);
  if (typeof req.body.department === 'string') db.prepare('UPDATE users SET department = ? WHERE id = ?').run(req.body.department.slice(0, 100), req.user.id);
  if (typeof req.body.listed === 'boolean') db.prepare('UPDATE users SET listed = ? WHERE id = ?').run(req.body.listed ? 1 : 0, req.user.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(u) });
});

// ── Sessions / appareils connectés ──────────────────────────────────────────
router.get('/sessions', authRequired, (req, res) => {
  const rows = db.prepare('SELECT id, user_agent, ip, created_at, last_seen FROM sessions WHERE user_id = ? ORDER BY last_seen DESC').all(req.user.id);
  res.json({
    sessions: rows.map((s) => ({
      id: s.id, userAgent: s.user_agent, ip: s.ip, createdAt: s.created_at, lastSeen: s.last_seen,
      current: s.id === req.sessionId,
    })),
  });
});

router.delete('/sessions/:id', authRequired, (req, res) => {
  const info = db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Session introuvable' });
  res.json({ ok: true });
});

router.post('/sessions/revoke-others', authRequired, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.sessionId || 0);
  res.json({ ok: true });
});

export default router;
