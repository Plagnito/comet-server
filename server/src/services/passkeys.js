// Passkeys (WebAuthn) — étape 1 : un SECOND FACTEUR, à côté du code TOTP.
//
// Ce qu'une passkey fait ici : prouver, après le mot de passe, qu'on tient l'appareil
// (connexion, ou preuve avant un changement sensible). Ce qu'elle ne fait PAS : déverrouiller
// le courrier. La clé privée reste scellée par le mot de passe (KDF v2) ; une passkey qui
// la déverrouillerait demande l'extension PRF (étape 2).
//
// Pourquoi le TOTP reste obligatoire pour en ajouter une : une app Android d'avant les passkeys,
// ou un téléphone qui n'a pas de quoi s'en servir (Android 13 et avant), ne connaît que le code.
// Un compte protégé par une passkey SEULE ne pourrait plus s'y connecter. La passkey s'ajoute
// donc au code, elle ne le remplace pas (cf. routes/auth.js, /2fa/disable refusé s'il en reste).
//
// Une passkey est liée à un nom de domaine (le « rpID »). Il est déduit de l'adresse publique
// de la requête (COMET_BASE_URL et COMET_AUTRES_ADRESSES, cf. util/adresse-publique.js) : une
// passkey créée sur crymios.<domaine> ne sert pas sur comet.<domaine>. Chaque passkey garde
// le rpID sous lequel elle est née, et seules celles du domaine courant sont proposées.
import { createHmac } from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import { db } from '../db.js';
import { JWT_SECRET } from '../config.js';
import { baseUrl } from '../util/adresse-publique.js';
import { originesAndroid } from './app-android.js';
import { AppError } from '../util/errors.js';

const DUREE_DEFI = 5 * 60_000;
const MAX_PAR_COMPTE = 10;
const USAGES = new Set(['connexion', 'preuve', 'ajout']);

db.exec(`
  CREATE TABLE IF NOT EXISTS passkeys (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key    TEXT NOT NULL,
    counter       INTEGER NOT NULL DEFAULT 0,
    transports    TEXT,
    rp_id         TEXT NOT NULL,
    nom           TEXT NOT NULL DEFAULT '',
    sauvegardee   INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);
  -- Un défi par compte et par usage, à usage UNIQUE : supprimé dès qu'une réponse est
  -- examinée, réussie ou non. Les passkeys synchronisées gardent souvent leur compteur à 0 :
  -- c'est ce défi consommé, et non le compteur, qui empêche de rejouer une réponse captée.
  CREATE TABLE IF NOT EXISTS passkey_challenges (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    usage     TEXT NOT NULL,
    challenge TEXT NOT NULL,
    rp_id     TEXT NOT NULL,
    origine   TEXT NOT NULL,
    expire    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_passkey_challenges_user ON passkey_challenges(user_id, usage);
`);

// Quelques authentificateurs courants, pour nommer une passkey sans rien demander.
const NOMS_AAGUID = {
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Gestionnaire de mots de passe Google',
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Trousseau iCloud',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
};

/** Le domaine et l'origine attendus pour CETTE requête. */
export function partieConfiante(req) {
  const u = new URL(baseUrl(req));
  return { origine: u.origin, rpID: u.hostname };
}

// Les origines admises pour un défi : l'adresse du serveur sous laquelle il a été demandé, et les
// applications Android déclarées (cf. services/app-android.js). Le domaine (rpID), lui, reste
// exactement celui du défi, d'où que vienne la réponse.
const originesAdmises = (defi) => [defi.origine, ...originesAndroid()];

// Identifiant opaque de l'utilisateur, remis à l'authentificateur : stable (une nouvelle
// passkey remplace l'ancienne sur le même appareil au lieu de s'y ajouter) et sans rien
// révéler (ni adresse ni numéro de compte en clair).
const identifiantOpaque = (userId) => createHmac('sha256', JWT_SECRET).update(`crymios-passkey:${userId}`).digest().subarray(0, 32);

const lignes = (userId, rpID) => db.prepare('SELECT * FROM passkeys WHERE user_id = ? AND rp_id = ? ORDER BY id').all(userId, rpID);
const transports = (p) => { try { const t = JSON.parse(p.transports || '[]'); return Array.isArray(t) ? t : []; } catch { return []; } };

