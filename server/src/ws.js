import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  getRoom, addParticipant, removeParticipant, setConfig,
  banKeyForUser, banKeyForGuest, revokeGuestInvitations,
} from './services/confrooms.js';
import { JWT_SECRET as SECRET } from './config.js';
import { db } from './db.js';
import { userForSession } from './auth.js';
import { visiblesPar, audienceDe, ontEchange, orgDe, voit } from './services/visibilite.js';
import { accueillirTunnel, accueillirCanal, signalerBox, definirNotificateur } from './services/box.js';

// Taille maximale d'un message WebSocket (une offre SDP fait quelques Ko) et débit
// maximal par socket : au-delà, les messages sont ignorés.
export const TAILLE_MAX_MESSAGE = 64 * 1024;
export const MESSAGES_MAX = 200;           // par fenêtre de...
export const FENETRE_MS = 10_000;           // ...10 secondes
export const AUTH_DELAI_MS = 10_000;        // délai pour envoyer le message d'authentification
function debitDepasse(ws, maintenant = Date.now()) {
  if (!ws.debit || maintenant - ws.debit.depuis >= FENETRE_MS) ws.debit = { depuis: maintenant, n: 0 };
  ws.debit.n += 1;
  return ws.debit.n > MESSAGES_MAX;
}

// Ne jamais faire de coercition implicite d'objets JSON non fiables dans le
// répartiteur (String/Number peuvent lever une exception hors de JSON.parse).
function messageValide(raw) {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return null;
  const id = (v) => typeof v === 'string' && v.length > 0;
  const cible = (v) => id(v) || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
  if (msg.type === 'rtc:signal' && !cible(msg.to)) return null;
  if (msg.type.startsWith('conf:')) {
    if (msg.room !== undefined && typeof msg.room !== 'string') return null;
    if (msg.name !== undefined && typeof msg.name !== 'string') return null;
    if (['conf:signal', 'conf:kick'].includes(msg.type) && !cible(msg.to)) return null;
    if (msg.type === 'conf:config' && msg.config !== undefined
      && (!msg.config || typeof msg.config !== 'object' || Array.isArray(msg.config))) return null;
  }
  return msg;
}

function fermerMessageInvalide(ws) {
  try { ws.close(1008, 'message-invalide'); } catch { try { ws.terminate(); } catch {} }
}

const clients = new Map(); // userId -> Set<ws>
const liveSession = (ws) => {
  if (ws.readyState !== ws.OPEN) return false;
  if ((ws.authPayload?.exp && ws.authPayload.exp * 1000 <= Date.now())
    || (!ws.isGuest && !userForSession(ws.authPayload))) {
    ws.close(4001, 'auth'); return false;
  }
  return true;
};

// ── Salons de conférence (signaling P2P en mémoire, éphémère) ────────────────
// room -> Map(peerId -> ws). Le serveur ne relaie que SDP/ICE ; les flux audio/
// vidéo passent en pair-à-pair (mesh) et ne touchent jamais le serveur.
const confSockets = new Map(); // roomId -> Map(peerId -> ws)
const randomPeerId = () => randomUUID().slice(0, 8);
export const confRoomCount = () => confSockets.size;

function confBroadcast(roomId, obj, exceptPeerId) {
  const r = confSockets.get(roomId);
  if (!r) return;
  const data = JSON.stringify(obj);
  for (const [pid, sock] of r) { if (pid !== exceptPeerId && liveSession(sock)) sock.send(data); }
}

function confJoin(ws, roomId, name) {
  if (!roomId) return;
  const room = getRoom(roomId);
  if (!room) { ws.send(JSON.stringify({ type: 'conf:error', code: 'room-not-found' })); return; }
  // Qui entre : l'hôte, les membres de son organisation, et — seulement si l'hôte laisse
  // les liens d'invitation actifs — quiconque a le lien (invité sans compte ou autre compte).
  const estHote = !ws.isGuest && ws.userId === room.hostId;
  const memeOrgHote = !ws.isGuest && !!room.hostOrgId && orgDe(ws.userId) === room.hostOrgId;
  ws.peerId = ws.peerId || randomPeerId();
  // La même socket conserve son peerId après kick. Un invité anonyme peut aussi
  // obtenir un nouveau jeton : le lien entier est révoqué lors de son exclusion.
  const banKey = ws.isGuest ? banKeyForGuest(ws.peerId) : banKeyForUser(ws.userId);
  if (room.banned.has(banKey)) { ws.send(JSON.stringify({ type: 'conf:error', code: 'banned' })); return; }
  if (!estHote && !memeOrgHote && !room.config.linkEnabled) { ws.send(JSON.stringify({ type: 'conf:error', code: 'link-disabled' })); return; }
  ws.confName = String(name || ws.guestName || 'Invité').slice(0, 60);
  const isHost = !ws.isGuest && ws.userId === room.hostId;

  if (!confSockets.has(roomId)) confSockets.set(roomId, new Map());
  const sockets = confSockets.get(roomId);
  const peers = [...sockets.entries()]
    .filter(([pid, sock]) => pid !== ws.peerId && liveSession(sock))
    .map(([pid, s]) => ({ peerId: pid, name: s.confName, host: !s.isGuest && s.userId === room.hostId }));
  sockets.set(ws.peerId, ws);
  addParticipant(room, ws.peerId, { name: ws.confName, guest: !!ws.isGuest, userId: ws.userId || null, host: isHost });
  (ws.confJoined || (ws.confJoined = new Set())).add(roomId);

  ws.send(JSON.stringify({ type: 'conf:peers', room: roomId, you: ws.peerId, isHost, config: room.config, peers }));
  confBroadcast(roomId, { type: 'conf:peer-join', room: roomId, peerId: ws.peerId, name: ws.confName, host: isHost }, ws.peerId);
}

