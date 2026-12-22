// Annonce du serveur sur le réseau local (DNS-SD sur mDNS, service `_crymios._tcp`).
//
// Feuille de route : docs/stockage-et-fichiers.md, lot L4. L'app de bureau (et plus tard
// Android, par NSD) liste les serveurs Crymios trouvés sur le réseau, en plus de la saisie
// d'une adresse.
//
// ⚠️ RIEN n'est annoncé par défaut : un serveur public n'a aucune raison de crier son nom
// sur le réseau de son hébergeur. On l'active pour un serveur d'entreprise, une box ou un
// serveur installé chez soi : COMET_ANNONCE_LOCALE=1.
//
// Écrit à la main plutôt qu'avec un paquet : le protocole utile tient en peu de lignes
// (questions PTR/SRV/TXT/A, réponses), et l'app de bureau, qui n'embarque pas le serveur,
// a son propre décodeur (desktop/serveurs-locaux.cjs). Le test vérifie que les deux
// s'entendent.
import dgram from 'node:dgram';
import os from 'node:os';

export const TYPE_SERVICE = '_crymios._tcp.local';
const META_SERVICES = '_services._dns-sd._udp.local';
const GROUPE = '224.0.0.251';
const PORT_MDNS = 5353;
const T = { A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 };
const CLASSE_IN = 1;
const VIDAGE = 0x8000; // « cache-flush » : enregistrement unique à ce nom (SRV, TXT, A)
const TTL_HOTE = 120;
const TTL_SERVICE = 4500;

// ── Codec DNS minimal ──────────────────────────────────────────────────────────

function encoderNom(nom) {
  const morceaux = [];
  for (const etiquette of String(nom).replace(/\.$/, '').split('.')) {
    const b = Buffer.from(etiquette, 'utf8');
    if (!b.length) continue;
    if (b.length > 63) throw new Error('Étiquette DNS trop longue.');
    morceaux.push(Buffer.from([b.length]), b);
  }
  morceaux.push(Buffer.from([0]));
  return Buffer.concat(morceaux);
}

