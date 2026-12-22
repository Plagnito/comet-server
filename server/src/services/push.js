// =============================================================================
//  NOTIFICATIONS BUREAU (Web Push) — quand Comet n'est PAS ouvert
// -----------------------------------------------------------------------------
//  Comet savait déjà prévenir en direct par WebSocket, mais uniquement tant qu'un
//  onglet restait ouvert. Fermé le navigateur, plus rien n'arrivait — or c'est
//  exactement là qu'une notification sert. Web Push comble ce trou : le navigateur
//  (via son service de push) réveille le service worker même application fermée.
//
//  🔴 RÈGLE ANTI-DOUBLON : on pousse UNIQUEMENT si l'utilisateur n'a aucun socket
//  ouvert. Comet ouvert → WebSocket (et la notification in-app existante) ; Comet
//  fermé → push. Sans cette règle, un utilisateur avec l'onglet en arrière-plan
//  recevrait DEUX notifications pour un seul mail.
//
//  🔐 E2EE : le serveur ne peut PAS lire un mail, et la charge du push ne contient
//  donc ni expéditeur ni objet — juste « nouveau message ». Ce n'est pas une
//  limitation qu'on subit, c'est la garantie du produit : un service de push tiers
//  (Google, Mozilla, Apple) voit passer la charge, il ne doit rien y apprendre.
//
//  Sans clés VAPID configurées, le module reste INERTE et le dit dans son état :
//  aucune promesse creuse, aucune erreur au démarrage.
// =============================================================================

import webpush from 'web-push';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import { db } from '../db.js';

const SUBJECT = process.env.COMET_PUSH_SUBJECT || 'mailto:support@comet.mail';
const PUBLIC_KEY = process.env.COMET_VAPID_PUBLIC || '';
const PRIVATE_KEY = process.env.COMET_VAPID_PRIVATE || '';

let configured = false;
if (PUBLIC_KEY && PRIVATE_KEY) {
  try { webpush.setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY); configured = true; }
  catch { configured = false; }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint   TEXT NOT NULL UNIQUE,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