function confLeave(ws, roomId) {
  const sockets = confSockets.get(roomId);
  if (!sockets || !ws.peerId) return;
  sockets.delete(ws.peerId);
  ws.confJoined?.delete(roomId);
  const room = getRoom(roomId);
  if (room) removeParticipant(room, ws.peerId);
  confBroadcast(roomId, { type: 'conf:peer-leave', room: roomId, peerId: ws.peerId });
  if (sockets.size === 0) confSockets.delete(roomId);
}

function confSignal(ws, roomId, to, data) {
  // Seul un participant du salon relaie vers un autre participant du même salon.
  const sockets = confSockets.get(roomId);
  if (!sockets || !ws.peerId || sockets.get(ws.peerId) !== ws) return;
  const target = sockets.get(to);
  if (target && liveSession(target)) target.send(JSON.stringify({ type: 'conf:signal', room: roomId, from: ws.peerId, data }));
}

// Exclure un participant (hôte uniquement).
function confKick(ws, roomId, targetPeerId) {
  const room = getRoom(roomId);
  if (!room || ws.isGuest || ws.userId !== room.hostId) return;
  const target = confSockets.get(roomId)?.get(targetPeerId);
  if (!target || target === ws) return;
  room.banned.add(target.isGuest ? banKeyForGuest(targetPeerId) : banKeyForUser(target.userId));
  // Sans identité persistante, bloquer seulement le peerId ou le JWT ne suffit
  // pas : la route publique délivrerait un nouveau jeton pour le même lien.
  if (target.isGuest) revokeGuestInvitations(room);
  try { target.send(JSON.stringify({ type: 'conf:kicked', room: roomId })); } catch {}
  confLeave(target, roomId);
  if (target.isGuest) confBroadcast(roomId, { type: 'conf:config', room: roomId, config: room.config });
}

// Modifier la config du salon (hôte uniquement) → diffusée à tous.
function confConfig(ws, roomId, patch) {
  const room = getRoom(roomId);
  if (!room || ws.isGuest || ws.userId !== room.hostId) return;
  const config = setConfig(room, patch || {});
  confBroadcast(roomId, { type: 'conf:config', room: roomId, config });
}

function add(userId, ws) {
  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(ws);
}
function remove(userId, ws) {
  const set = clients.get(userId);
  if (!set) return false;
  set.delete(ws);
  if (set.size === 0) { clients.delete(userId); return true; }
  return false;
}

export const isOnline = (userId) => [...(clients.get(userId) || [])].some(liveSession);
/**
 * Le compte peut-il recevoir une pièce jointe en PAIR-À-PAIR, sans copie de secours au serveur ?
 * Seulement si toutes ses sessions vivantes savent le faire (l'application web l'annonce par
 * `p2p: true` à l'authentification) : Android et les clients qui ne l'annoncent pas n'ont que
 * le secours. Un compte ouvert à la fois sur le web et sur Android lira peut-être sur son
 * téléphone : il lui faut la copie. Dans le doute, on répond non — le secours arrive toujours.
 */
export const joignableEnPairAPair = (userId) => {
  const vivantes = [...(clients.get(userId) || [])].filter(liveSession);
  return vivantes.length > 0 && vivantes.every((ws) => ws.pairAPair === true);
};
export const onlineUserIds = () => [...clients.keys()].filter(isOnline);

// Types d'événements qui méritent une NOTIFICATION BUREAU quand Comet est fermé.
const PUSHABLE = new Set(['mail:new', 'mail:ext']);

definirNotificateur((userId, obj) => notifyUser(userId, obj));