export const nombrePasskeys = (userId) => db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(userId).n;
export const passkeysIci = (userId, req) => lignes(userId, partieConfiante(req).rpID).length;

export function listerPasskeys(userId, req) {
  const { rpID } = partieConfiante(req);
  return db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY id').all(userId).map((p) => ({
    id: p.id, nom: p.nom, creee: p.created_at, derniereUtilisation: p.last_used_at,
    sauvegardee: !!p.sauvegardee, ici: p.rp_id === rpID, domaine: p.rp_id,
  }));
}

function memoriserDefi(userId, usage, challenge, { rpID, origine }) {
  if (!USAGES.has(usage)) throw new Error(`usage inconnu : ${usage}`);
  db.prepare('DELETE FROM passkey_challenges WHERE expire < ?').run(Date.now());
  db.prepare('DELETE FROM passkey_challenges WHERE user_id = ? AND usage = ?').run(userId, usage);
  db.prepare('INSERT INTO passkey_challenges (user_id, usage, challenge, rp_id, origine, expire) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, usage, challenge, rpID, origine, Date.now() + DUREE_DEFI);
}

// Retire le défi en attente et le rend : on ne l'examine qu'une fois.
function prendreDefi(userId, usage) {
  const defi = db.prepare('SELECT * FROM passkey_challenges WHERE user_id = ? AND usage = ? ORDER BY id DESC LIMIT 1').get(userId, usage);
  if (!defi) return null;
  db.prepare('DELETE FROM passkey_challenges WHERE id = ?').run(defi.id);
  return defi.expire >= Date.now() ? defi : null;
}

/** Options pour créer une passkey (navigator.credentials.create). */
export async function optionsAjout(user, req) {
  const pc = partieConfiante(req);
  if (nombrePasskeys(user.id) >= MAX_PAR_COMPTE) {
    throw new AppError(`${MAX_PAR_COMPTE} passkeys au plus par compte : supprimez-en une d'abord.`, { status: 409, code: 'passkeys_trop' });
  }
  const options = await generateRegistrationOptions({
    rpName: 'Crymios',
    rpID: pc.rpID,
    userID: identifiantOpaque(user.id),
    userName: user.email,
    userDisplayName: user.display_name || user.email,
    attestationType: 'none',
    excludeCredentials: lignes(user.id, pc.rpID).map((p) => ({ id: p.credential_id, transports: transports(p) })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
  memoriserDefi(user.id, 'ajout', options.challenge, pc);
  return options;
}

/**
 * Examine la réponse de création AVANT la transaction de preuve (la vérification est
 * asynchrone ; une transaction SQLite ne doit pas rester ouverte pendant un `await`).
 * Rend la passkey prête à enregistrer, ou lève une erreur 400.
 */
export async function examinerAjout(user, req, reponse) {
  const defi = prendreDefi(user.id, 'ajout');
  if (!defi) throw new AppError('La demande a expiré. Recommencez l’ajout de la passkey.', { code: 'passkey_expiree' });
  let resultat;
  try {
    resultat = await verifyRegistrationResponse({
      response: reponse, expectedChallenge: defi.challenge, expectedOrigin: originesAdmises(defi),
      expectedRPID: defi.rp_id, requireUserVerification: false,
    });
  } catch {
    resultat = null;
  }
  if (!resultat?.verified || !resultat.registrationInfo) {
    throw new AppError('Cette passkey n’a pas pu être vérifiée.', { code: 'passkey_refusee' });
  }
  const info = resultat.registrationInfo;
  return {
    credentialId: info.credential.id,
    publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
    counter: info.credential.counter || 0,
    transports: JSON.stringify(Array.isArray(reponse?.response?.transports) ? reponse.response.transports.slice(0, 8).map(String) : []),
    rpID: defi.rp_id,
    sauvegardee: info.credentialBackedUp ? 1 : 0,
    nomPropose: NOMS_AAGUID[info.aaguid] || '',
  };
}

/** Enregistre une passkey examinée (dans la transaction de securityChange). */
export function enregistrerPasskey(userId, examen, nom) {
  if (db.prepare('SELECT 1 FROM passkeys WHERE credential_id = ?').get(examen.credentialId)) {
    throw new AppError('Cette passkey est déjà enregistrée.', { status: 409, code: 'passkey_existe' });
  }
  const propre = String(nom || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
  const info = db.prepare('INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, rp_id, nom, sauvegardee) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(userId, examen.credentialId, examen.publicKey, examen.counter, examen.transports, examen.rpID, propre || examen.nomPropose || 'Passkey', examen.sauvegardee);
  return Number(info.lastInsertRowid);
}

/** Options pour utiliser une passkey (navigator.credentials.get) : connexion ou preuve. */
export async function optionsAssertion(user, req, usage) {
  const pc = partieConfiante(req);
  const miennes = lignes(user.id, pc.rpID);
  if (!miennes.length) throw new AppError('Aucune passkey de ce compte n’est utilisable ici.', { status: 404, code: 'passkey_absente' });
  const options = await generateAuthenticationOptions({
    rpID: pc.rpID,
    allowCredentials: miennes.map((p) => ({ id: p.credential_id, transports: transports(p) })),
    userVerification: 'preferred',
  });
  memoriserDefi(user.id, usage, options.challenge, pc);
  return options;
}

/**
 * Vérifie une réponse de passkey HORS transaction (asynchrone). Ne lève jamais pour une
 * mauvaise réponse : rend `null`, et c'est l'appelant qui compte l'échec. Le résultat ne
 * vaut preuve qu'une fois passé par `consommerAssertion`, dans la transaction.
 */
export async function examinerAssertion(userId, usage, reponse) {
  const defi = prendreDefi(userId, usage);
  if (!defi || !reponse || typeof reponse.id !== 'string' || reponse.id.length > 1400) return null;
  const passkey = db.prepare('SELECT * FROM passkeys WHERE credential_id = ? AND user_id = ? AND rp_id = ?').get(reponse.id, userId, defi.rp_id);
  if (!passkey) return null;
  try {
    const resultat = await verifyAuthenticationResponse({
      response: reponse, expectedChallenge: defi.challenge, expectedOrigin: originesAdmises(defi), expectedRPID: defi.rp_id,
      credential: { id: passkey.credential_id, publicKey: Buffer.from(passkey.public_key, 'base64url'), counter: passkey.counter, transports: transports(passkey) },
      requireUserVerification: false,
    });
    if (!resultat.verified) return null;
    return { userId, passkeyId: passkey.id, counter: passkey.counter, newCounter: resultat.authenticationInfo.newCounter };
  } catch {
    return null;
  }
}

/**
 * Fait valoir une assertion examinée, dans la transaction de preuve. Échoue si la passkey a
 * été supprimée entre-temps ou si une autre requête l'a fait valoir depuis (compteur bougé).
 */
export function consommerAssertion(examen, userId) {
  if (!examen || examen.userId !== userId) return false;
  return db.prepare("UPDATE passkeys SET counter = ?, last_used_at = datetime('now') WHERE id = ? AND user_id = ? AND counter = ?")
    .run(examen.newCounter, examen.passkeyId, userId, examen.counter).changes === 1;
}

export function supprimerPasskey(userId, id) {
  const info = db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(Number(id), userId);
  if (!info.changes) throw new AppError('Passkey introuvable.', { status: 404, code: 'passkey_introuvable' });
}

/**
 * Middleware : si la requête apporte une passkey comme preuve (`currentPasskey`), la vérifie
 * avant d'entrer dans securityChange (qui est synchrone) et dépose le résultat dans
 * `req.preuvePasskey`. Une mauvaise passkey n'arrête rien ici : la preuve manquera, et
 * securityChange refusera en comptant l'échec, comme pour un mauvais code.
 */
export function preuvePasskey(req, res, next) {
  const reponse = req.body?.currentPasskey;
  if (!reponse || !req.user) return next();
  examinerAssertion(req.user.id, 'preuve', reponse)
    .then((examen) => { req.preuvePasskey = examen; next(); })
    .catch(next);
}