`);
// 'web' : abonnement d'un navigateur (liste fermée de services) ; 'unifiedpush' : le
// distributeur choisi par l'utilisateur sur Android. Les lignes existantes sont toutes
// des abonnements de navigateur : la valeur par défaut les étiquette justement.
if (!db.prepare('PRAGMA table_info(push_subscriptions)').all().some((c) => c.name === 'genre')) {
  db.exec("ALTER TABLE push_subscriptions ADD COLUMN genre TEXT NOT NULL DEFAULT 'web'");
}

export const isConfigured = () => configured;
export const publicKey = () => (configured ? PUBLIC_KEY : null);

// État HONNÊTE, pour l'UI : « activable » n'est pas « activé ».
export function status(userId) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(userId).n;
  const up = db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ? AND genre = 'unifiedpush'").get(userId).n;
  return {
    configured,
    publicKey: publicKey(),
    subscriptions: n,
    unifiedpush: up,
    reason: configured ? null : 'Notifications hors application indisponibles : le serveur n\'a pas de clés VAPID configurées.',
  };
}

// ── Où le serveur accepte d'envoyer (SSRF) ──────────────────────────────────
// L'`endpoint` est fourni par le navigateur, donc par n'importe quel compte : c'est NOTRE
// serveur qui y envoie un POST HTTPS à chaque courrier reçu. Sans garde, un compte lui
// faisait viser la box, une autre machine du réseau ou un service local, à volonté (il
// suffit de s'écrire à soi-même), et la suppression des abonnements qui répondent 404/410
// servait d'oracle pour sonder ces hôtes.
//
// Un vrai abonnement Web Push pointe TOUJOURS vers le service de push du navigateur. On
// n'accepte donc que ces services-là, en HTTPS sur le port standard. Un filtrage
// d'adresses IP ne suffirait pas : c'est la bibliothèque web-push qui résout le nom, et
// le contrôle et la connexion ne verraient pas forcément la même adresse.
// COMET_PUSH_HOTES_SUPPLEMENTAIRES (liste séparée par des virgules) ajoute un service
// auto-hébergé (par ex. un distributeur UnifiedPush), sous la responsabilité de l'admin.
const SERVICES_PUSH = [
  'fcm.googleapis.com', 'android.googleapis.com',            // Chrome, Edge (Android), Brave, Opera…
  'updates.push.services.mozilla.com', 'push.services.mozilla.com', // Firefox
  '.notify.windows.com',                                      // Edge (Windows)
  'web.push.apple.com', '.push.apple.com',                     // Safari
];
const servicesAdmis = () => [
  ...SERVICES_PUSH,
  ...String(process.env.COMET_PUSH_HOTES_SUPPLEMENTAIRES || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
];

export function endpointAdmis(endpoint) {
  let u;
  try { u = new URL(String(endpoint || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const hote = u.hostname.toLowerCase();
  return servicesAdmis().some((s) => (s.startsWith('.') ? hote.endsWith(s) && hote.length > s.length : hote === s));
}

// ── UnifiedPush : le distributeur choisi par l'utilisateur (chantier B4) ─────
// Sur Android, l'application recevait le courrier par une connexion permanente (et la
// notification permanente qu'Android impose), faute de vouloir passer par Google.
// UnifiedPush ouvre une troisième voie : l'utilisateur choisit LUI-MÊME son
// distributeur (ntfy, un serveur auto-hébergé, plus tard sa box), et notre serveur y
// envoie un message Web Push chiffré (RFC 8291) qui ne dit rien d'autre que « réveille-toi ».
//
// L'endpoint pointe donc vers un hôte QUELCONQUE, choisi par le compte : la liste fermée
// des services de push des navigateurs ne s'applique pas. La garde SSRF devient :
//  - HTTPS sur le port 443, sans identifiants, sans adresse IP littérale ni nom sans point ;
//  - la résolution DNS est faite PAR NOUS, au moment même de la connexion (option
//    `lookup` de https.request) : l'adresse vérifiée est celle à laquelle on se connecte,
//    un DNS qui change de réponse entre le contrôle et l'envoi ne gagne rien ;
//  - une seule adresse privée, locale ou réservée dans la réponse suffit à tout refuser ;
//  - aucune redirection suivie, délai de 10 s, réponse jamais relue ni renvoyée au compte ;
//  - au plus MAX_UNIFIEDPUSH abonnements par compte.
export const MAX_UNIFIEDPUSH = 5;

const RESERVEES = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) RESERVEES.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) RESERVEES.addSubnet(a, p, 'ipv6');

// Vrai si l'adresse est joignable sur l'Internet public, faux pour tout le reste
// (privé, boucle locale, lien local, CGNAT, documentation, multidiffusion…).
export function adressePublique(adresse) {
  let ip = String(adresse || '').toLowerCase();
  const famille = net.isIP(ip);
  if (!famille) return false;
  if (famille === 6) {
    // ::ffff:10.0.0.1 et ::ffff:a00:1 désignent une adresse IPv4 : on juge celle-là.
    const m = ip.match(/^::ffff:(?:0:)?((?:\d+\.){3}\d+)$/);
    if (m) return adressePublique(m[1]);
    const h = ip.match(/^::ffff:(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (h) { const n = (parseInt(h[1], 16) << 16 | parseInt(h[2], 16)) >>> 0; return adressePublique([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')); }
    return !RESERVEES.check(ip, 'ipv6');
  }
  return !RESERVEES.check(ip, 'ipv4');
}

export function endpointUnifiedPushAdmis(endpoint) {
  const texte = String(endpoint || '');
  if (!texte || texte.length > 1000) return false;
  let u;
  try { u = new URL(texte); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const hote = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!hote || net.isIP(hote.replace(/^\[|\]$/g, '')) || !hote.includes('.')) return false;
  if (hote === 'localhost' || hote.endsWith('.localhost') || hote.endsWith('.local') || hote.endsWith('.internal')) return false;
  return true;
}

// Clés de chiffrement fournies par l'appareil : point P-256 non compressé (65 octets) et
// secret d'authentification (16 octets), en base64url. Une clé malformée ferait échouer
// chaque envoi : on la refuse dès l'abonnement.
function clesValides(p256dh, auth) {
  const octets = (s) => (/^[A-Za-z0-9_-]+={0,2}$/.test(s) ? Buffer.from(s, 'base64url') : Buffer.alloc(0));
  const k = octets(p256dh), a = octets(auth);
  return k.length === 65 && k[0] === 4 && a.length === 16;
}

// Résolution DNS épinglée : appelée par https.request au moment de se connecter.
export function lookupPublic(resoudre = dns.lookup) {
  return (hote, options, rappel) => {
    if (typeof options === 'function') { rappel = options; options = {}; }
    resoudre(hote, { all: true }, (err, adresses) => {
      if (err) return rappel(err);
      const liste = (adresses || []).filter((x) => x && x.address);
      if (!liste.length || liste.some((x) => !adressePublique(x.address))) {
        const e = new Error('Adresse non publique refusée.'); e.code = 'PUSH_ADRESSE_REFUSEE';
        return rappel(e);
      }
      if (options && options.all) return rappel(null, liste);
      return rappel(null, liste[0].address, liste[0].family);
    });
  };
}

// Envoi d'un message Web Push chiffré vers un distributeur UnifiedPush. Rend le code
// HTTP (ou 0 si la connexion a échoué / a été refusée).
export async function envoyerUnifiedPush(sub, corps, { resoudre, transport = https } = {}) {
  if (!endpointUnifiedPushAdmis(sub.endpoint)) return 0;
  const d = webpush.generateRequestDetails(sub, corps, { TTL: 3600, urgency: 'high' });
  return new Promise((resolve) => {
    let fini = false;
    const finir = (code) => { if (!fini) { fini = true; resolve(code); } };
    const req = transport.request(d.endpoint, {
      method: d.method, headers: d.headers, lookup: lookupPublic(resoudre), timeout: 10_000,
    }, (res) => { res.resume(); res.on('end', () => finir(res.statusCode)); res.on('error', () => finir(res.statusCode)); });
    req.on('timeout', () => req.destroy(new Error('délai')));
    req.on('error', () => finir(0));
    req.end(d.body);
  });
}

// L'abonnement est identifié par son `endpoint` (unique par navigateur+appareil).
// Idempotent : se réabonner depuis le même navigateur ne crée pas de doublon.
export function subscribe(userId, sub, { genre = 'web' } = {}) {
  const endpoint = String(sub?.endpoint || '');
  const p256dh = String(sub?.keys?.p256dh || '');
  const auth = String(sub?.keys?.auth || '');
  if (!endpoint || !p256dh || !auth) return { ok: false, error: 'Abonnement incomplet.' };
  if (genre === 'unifiedpush') {
    if (!endpointUnifiedPushAdmis(endpoint)) {
      return { ok: false, error: 'Adresse du distributeur refusée : elle doit être publique, en HTTPS.', code: 'push_endpoint_refuse' };
    }
    if (!clesValides(p256dh, auth)) return { ok: false, error: 'Clés de chiffrement de l’appareil invalides.', code: 'push_cles_invalides' };
    const deja = db.prepare('SELECT user_id, genre FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
    const n = db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ? AND genre = 'unifiedpush'").get(userId).n;
    if (!(deja && deja.user_id === userId) && n >= MAX_UNIFIEDPUSH) {
      return { ok: false, error: `Au plus ${MAX_UNIFIEDPUSH} appareils UnifiedPush par compte : retirez-en un d’abord.`, code: 'push_trop' };
    }
  } else if (genre !== 'web') {
    return { ok: false, error: 'Genre d’abonnement inconnu.' };
  } else if (endpoint.length > 2048 || !endpointAdmis(endpoint)) {
    return { ok: false, error: 'Service de notifications non reconnu.', code: 'push_endpoint_refuse' };
  }
  db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, genre) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, genre = excluded.genre`)
    .run(userId, endpoint, p256dh, auth, genre);
  return { ok: true };
}