export function notifyUser(userId, obj) {
  // La box maison du compte relève aussitôt ce qui vient de changer dans la boîte,
  // plutôt qu'à son prochain passage.
  if (typeof obj?.type === 'string' && obj.type.startsWith('mail:')) signalerBox(userId);
  const set = clients.get(userId);
  const live = set && [...set].some(liveSession);
  if (live) {
    const data = JSON.stringify(obj);
    for (const ws of set) { if (liveSession(ws)) ws.send(data); }
    // Comet est ouvert quelque part, mais le téléphone UnifiedPush est un AUTRE appareil :
    // lui seul est réveillé, jamais un navigateur (il doublerait la notification de la page).
    if (obj && PUSHABLE.has(obj.type)) {
      import('./services/push.js')
        .then((push) => push.pushToUser(userId, push.newMailPayload(obj.type === 'mail:ext' ? 'ext' : 'new'), { genres: ['unifiedpush'] }))
        .catch(() => {});
    }
    return;
  }
  // 🔴 AUCUN socket ouvert : l'utilisateur n'a pas Comet devant lui. C'est le seul
  // cas où l'on pousse une notification bureau — sinon un onglet en arrière-plan en
  // recevrait DEUX (celle de la page + celle du push) pour un unique message.
  if (!obj || !PUSHABLE.has(obj.type)) return;
  import('./services/push.js')
    .then((push) => push.pushToUser(userId, push.newMailPayload(obj.type === 'mail:ext' ? 'ext' : 'new')))
    .catch(() => { /* push indisponible : le mail arrive quand même, il sera vu à l'ouverture */ });
}

// Annonce l'arrivée ou le départ de `userId` aux seuls comptes qui ont le droit de voir
// sa présence (services/visibilite.js), pas à toute l'instance.
function annoncerPresence(userId, online) {
  const data = JSON.stringify({ type: 'presence', userId, online });
  for (const uid of audienceDe(userId)) {
    for (const ws of clients.get(uid) || []) { if (liveSession(ws)) ws.send(data); }
  }
}

// Relais de signalisation des pièces jointes en pair-à-pair : seulement entre deux comptes
// qui ont échangé du courrier ou qui se voient (même organisation, canal commun). Le
// verdict est gardé par socket : une offre WebRTC envoie des dizaines de candidats.
// Recalculé à CHAQUE signal (F-EF0C07). Un cache par socket gardait le premier verdict
// pour toute la vie de la connexion : un compte retiré de l'organisation restait joignable
// par un socket déjà ouvert, et un lien créé après coup restait refusé. Les deux requêtes
// sont préparées et indexées, et le débit des messages est déjà borné (debitDepasse).
function rtcAutorise(ws, to) {
  return ontEchange(ws.userId, to) || voit(ws.userId, to);
}

