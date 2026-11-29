// Pont « réseau local » vers la box maison (docs/box-maison.md, étape 2).
//
// La page Comet est servie en https:// : le navigateur intégré lui interdit d'ouvrir une
// adresse locale en ws:// (contenu mixte). Le processus principal, lui, le peut. Il ne fait
// que TRANSPORTER des trames : la poignée de main Noise et tout le chiffrement restent dans
// la page (client/src/canalbox.js). Une trame qui passe ici est déjà chiffrée de bout en bout.
//
// Garde-fou : le pont n'ouvre que des adresses PRIVÉES (réseau de la maison ou de
// l'entreprise) et le seul chemin /canal. Sans lui, une page compromise pourrait s'en servir
// pour joindre n'importe quelle adresse depuis l'ordinateur de l'utilisateur.

const CANAUX_MAX = 8;

function ipv4Privee(hote) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hote);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** L'adresse est-elle une box sur le réseau local ? `ws://<IPv4 privée>:<port>/canal` seulement. */
function adresseLocaleAutorisee(adresse) {
  let u;
  try { u = new URL(String(adresse)); } catch { return false; }
  return u.protocol === 'ws:' && ipv4Privee(u.hostname) && !!u.port && u.pathname === '/canal'
    && !u.search && !u.hash && !u.username && !u.password;
}

function installerCanalLocal({ gardeHandle, gardeOn, WebSocketImpl = globalThis.WebSocket || require('ws') }) {
  const ouverts = new Map(); // id → { ws, expediteur }
  let suivant = 0;

  gardeHandle('canal:ouvrir', (e, adresse) => new Promise((ok, ko) => {
    if (!adresseLocaleAutorisee(adresse)) { ko(new Error('Adresse refusée : seule une box du réseau local peut être jointe.')); return; }
    if (ouverts.size >= CANAUX_MAX) { ko(new Error('Trop de canaux ouverts.')); return; }
    const id = ++suivant;
    const ws = new WebSocketImpl(adresse);
    ws.binaryType = 'arraybuffer';
    const expediteur = e.sender;
    const delai = setTimeout(() => { try { ws.close(); } catch { /* */ } ko(new Error('La box ne répond pas sur le réseau local.')); }, 2500);
    ws.onopen = () => { clearTimeout(delai); ouverts.set(id, { ws, expediteur }); ok(id); };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string' || expediteur.isDestroyed()) return;
      expediteur.send('canal:trame', id, new Uint8Array(ev.data));
    };
    ws.onerror = () => { /* la fermeture suit */ };
    ws.onclose = (ev) => {
      clearTimeout(delai);
      if (ouverts.delete(id) && !expediteur.isDestroyed()) expediteur.send('canal:fin', id, ev.code);
      else ko(new Error('La box ne répond pas sur le réseau local.'));
    };
  }));

  gardeOn('canal:envoyer', (e, id, trame) => {
    const c = ouverts.get(id);
    if (c && c.expediteur === e.sender && trame instanceof Uint8Array && trame.length <= 65535) c.ws.send(trame);
  });
  gardeOn('canal:fermer', (e, id) => {
    const c = ouverts.get(id);
    if (c && c.expediteur === e.sender) { try { c.ws.close(); } catch { /* */ } }
  });
}

module.exports = { installerCanalLocal, adresseLocaleAutorisee };
