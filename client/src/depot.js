// Côté APPAREIL du dépôt opaque (box maison, étape 3 — server/src/services/depot.js).
//
// 1. `nouvelleBoite` tire SUR L'APPAREIL le numéro d'une boîte et ses quatre droits ; seules
//    leurs empreintes partent au serveur, qui ne peut donc pas s'en servir.
// 2. Le DESCRIPTEUR dit à UN correspondant où déposer son courrier pour nous : une ou deux
//    boîtes (la box, le central en secours), avec le droit de dépôt de chacune. Il est signé
//    par notre identité Ed25519 et voyage chiffré de bout en bout : ni le central ni un
//    relais ne peuvent détourner notre courrier vers une boîte à eux.
//
// 3. L'expéditeur SCELLE son message pour la clé de la box (HPKE, client/src/hpke.js) et le
//    dépose chez chaque relais du descripteur : un relais ne voit que des octets, ni qui
//    écrit, ni à qui.
//
// Une boîte par correspondant (recherche ECLIPSE-16, architecture « C ») : deux
// correspondants ne partagent aucun numéro, leurs dépôts ne se recoupent pas par lui.

import { sceller } from './hpke.js';

const te = new TextEncoder();
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const deHex = (s) => Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
// Par tranches : un objet fait jusqu'à 1 Mio, trop d'arguments pour un seul fromCharCode.
const b64 = (u8) => { let t = ''; for (let i = 0; i < u8.length; i += 0x8000) t += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(t); };
const deB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const alea = (n) => crypto.getRandomValues(new Uint8Array(n));
const sha256Hex = async (u8) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)));

export const DROITS = ['depot', 'lecture', 'suppression', 'gestion'];
export const DEPOTS_MAX = 4;
const HEX64 = /^[0-9a-f]{64}$/;

/** Une boîte neuve : numéro, secrets (à garder), empreintes (à envoyer au serveur). */
export async function nouvelleBoite() {
  const secrets = Object.fromEntries(DROITS.map((d) => [d, hex(alea(32))]));
  const empreintes = {};
  for (const d of DROITS) empreintes[d] = await sha256Hex(deHex(secrets[d]));
  return { boite: hex(alea(32)), secrets, empreintes };
}

/** Numéro d'objet neuf (16 octets) : sert aussi de clé d'idempotence du dépôt. */
export const nouvelObjet = () => hex(alea(16));

// ── Descripteur ─────────────────────────────────────────────────────────────
// Texte signé : une ligne de version, puis le JSON CANONIQUE (clés dans un ordre fixe). On
// ne signe jamais « le JSON tel qu'il arrive » : un autre ordre des clés donnerait un autre
// texte, et une signature juste paraîtrait fausse — ou l'inverse.
const canonique = (d) => JSON.stringify({
  v: d.v, pour: d.pour, cle: d.cle,
  depots: d.depots.map((x) => ({ relais: x.relais, boite: x.boite, depot: x.depot })),
  emis: d.emis, expire: d.expire,
});
export const texteDescripteur = (d) => `comet-depot/descripteur/1\n${canonique(d)}`;

function forme(d) {
  if (!d || d.v !== 1 || typeof d.pour !== 'string' || !d.pour.includes('@')) return 'forme';
  // La clé X25519 de la box du destinataire : c'est pour elle que l'expéditeur scelle.
  let cle = null; try { cle = deB64(String(d.cle || '')); } catch { /* */ }
  if (!cle || cle.length !== 32) return 'cle';
  if (!Array.isArray(d.depots) || !d.depots.length || d.depots.length > DEPOTS_MAX) return 'depots';
  for (const x of d.depots) {
    let u; try { u = new URL(x.relais); } catch { return 'relais'; }
    if (!['https:', 'http:'].includes(u.protocol) || u.search || u.hash || u.username) return 'relais';
    if (!HEX64.test(String(x.boite)) || !HEX64.test(String(x.depot))) return 'boite';
  }
  if (Number.isNaN(Date.parse(d.emis)) || Number.isNaN(Date.parse(d.expire))) return 'dates';
  return null;
}

/**
 * Signe un descripteur pour UN correspondant (`pour` = son adresse). L'adresse est dans le
 * texte signé : un correspondant ne peut pas refiler notre descripteur à un tiers en le
 * faisant passer pour le sien.
 */
