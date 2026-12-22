// Trouver les serveurs Crymios du réseau local (DNS-SD, service `_crymios._tcp`).
//
// Le serveur s'annonce quand on le lui demande (server/src/services/annonce-locale.js,
// COMET_ANNONCE_LOCALE=1). Ici, on POSE la question : une requête « PTR _crymios._tcp.local »
// envoyée au groupe mDNS depuis un port quelconque. Un répondeur mDNS répond alors
// directement à ce port (« legacy unicast », RFC 6762 § 6.7) : l'app n'a pas besoin
// d'occuper le port 5353, que Windows garde souvent pour lui.
//
// Une socket par interface réseau : sur un PC qui a aussi un VPN ou une carte virtuelle,
// la question partirait sinon par une seule d'entre elles, peut-être la mauvaise.
//
// Ce module ne fait que PROPOSER : une adresse trouvée passe par la même vérification
// qu'une adresse saisie (/api/health), et l'adresse exacte est montrée avant le « oui ».
// N'importe qui sur le réseau peut s'annoncer « Crymios » : le nom reçu est du texte à
// afficher, jamais une adresse à suivre sans la montrer.
const dgram = require('node:dgram');
const os = require('node:os');

const TYPE_SERVICE = '_crymios._tcp.local';
const GROUPE = '224.0.0.251';
const PORT_MDNS = 5353;
const T = { A: 1, PTR: 12, TXT: 16, SRV: 33 };

function encoderNom(nom) {
  const morceaux = [];
  for (const etiquette of nom.split('.')) {
    const b = Buffer.from(etiquette, 'utf8');
    if (b.length) morceaux.push(Buffer.from([b.length]), b);
  }
  morceaux.push(Buffer.from([0]));
  return Buffer.concat(morceaux);
}

/** La question : PTR _crymios._tcp.local, classe IN avec le bit « réponse directe » (QU). */
function paquetQuestion(id) {
  const tete = Buffer.alloc(12);
  tete.writeUInt16BE(id, 0);
  tete.writeUInt16BE(1, 4);
  const fin = Buffer.alloc(4);
  fin.writeUInt16BE(T.PTR, 0);
  fin.writeUInt16BE(0x8001, 2);
  return Buffer.concat([tete, encoderNom(TYPE_SERVICE), fin]);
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

/** Décode les enregistrements d'une réponse (réponses + autorité + additionnels). Lève si abîmé. */
function lireReponse(buf) {
  if (buf.length < 12) throw new Error('Paquet DNS trop court.');
  if (!(buf.readUInt16BE(2) & 0x8000)) return [];
  const nbQ = buf.readUInt16BE(4);
  const nbR = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < nbQ; i++) pos = lireNom(buf, pos).fin + 4;
  const enregistrements = [];
  for (let i = 0; i < nbR; i++) {
    const { nom, fin } = lireNom(buf, pos);
    if (fin + 10 > buf.length) throw new Error('Enregistrement DNS tronqué.');
    const type = buf.readUInt16BE(fin);
    const ttl = buf.readUInt32BE(fin + 4);
    const longueur = buf.readUInt16BE(fin + 8);
    const d = fin + 10;
    if (d + longueur > buf.length) throw new Error('Données DNS tronquées.');
    let donnees = null;
    if (type === T.A && longueur === 4) donnees = [...buf.subarray(d, d + 4)].join('.');
    else if (type === T.PTR) donnees = lireNom(buf, d).nom;
    else if (type === T.SRV) donnees = { port: buf.readUInt16BE(d + 4), cible: lireNom(buf, d + 6).nom };
    else if (type === T.TXT) {
      donnees = {};
      for (let p = d; p < d + longueur;) {
        const n = buf[p];
        const texte = buf.toString('utf8', p + 1, Math.min(p + 1 + n, d + longueur));
        const egal = texte.indexOf('=');
        if (egal > 0) donnees[texte.slice(0, egal).toLowerCase()] = texte.slice(egal + 1);
        p += 1 + n;
      }
    }
    if (donnees !== null) enregistrements.push({ nom, type, ttl, donnees });
    pos = d + longueur;
  }
  return enregistrements;
}

