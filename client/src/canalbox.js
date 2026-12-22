// Côté APPAREIL du canal chiffré vers la box maison (docs/box-maison.md, étape 2).
//
// Deux transports, un seul canal :
//   • le relais du central (`/api/box/canal`) : marche partout, le central ne voit que des
//     trames Noise chiffrées ;
//   • le réseau local (`ws://<box>:4799/canal`) : quand l'appareil est à la maison, plus
//     d'aller-retour par Internet. Un navigateur sur https:// ne peut pas ouvrir une adresse
//     locale non chiffrée (contenu mixte) : ce chemin passe par l'application de bureau, qui
//     prête son pont (window.cometDesktop.canalLocal), et plus tard par Android.
//
// Ce qui rend le canal sûr ne dépend pas du transport :
//   1. la clé de la box doit être celle qu'un appareil du compte a CERTIFIÉE avec
//      l'identité Ed25519 après comparaison du code affiché par la box ;
//   2. l'appareil prouve à la box qu'il agit pour le propriétaire en signant, avec cette
//      même identité, le hash de la poignée de main de CETTE session.
import {
  PoigneeXX, CanalNoise, PROLOGUE, genererPaire, texteAppareil, texteCertificatBox,
  b64, deB64,
} from './noise.js';
import { tr } from './i18n.js';

const te = new TextEncoder();
const td = new TextDecoder();

/** Vérifie le certificat de la box avec l'identité du compte (sa clé publique Ed25519). */
export async function certificatValide({ userId, cleCanal, certificat, identitePublique }) {
  if (!cleCanal || !certificat || !identitePublique) return false;
  try {
    const cle = await crypto.subtle.importKey('spki', deB64(identitePublique), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, cle, deB64(certificat), te.encode(texteCertificatBox(userId, cleCanal)));
  } catch { return false; }
}

/** Signe la clé de la box : à n'appeler qu'après que l'utilisateur a comparé les codes. */
export async function certifierBox({ userId, cleCanal, identite }) {
  return b64(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteCertificatBox(userId, cleCanal)))));
}

/**
 * Transport WebSocket générique : rend { envoyer(Uint8Array), fermer() } et appelle
 * `surTrame` / `surFin`. Le relais du central exige d'abord la session de l'utilisateur.
 */
function transportWebSocket({ url, token = null, WebSocketImpl = globalThis.WebSocket, surTrame, surFin }) {
  return new Promise((ok, ko) => {
    const ws = new WebSocketImpl(url);
    ws.binaryType = 'arraybuffer';
    let pret = !token;
    const minuterie = setTimeout(() => { try { ws.close(); } catch { /* */ } ko(new Error(tr("délai de connexion dépassé"))); }, 8_000);
    const t = {
      envoyer: (u8) => ws.send(u8),
      fermer: () => { try { ws.close(); } catch { /* */ } },
    };
    ws.onopen = () => {
      if (token) ws.send(JSON.stringify({ type: 'auth', token }));
      else { clearTimeout(minuterie); ok(t); }
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        // Seul message texte du relais : « la box est jointe, à vous ».
        try { if (JSON.parse(ev.data).type === 'pret' && !pret) { pret = true; clearTimeout(minuterie); ok(t); } } catch { /* */ }
        return;
      }
      surTrame(new Uint8Array(ev.data));
    };
    ws.onerror = () => { /* la fermeture suit */ };
    ws.onclose = (ev) => {
      clearTimeout(minuterie);
      if (!pret) ko(new Error(ev.code === 4404 ? tr("box déconnectée") : tr("connexion refusée ({code})", { code: ev.code })));
      surFin(ev.code);
    };
  });
}

/**
 * Ouvre un canal chiffré vers la box.
 *
 * @param {object} o
 * @param {string} o.cleBoxAttendue    clé X25519 CERTIFIÉE de la box (base64)
 * @param {{publicKey, privee}} o.identite  identité Ed25519 du compte (déverrouillée)
 * @param {object} o.transport          { url, token? } ou un transport déjà construit
 *                                      (pont de l'application de bureau)
 */