export function unsubscribe(userId, endpoint) {
  const r = db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, String(endpoint || ''));
  return { ok: true, removed: r.changes };
}

// Envoi. Un abonnement mort (404/410) est SUPPRIMÉ : garder des endpoints périmés
// ferait grossir la table et échouer chaque envoi pour rien.
//
// `genres` restreint l'envoi : quand l'utilisateur a Comet ouvert quelque part, on ne
// réveille que ses téléphones UnifiedPush (un autre appareil), jamais un navigateur qui
// doublerait la notification de la page.
export async function pushToUser(userId, payload, { genres = null, ...options } = {}) {
  if (!configured) return { sent: 0, skipped: 'non configuré' };
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId)
    .filter((s) => !genres || genres.includes(s.genre || 'web'));
  if (!subs.length) return { sent: 0, skipped: 'aucun abonnement' };
  const body = JSON.stringify(payload || {});
  let sent = 0, dropped = 0;
  await Promise.all(subs.map(async (s) => {
    // Un abonnement enregistré AVANT la garde peut viser n'importe quoi : il est retiré
    // sans qu'aucune requête ne parte.
    if (s.genre === 'unifiedpush') {
      // Le téléphone n'a besoin que d'un signal : la charge, chiffrée, ne dit rien de plus.
      const code = await envoyerUnifiedPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ type: payload?.type || 'mail' }), options);
      if (code >= 200 && code < 300) sent++;
      else if (code === 404 || code === 410) { db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id); dropped++; }
      return;
    }
    if (!endpointAdmis(s.endpoint)) { db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id); dropped++; return; }
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: 3600 });
      sent++;
    } catch (e) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) { db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id); dropped++; }
    }
  }));
  return { sent, dropped };
}

// La charge d'un nouveau mail. Volontairement PAUVRE : rien à apprendre pour le
// service de push qui la relaie (cf. E2EE ci-dessus).
export function newMailPayload(kind) {
  return {
    type: 'mail',
    title: 'Crymios — nouveau message',
    body: kind === 'ext' ? 'Un message est arrivé dans une boîte externe.' : 'Vous avez reçu un courrier chiffré.',
    tag: 'comet-mail',
    url: '/',
  };
}