export function attachWebSocket(server) {
  // Un seul répartiteur d'`upgrade` pour tout le serveur. Deux WebSocketServer attachés
  // chacun au serveur HTTP ne cohabitent pas : celui dont le chemin ne correspond pas
  // répond 400 et détruit la connexion destinée à l'autre (ws, `shouldHandle`).
  const wss = new WebSocketServer({ noServer: true, maxPayload: TAILLE_MAX_MESSAGE });
  server.on('upgrade', (req, socket, head) => {
    let chemin = '';
    try { chemin = new URL(req.url, 'http://x').pathname; } catch { /* adresse illisible */ }
    if (chemin === '/ws') wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    else if (chemin === '/api/box/tunnel') accueillirTunnel(req, socket, head);
    else if (chemin === '/api/box/canal') accueillirCanal(req, socket, head);
    else socket.destroy();
  });

  wss.on('connection', (ws, req) => {
    // Une trame invalide ou trop grosse (maxPayload) fait émettre « error » au socket.
    // Sans écouteur, c'est une exception non attrapée, et le serveur s'arrête sur toute
    // exception non attrapée (server.js) : un seul client pourrait le faire tomber.
    // L'écouteur suffit : la bibliothèque ferme déjà ce socket-là, et seulement lui, avec
    // le bon code (1009 pour un message trop gros) ; le couper ici l'en empêcherait.
    ws.on('error', () => { /* socket fermé par la bibliothèque */ });

    // ── Authentification : par le PREMIER message, jamais par l'adresse ───────
    // Un jeton dans l'URL (?token=) finit dans les journaux du tunnel ou du proxy, les
    // outils de diagnostic et l'historique : c'est le jeton de session complet. Le client
    // ouvre donc la connexion nue et envoie { type: 'auth', token } en premier. Un ancien
    // client (onglet resté ouvert pendant une mise à jour) reçoit 4400 et réessaie, sans
    // être déconnecté : 4001 lui ferait effacer sa session.
    if (new URL(req.url, 'http://x').searchParams.has('token')) { ws.close(4400, 'auth-par-message'); return; }
    ws.authEnAttente = true;
    const delai = setTimeout(() => { if (ws.authEnAttente) { try { ws.close(4001, 'auth'); } catch { /* */ } } }, AUTH_DELAI_MS);
    delai.unref?.();
    ws.once('message', (raw) => {
      clearTimeout(delai);
      ws.authEnAttente = false;
      let token = null;
      try {
        const m = JSON.parse(raw.toString());
        if (m && m.type === 'auth' && typeof m.token === 'string') { token = m.token; ws.pairAPair = m.p2p === true; }
      } catch { /* */ }
      if (!token || !authentifier(ws, token)) { ws.close(4001, 'auth'); return; }
      if (ws.isGuest) installerInvite(ws); else installerCompte(ws);
    });
  });

  function authentifier(ws, token) {
    try {
      const payload = jwt.verify(token, SECRET);
      ws.authPayload = payload;
      if (payload.guest) {
        // Jeton invité : conférence uniquement (pas de présence ni de courrier).
        ws.isGuest = true;
        ws.guestRoom = String(payload.room || '');
        ws.guestName = String(payload.name || 'Invité');
        return true;
      }
      if (!userForSession(payload)) return false;
      // Session révocable : un jeton dont la session a été révoquée ne doit plus ouvrir le WS.
      // Avant, jwt.verify suffisait → une session « révoquée » gardait le temps réel jusqu'à
      // l'expiration du JWT (~30 j). Même garde que authRequired (auth.js).
      if (payload.sid && !db.prepare('SELECT id FROM sessions WHERE id = ? AND user_id = ?').get(payload.sid, payload.id)) return false;
      ws.userId = payload.id;
      return true;
    } catch { return false; }
  }

  function installerInvite(ws) {
    // Invité : socket conférence seulement, pas de présence ni d'état applicatif.
    {
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', (raw) => {
        try {
          if (!liveSession(ws) || debitDepasse(ws)) return;
          const msg = messageValide(raw);
          if (!msg) { fermerMessageInvalide(ws); return; }
          if (msg.type === 'conf:join') confJoin(ws, ws.guestRoom, msg.name); // un invité ne rejoint que SON salon
          else if (msg.type === 'conf:leave') confLeave(ws, ws.guestRoom);
          else if (msg.type === 'conf:signal' && msg.to) confSignal(ws, ws.guestRoom, String(msg.to), msg.data);
        } catch { fermerMessageInvalide(ws); }
      });
      ws.on('close', () => { if (ws.confJoined) for (const room of [...ws.confJoined]) confLeave(ws, room); });
    }
  }

  function installerCompte(ws) {
    const userId = ws.userId;
    const wasOffline = !isOnline(userId);
    add(userId, ws);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    // Présence initiale : seulement les comptes que l'on a le droit de voir.
    const visibles = visiblesPar(userId);
    ws.send(JSON.stringify({ type: 'presence:init', online: onlineUserIds().filter((id) => visibles.has(id)) }));
    if (wasOffline) annoncerPresence(userId, true);

    ws.on('message', (raw) => {
      try {
        if (!liveSession(ws) || debitDepasse(ws)) return;
        const msg = messageValide(raw);
        if (!msg) { fermerMessageInvalide(ws); return; }
        if (msg.type === 'rtc:signal' && msg.to) {
          const to = Number(msg.to);
          if (Number.isSafeInteger(to) && to > 0 && rtcAutorise(ws, to)) {
            notifyUser(to, { type: 'rtc:signal', from: userId, data: msg.data });
          }
        } else if (msg.type === 'conf:join') {
          confJoin(ws, msg.room || '', msg.name);
        } else if (msg.type === 'conf:leave') {
          confLeave(ws, msg.room || '');
        } else if (msg.type === 'conf:signal' && msg.to) {
          confSignal(ws, msg.room || '', String(msg.to), msg.data);
        } else if (msg.type === 'conf:kick' && msg.to) {
          confKick(ws, msg.room || '', String(msg.to));
        } else if (msg.type === 'conf:config') {
          confConfig(ws, msg.room || '', msg.config);
        }
      } catch { fermerMessageInvalide(ws); }
    });

    ws.on('close', () => {
      if (ws.confJoined) for (const room of [...ws.confJoined]) confLeave(ws, room);
      const wentOffline = remove(userId, ws);
      if (wentOffline) annoncerPresence(userId, false);
    });
  }

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.authEnAttente || !liveSession(client)) continue;
      if (client.isAlive === false) { client.terminate(); continue; }
      client.isAlive = false;
      try { client.ping(); } catch {}
    }
  }, 30_000);
  wss.on('close', () => clearInterval(heartbeat));

  return wss;
}