export async function signerDescripteur({ identite, pour, cle, depots, joursValidite = 90, maintenant = new Date() }) {
  const d = {
    v: 1, pour: String(pour).trim().toLowerCase(), cle, depots,
    emis: maintenant.toISOString(), expire: new Date(maintenant.getTime() + joursValidite * 86_400_000).toISOString(),
  };
  const raison = forme(d);
  if (raison) throw new Error(`descripteur invalide (${raison})`);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, identite.privee, te.encode(texteDescripteur(d))));
  return { ...d, sig: b64(sig) };
}

/**
 * Vérifie un descripteur reçu. `identitePublique` est l'identité Ed25519 du destinataire
 * telle que NOUS la connaissons (retenue, ou vérifiée par le numéro de sécurité) — jamais
 * celle que le descripteur annoncerait lui-même.
 * Rend { ok: true } ou { ok: false, raison }.
 */
export async function verifierDescripteur(d, { identitePublique, moi, maintenant = new Date() }) {
  const raison = forme(d);
  if (raison) return { ok: false, raison };
  if (String(moi || '').trim().toLowerCase() !== d.pour) return { ok: false, raison: 'pas-pour-moi' };
  if (Date.parse(d.expire) <= maintenant.getTime()) return { ok: false, raison: 'expire' };
  if (Date.parse(d.emis) > maintenant.getTime() + 5 * 60_000) return { ok: false, raison: 'dates' };
  try {
    const cle = await crypto.subtle.importKey('spki', deB64(identitePublique), { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, cle, deB64(String(d.sig || '')), te.encode(texteDescripteur(d)));
    return ok ? { ok: true } : { ok: false, raison: 'signature' };
  } catch { return { ok: false, raison: 'signature' }; }
}

// ── Dépôt ───────────────────────────────────────────────────────────────────
// Contexte HPKE et données associées : le scellé est lié à SA boîte et à SON numéro d'objet.
// Un relais qui le recopierait dans une autre boîte, ou sous un autre numéro, le rendrait
// illisible pour la box.
export const INFO_OBJET = te.encode('comet-depot/objet/1');
export const aadObjet = (boite, objet) => te.encode(`${boite}
${objet}`);

/**
 * Scelle l'enveloppe d'un message pour la box et la dépose chez CHAQUE relais du descripteur
 * (déjà vérifié par l'appelant), dans l'ordre : la box d'abord, le secours ensuite. Le même
 * numéro d'objet sert partout : un nouvel essai après une coupure ne crée pas de doublon
 * (dépôt idempotent), et la box reconnaît les deux copies au numéro du message qu'elles
 * contiennent.
 *
 * Un relais qui répond 410 est FERMÉ (box retirée ou remplacée) : on s'arrête là, sans
 * déposer au secours — personne ne viendrait l'y chercher. `ferme: true` dit à l'appelant
 * d'oublier ce descripteur et d'envoyer autrement.
 *
 * `enveloppe` a la forme d'une livraison fédérée (server/src/federation/PROTOCOLE.md) :
 * { v, id, enReponseA, de: { adresse, nom, cle, cleSignature }, a, cc, envoyeLe,
 *   chiffre: { ciphertext, iv }, cles: { <adresse>: <clé de message enveloppée> } }.
 *
 * Rend { objet, resultats: [{ relais, ok, statut }] } ; le dépôt est acquis si au moins un
 * relais l'a accepté.
 */
export async function deposerPour({ descripteur, enveloppe, objet = nouvelObjet(), fetchImpl = globalThis.fetch }) {
  const cle = deB64(descripteur.cle);
  const clair = te.encode(JSON.stringify(enveloppe));
  const resultats = [];
  for (const x of descripteur.depots) {
    const r = await (async () => { try {
      const { enc, ct } = await sceller(cle, INFO_OBJET, aadObjet(x.boite, objet), clair);
      const corps = new Uint8Array(enc.length + ct.length); corps.set(enc); corps.set(ct, enc.length);
      const r = await fetchImpl(`${x.relais}/boites/${x.boite}/objets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Depot ${x.depot}` },
        body: JSON.stringify({ objet, chiffre: b64(corps) }),
      });
      return { relais: x.relais, ok: r.ok, statut: r.status };
    } catch {
      return { relais: x.relais, ok: false, statut: 0 };
    } })();
    resultats.push(r);
    if (r.statut === 410) return { objet, resultats, ok: false, ferme: true };
  }
  return { objet, resultats, ok: resultats.some((r) => r.ok), ferme: false };
}
