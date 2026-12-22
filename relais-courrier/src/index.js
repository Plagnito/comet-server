// Relais de courrier personnel Crymios (docs/domaine-personnel.md).
//
// Il tourne dans le compte Cloudflare de la personne. Il reçoit le courrier de son domaine, le
// chiffre aussitôt avec sa clé publique et le garde scellé jusqu'à ce que ses appareils l'aient
// copié. Aucun serveur Crymios n'est sur ce chemin.
import { lireCode, sceller, sha256, verifierRequete, hex } from './format.js';
import { page } from './page.js';

export { Boite } from './boite.js';

const CORPS_MAX = 64 * 1024;
// 25 est le maximum de Cloudflare. L'offre gratuite annonce 10 ms de calcul par message et un gros
// message les dépasse, mais rien n'a été coupé à la mesure (docs/domaine-personnel.md). Si cela
// changeait, baisser TAILLE_MAX_MO donne à l'expéditeur un refus clair.
const TAILLE_MAX_MO = 25;
const boite = (env) => env.BOITE.get(env.BOITE.idFromName('boite'));

// Un expéditeur qui n'a pas reçu notre accord renvoie le MÊME message : on le reconnaît à ce qui
// ne change pas d'un essai à l'autre (les en-têtes Received, eux, changent). Sans Message-ID, on
// ne devine pas : mieux vaut un doublon qu'un message perdu.
async function empreinteDe(message) {
  const h = (n) => message.headers.get(n) || '';
  if (!h('message-id')) return null;
  return sha256(new TextEncoder().encode(JSON.stringify([message.to.toLowerCase(), message.from, h('message-id'), h('date'), h('subject')])));
}

const CORS = {
  'Access-Control-Allow-Origin': '*', // aucun cookie : seule la signature donne un droit
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (statut, corps) => Response.json(corps, { status: statut, headers: { ...CORS, 'Cache-Control': 'no-store' } });

export default {
  async email(message, env) {
    const maxMo = Math.min(Number(env.TAILLE_MAX_MO) || TAILLE_MAX_MO, 25);
    if (message.rawSize > maxMo * 1024 * 1024) {
      message.setReject(`Message trop gros : ${maxMo} Mo au plus / Message too large: ${maxMo} MB maximum`);
      return;
    }
    const empreinte = await empreinteDe(message);
    const b = boite(env);
    const p = await b.preparer({ vers: message.to, taille: message.rawSize, empreinte });
    if (p.inconnue) { message.setReject('Adresse inconnue / Unknown address'); return; }
    if (p.doublon) return;
    // Une exception = refus PASSAGER : l'expéditeur garde le message et réessaie. C'est ce qu'il
    // faut tant que l'installation n'est pas finie ou que la boîte est pleine : rien n'est perdu.
    if (p.attendre) throw new Error(`relais pas prêt : ${p.attendre}`);
    const brut = await new Response(message.raw).arrayBuffer();
    const id = hex(crypto.getRandomValues(new Uint8Array(16)));
    const scelle = await sceller(id, brut, { de: message.from, vers: message.to }, p.rsa);
    await b.ranger({ compte: p.compte, empreinte, scelle });
  },

  async fetch(requete, env) {
    const u = new URL(requete.url);
    if (requete.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (u.pathname === '/' && requete.method === 'GET') return page(env.CODE_INSTALLATION, !!(await lireCode(env.CODE_INSTALLATION)));
    if (!u.pathname.startsWith('/v1/')) return json(404, { erreur: 'route_inconnue' });
    if (Number(requete.headers.get('Content-Length') || 0) > CORPS_MAX) return json(413, { erreur: 'corps_trop_gros' });
    const octets = await requete.arrayBuffer();
    if (octets.byteLength > CORPS_MAX) return json(413, { erreur: 'corps_trop_gros' });
    const qui = await verifierRequete(requete, octets);
    if (!qui.ok) return json(401, { erreur: qui.raison, heure: Date.now() });
    let corps = null;
    try { if (octets.byteLength) corps = JSON.parse(new TextDecoder().decode(octets)); } catch { return json(400, { erreur: 'json_invalide' }); }
    const r = await boite(env).requete({
      sign: qui.sign, nonce: qui.nonce, methode: requete.method, chemin: u.pathname, params: Object.fromEntries(u.searchParams), corps,
    });
    if (r.octets) return new Response(r.octets, { headers: { ...CORS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
    return json(r.statut, r.corps);
  },
};