export async function ouvrirCanalBox({ cleBoxAttendue, identite, transport, WebSocketImpl }) {
  const poignee = new PoigneeXX({ initiateur: true, statique: await genererPaire(), prologue: PROLOGUE });
  let canal = null;
  let numero = 0;
  const attente = new Map();
  let fin = null;
  const surFermeture = new Set();
  let suiteHandshake = null;
  let file = Promise.resolve();
  let t2 = null;

  const terminer = (raison) => {
    if (fin) return;
    fin = raison || tr("fermé");
    for (const p of attente.values()) p.ko(new Error(tr("canal fermé : {fin}", { fin })));
    attente.clear();
    suiteHandshake?.ko(new Error(fin));
    for (const f of surFermeture) f(fin);
  };

  async function traiter(trame) {
    if (!canal) { suiteHandshake?.ok(trame); return; }
    const brut = await canal.ouvrir(trame);
    if (!brut) return;
    const rep = JSON.parse(td.decode(brut));
    const p = attente.get(rep.id);
    if (!p) return;
    attente.delete(rep.id);
    if (rep.ok) p.ok(rep); else p.ko(new Error(rep.erreur || tr("échec")));
  }
  const surTrame = (t) => { file = file.then(() => traiter(t)).catch((e) => { t2?.fermer(); terminer(e.message); }); };
  const surFin = (code) => terminer(tr("transport fermé ({code})", { code }));

  t2 = transport.envoyer
    ? (transport.brancher?.({ surTrame, surFin }), transport)
    : await transportWebSocket({ ...transport, WebSocketImpl, surTrame, surFin });

  const prochaineTrame = () => new Promise((ok, ko) => { suiteHandshake = { ok, ko }; });
  try {
    t2.envoyer(await poignee.ecrire());
    await poignee.lire(await prochaineTrame());
    // La box est-elle CELLE que le compte a certifiée ? Sinon on arrête avant d'avoir rien dit.
    if (b64(poignee.rs) !== cleBoxAttendue) throw new Error(tr("la clé de la box ne correspond pas à celle certifiée"));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteAppareil(poignee.h))));
    t2.envoyer(await poignee.ecrire(te.encode(JSON.stringify({ identite: identite.publicKey, sig: b64(sig) }))));
    canal = new CanalNoise(await poignee.scinder());
    suiteHandshake = null;
  } catch (e) {
    t2.fermer();
    terminer(e.message);
    throw e;
  }

  // Les trames partent dans l'ordre de leurs nonces : la box les déchiffre dans l'ordre
  // d'arrivée, et une trame doublée par une autre serait refusée (canal fermé).
  let fileEnvoi = Promise.resolve();
  async function requete(op, params = {}, delaiMs = 20_000) {
    if (fin) throw new Error(tr("canal fermé : {fin}", { fin }));
    const id = ++numero;
    const promesse = new Promise((ok, ko) => {
      const m = setTimeout(() => { attente.delete(id); ko(new Error(tr("la box ne répond pas"))); }, delaiMs);
      attente.set(id, { ok: (r) => { clearTimeout(m); ok(r); }, ko: (e) => { clearTimeout(m); ko(e); } });
    });
    const message = te.encode(JSON.stringify({ id, op, ...params }));
    fileEnvoi = fileEnvoi.then(async () => { for (const trame of await canal.sceller(message)) t2.envoyer(trame); });
    await fileEnvoi;
    return promesse;
  }

  return {
    requete,
    /** Requête de courrier : rend { statut, donnees } comme le ferait le serveur. */
    async http(methode, chemin, corps) {
      const r = await requete('http', { methode, chemin, corps: corps ?? null });
      const brut = r.corps64 ? td.decode(deB64(r.corps64)) : r.corps ? JSON.stringify(r.corps) : '';
      let donnees = null;
      if (brut) { try { donnees = JSON.parse(brut); } catch { donnees = brut; } }
      return { statut: r.statut, donnees };
    },
    fermer: () => { t2.fermer(); terminer(tr("fermé")); },
    surFermeture: (f) => { surFermeture.add(f); return () => surFermeture.delete(f); },
    get ferme() { return !!fin; },
  };
}