const minus = (s) => String(s).toLowerCase().replace(/\.$/, '');
const PRIVEE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.)/;
// Un serveur multi-cartes (ou sur ce PC même) répond par chacune : on garde l'adresse la plus
// probable d'un réseau domestique ou d'entreprise, avant celles des cartes virtuelles
// (WSL, Hyper-V, Docker sont en 172.16/12) et des adresses de secours.
const rang = (ip) => [/^192\.168\./, /^10\./, /^172\./, /^169\.254\./, /^127\./].findIndex((r) => r.test(ip));

/**
 * Assemble ce qu'ont dit les répondeurs. `reponses` : [{ enregistrements, de }] où `de` est
 * l'adresse IP qui a répondu. Rend [{ nom, origine, adresseAnnoncee }], un par serveur.
 */
function assembler(reponses) {
  const vus = new Map();
  for (const { enregistrements, de } of reponses) {
    const instances = enregistrements
      .filter((r) => r.type === T.PTR && minus(r.nom) === TYPE_SERVICE && r.ttl > 0)
      .map((r) => r.donnees);
    for (const instance of instances) {
      const srv = enregistrements.find((r) => r.type === T.SRV && minus(r.nom) === minus(instance));
      if (!srv) continue;
      const txt = enregistrements.find((r) => r.type === T.TXT && minus(r.nom) === minus(instance))?.donnees || {};
      if (txt.app && txt.app !== 'crymios') continue;
      const adressesA = enregistrements.filter((r) => r.type === T.A && minus(r.nom) === minus(srv.donnees.cible)).map((r) => r.donnees);
      // L'adresse d'où vient la réponse a fait ses preuves : elle nous a joints. Sinon, une A privée.
      const ip = PRIVEE.test(de || '') ? de : adressesA.find((a) => PRIVEE.test(a));
      if (!ip) continue;
      const origine = `http://${ip}:${srv.donnees.port}`;
      const nomLisible = instance.slice(0, instance.length - TYPE_SERVICE.length).replace(/\.$/, '') || 'Crymios';
      // Une instance porte un nom unique sur le réseau (DNS-SD) : c'est la clé.
      const cle = minus(instance);
      const avant = vus.get(cle);
      if (!avant || rang(ip) < avant.rang) vus.set(cle, { rang: rang(ip), nom: nomLisible.slice(0, 63), origine, adresseAnnoncee: txt.adresse || '' });
    }
  }
  return [...vus.values()].map(({ rang: _r, ...s }) => s);
}

/** Interfaces IPv4 du poste (hors boucle locale), où poser la question. */
function interfacesLocales(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const liste of Object.values(interfaces)) for (const i of liste || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  return out;
}

/**
 * Pose la question sur chaque interface et attend les réponses `duree` ms.
 * Options de test : `cible` (au lieu du groupe mDNS), `interfaces` (adresses d'où partir).
 * Ne lève jamais : un réseau sans multicast rend simplement une liste vide.
 */
function chercherServeurs({ duree = 1500, cible = { address: GROUPE, port: PORT_MDNS }, interfaces = interfacesLocales() } = {}) {
  return new Promise((resolve) => {
    const reponses = [];
    const sockets = [];
    const id = Math.floor(Math.random() * 0xffff) + 1;
    const question = paquetQuestion(id);
    for (const adresse of interfaces) {
      const s = dgram.createSocket({ type: 'udp4' });
      sockets.push(s);
      s.on('error', () => { try { s.close(); } catch {} });
      s.on('message', (buf, rinfo) => {
        try { reponses.push({ enregistrements: lireReponse(buf), de: rinfo.address }); } catch {}
      });
      s.bind(0, adresse, () => {
        try { s.setMulticastInterface(adresse); } catch {}
        s.send(question, cible.port, cible.address, () => {});
        // Une seconde fois un peu plus tard : un paquet UDP perdu ne doit pas cacher un serveur.
        setTimeout(() => { try { s.send(question, cible.port, cible.address, () => {}); } catch {} }, Math.min(400, duree / 3));
      });
    }
    setTimeout(() => {
      for (const s of sockets) { try { s.close(); } catch {} }
      resolve(assembler(reponses));
    }, duree);
  });
}

module.exports = { chercherServeurs, assembler, lireReponse, paquetQuestion, TYPE_SERVICE };