function lireNom(buf, debut) {
  const etiquettes = [];
  let pos = debut;
  let fin = -1;
  for (let sauts = 0; sauts < 64; sauts++) {
    if (pos >= buf.length) throw new Error('Nom DNS tronqué.');
    const n = buf[pos];
    if (n === 0) { if (fin < 0) fin = pos + 1; return { nom: etiquettes.join('.'), fin }; }
    if ((n & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('Pointeur DNS tronqué.');
      if (fin < 0) fin = pos + 2;
      pos = ((n & 0x3f) << 8) | buf[pos + 1];
      continue;
    }
    if (pos + 1 + n > buf.length) throw new Error('Étiquette DNS tronquée.');
    etiquettes.push(buf.toString('utf8', pos + 1, pos + 1 + n));
    pos += 1 + n;
  }
  throw new Error('Nom DNS en boucle.');
}

function encoderTxt(paires) {
  const morceaux = Object.entries(paires).map(([k, v]) => {
    const b = Buffer.from(`${k}=${v}`, 'utf8');
    return Buffer.concat([Buffer.from([Math.min(b.length, 255)]), b.subarray(0, 255)]);
  });
  return morceaux.length ? Buffer.concat(morceaux) : Buffer.from([0]);
}

function encoderDonnees(r) {
  switch (r.type) {
    case T.A: return Buffer.from(r.donnees.split('.').map(Number));
    case T.PTR: return encoderNom(r.donnees);
    case T.TXT: return encoderTxt(r.donnees);
    case T.SRV: {
      const tete = Buffer.alloc(6);
      tete.writeUInt16BE(0, 0); tete.writeUInt16BE(0, 2); tete.writeUInt16BE(r.donnees.port, 4);
      return Buffer.concat([tete, encoderNom(r.donnees.cible)]);
    }
    default: throw new Error(`Type DNS non géré : ${r.type}`);
  }
}

/** Encode un paquet : { id, reponse, questions:[{nom,type,classe}], reponses:[…], additionnels:[…] }. */
export function encoderPaquet({ id = 0, reponse = false, questions = [], reponses = [], additionnels = [] }) {
  const tete = Buffer.alloc(12);
  tete.writeUInt16BE(id, 0);
  tete.writeUInt16BE(reponse ? 0x8400 : 0, 2); // QR + AA pour une réponse
  tete.writeUInt16BE(questions.length, 4);
  tete.writeUInt16BE(reponses.length, 6);
  tete.writeUInt16BE(additionnels.length, 10);
  const parts = [tete];
  for (const q of questions) {
    const fin = Buffer.alloc(4);
    fin.writeUInt16BE(q.type, 0); fin.writeUInt16BE(q.classe ?? CLASSE_IN, 2);
    parts.push(encoderNom(q.nom), fin);
  }
  for (const r of [...reponses, ...additionnels]) {
    const donnees = encoderDonnees(r);
    const fin = Buffer.alloc(10);
    fin.writeUInt16BE(r.type, 0);
    fin.writeUInt16BE((r.unique ? VIDAGE : 0) | CLASSE_IN, 2);
    fin.writeUInt32BE(r.ttl, 4);
    fin.writeUInt16BE(donnees.length, 8);
    parts.push(encoderNom(r.nom), fin, donnees);
  }
  return Buffer.concat(parts);
}

/** Décode les questions d'un paquet (le serveur n'a besoin que de ça). Lève sur un paquet abîmé. */
export function lireQuestions(buf) {
  if (buf.length < 12) throw new Error('Paquet DNS trop court.');
  const id = buf.readUInt16BE(0);
  const drapeaux = buf.readUInt16BE(2);
  const nb = buf.readUInt16BE(4);
  const questions = [];
  let pos = 12;
  for (let i = 0; i < nb; i++) {
    const { nom, fin } = lireNom(buf, pos);
    if (fin + 4 > buf.length) throw new Error('Question DNS tronquée.');
    questions.push({ nom, type: buf.readUInt16BE(fin), classe: buf.readUInt16BE(fin + 2) });
    pos = fin + 4;
  }
  return { id, reponse: !!(drapeaux & 0x8000), questions };
}

// ── Ce que le serveur annonce ──────────────────────────────────────────────────

const egal = (a, b) => String(a).toLowerCase().replace(/\.$/, '') === String(b).toLowerCase().replace(/\.$/, '');

/** Adresses IPv4 du réseau local (pas la boucle locale). */
export function adressesLocales(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const liste of Object.values(interfaces)) {
    for (const i of liste || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

// Nom lisible de l'instance : une seule étiquette DNS (pas de point), 63 octets au plus.
export function nomInstance(saisie) {
  let s = String(saisie || '').replace(/[.\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'Crymios';
  while (Buffer.byteLength(s, 'utf8') > 63) s = s.slice(0, -1);
  return s;
}
const nomHote = (h) => `${String(h || 'crymios').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'crymios'}.local`;

/**
 * Prépare les réponses du serveur. `adresse` (facultative) est l'adresse à utiliser si elle
 * diffère de http://<ip>:<port> — un serveur d'entreprise derrière un relais https, par exemple.
 */
export function creerFiche({ nom, port, hote = os.hostname(), adresse = '', adresses = () => adressesLocales() }) {
  const instance = `${nomInstance(nom)}.${TYPE_SERVICE}`;
  const cible = nomHote(hote);
  const txt = { app: 'crymios', v: '1' };
  if (adresse) txt.adresse = adresse;
  const ptr = (ttl) => ({ nom: TYPE_SERVICE, type: T.PTR, ttl, donnees: instance });
  const srv = (ttl) => ({ nom: instance, type: T.SRV, ttl, unique: true, donnees: { port, cible } });
  const texte = (ttl) => ({ nom: instance, type: T.TXT, ttl, unique: true, donnees: txt });
  const a = (ttl) => adresses().map((ip) => ({ nom: cible, type: T.A, ttl, unique: true, donnees: ip }));

  return {
    instance,
    /** Tout l'enregistrement (annonce, ou adieu avec ttl 0). */
    tout(ttlFacteur = 1) {
      return { reponses: [ptr(TTL_SERVICE * ttlFacteur), srv(TTL_HOTE * ttlFacteur), texte(TTL_SERVICE * ttlFacteur), ...a(TTL_HOTE * ttlFacteur)], additionnels: [] };
    },
    /** Réponses à une liste de questions ; null si aucune ne nous concerne. */
    repondre(questions) {
      const reponses = [];
      const additionnels = [];
      for (const q of questions) {
        const t = q.type;
        if (egal(q.nom, TYPE_SERVICE) && (t === T.PTR || t === T.ANY)) {
          reponses.push(ptr(TTL_SERVICE));
          additionnels.push(srv(TTL_HOTE), texte(TTL_SERVICE), ...a(TTL_HOTE));
        } else if (egal(q.nom, META_SERVICES) && (t === T.PTR || t === T.ANY)) {
          reponses.push({ nom: META_SERVICES, type: T.PTR, ttl: TTL_SERVICE, donnees: TYPE_SERVICE });
        } else if (egal(q.nom, instance)) {
          if (t === T.SRV || t === T.ANY) { reponses.push(srv(TTL_HOTE)); additionnels.push(...a(TTL_HOTE)); }
          if (t === T.TXT || t === T.ANY) reponses.push(texte(TTL_SERVICE));
        } else if (egal(q.nom, cible) && (t === T.A || t === T.ANY)) {
          reponses.push(...a(TTL_HOTE));
        }
      }
      return reponses.length ? { reponses, additionnels } : null;
    },
  };
}

/**
 * Traite un paquet reçu. Rend { paquet, vers } à envoyer, ou null.
 * Question venue d'un autre port que 5353 (« legacy unicast », RFC 6762 § 6.7) : on répond
 * à l'expéditeur, avec son identifiant et ses questions, et des durées de 10 s au plus.
 * C'est ce que fait l'app de bureau, qui n'a pas besoin d'occuper le port 5353.
 */
export function traiterPaquet(fiche, buf, rinfo) {
  let lu;
  try { lu = lireQuestions(buf); } catch { return null; }
  if (lu.reponse || !lu.questions.length) return null;
  const r = fiche.repondre(lu.questions);
  if (!r) return null;
  if (rinfo.port !== PORT_MDNS) {
    const court = (x) => ({ ...x, ttl: Math.min(x.ttl, 10), unique: false });
    return {
      paquet: encoderPaquet({ id: lu.id, reponse: true, questions: lu.questions, reponses: r.reponses.map(court), additionnels: r.additionnels.map(court) }),
      vers: { address: rinfo.address, port: rinfo.port },
    };
  }
  return { paquet: encoderPaquet({ reponse: true, ...r }), vers: { address: GROUPE, port: PORT_MDNS } };
}

// ── Démarrage ──────────────────────────────────────────────────────────────────

/**
 * Démarre l'annonce si COMET_ANNONCE_LOCALE=1. Rend { arreter } ou null.
 * Options de test : `port` (d'écoute, 5353 par défaut), `adresseEcoute`, `multicast:false`.
 */
export function demarrerAnnonceLocale({
  env = process.env, port = Number(env.PORT) || 4800, host = env.HOST || '0.0.0.0',
  portEcoute = PORT_MDNS, adresseEcoute = '0.0.0.0', multicast = true, journal = console,
  adresses,
} = {}) {
  if (env.COMET_ANNONCE_LOCALE !== '1') return null;
  if (/^(127\.|localhost$|::1$)/.test(host)) {
    journal.warn?.('[annonce-locale] HOST écoute la boucle locale seulement : rien à annoncer sur le réseau.');
    return null;
  }
  const fiche = creerFiche({
    nom: env.COMET_ANNONCE_NOM || os.hostname(), port: Number(env.COMET_ANNONCE_PORT) || port,
    adresse: env.COMET_ANNONCE_ADRESSE || '', ...(adresses ? { adresses } : {}),
  });
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let ferme = false;
  const envoyer = (paquet, vers) => { if (!ferme) socket.send(paquet, vers.port, vers.address, () => {}); };
  const annoncer = (facteur) => envoyer(encoderPaquet({ reponse: true, ...fiche.tout(facteur) }), { address: GROUPE, port: PORT_MDNS });

  socket.on('error', (e) => { journal.warn?.(`[annonce-locale] ${e.message}`); });
  socket.on('message', (buf, rinfo) => {
    const r = traiterPaquet(fiche, buf, rinfo);
    if (r) envoyer(r.paquet, r.vers);
  });
  const minuteries = [];
  socket.bind(portEcoute, adresseEcoute, () => {
    if (!multicast) return;
    try { socket.setMulticastTTL(255); socket.setMulticastLoopback(true); } catch {}
    for (const ip of adressesLocales()) { try { socket.addMembership(GROUPE, ip); } catch {} }
    // Annonce spontanée, deux fois à une seconde d'écart (RFC 6762 § 8.3).
    annoncer(1);
    minuteries.push(setTimeout(() => annoncer(1), 1000));
    journal.log?.(`[annonce-locale] « ${fiche.instance} » annoncé sur le réseau local.`);
  });
  return {
    fiche,
    socket,
    arreter() {
      if (ferme) return;
      minuteries.forEach(clearTimeout);
      if (multicast) { try { annoncer(0); } catch {} } // adieu : durée 0
      ferme = true;
      setTimeout(() => { try { socket.close(); } catch {} }, 50);
    },
  };
}
