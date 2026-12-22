// Lot L4 (docs/stockage-et-fichiers.md) : le serveur s'annonce sur le réseau local
// (DNS-SD, _crymios._tcp) et l'app de bureau le trouve. Les deux ont chacun leur codec :
// ces tests vérifient qu'ils s'entendent, d'abord paquet par paquet, puis par de vraies
// sockets UDP sur la boucle locale (sans multicast, que l'environnement de test n'a pas
// toujours).
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { describe, it, expect, afterEach } from 'vitest';
import {
  creerFiche, traiterPaquet, encoderPaquet, lireQuestions, nomInstance, demarrerAnnonceLocale, TYPE_SERVICE,
} from '../src/services/annonce-locale.js';

const require = createRequire(import.meta.url);
const { chercherServeurs, assembler, lireReponse, paquetQuestion } = require('../../desktop/serveurs-locaux.cjs');

const fiche = (extra = {}) => creerFiche({ nom: 'Serveur de la maison', port: 4800, hote: 'box', adresses: () => ['192.168.1.20'], ...extra });
const silencieux = { log() {}, warn() {} };

describe('réponse à la question de l\'app de bureau', () => {
  it('répond directement à l\'expéditeur, avec son identifiant, et l\'app y lit le serveur', () => {
    const question = paquetQuestion(4242);
    const r = traiterPaquet(fiche(), question, { address: '192.168.1.50', port: 53000 });
    expect(r.vers).toEqual({ address: '192.168.1.50', port: 53000 });
    expect(r.paquet.readUInt16BE(0)).toBe(4242);
    const serveurs = assembler([{ enregistrements: lireReponse(r.paquet), de: '192.168.1.20' }]);
    expect(serveurs).toEqual([{ nom: 'Serveur de la maison', origine: 'http://192.168.1.20:4800', adresseAnnoncee: '' }]);
  });

  it('borne les durées à 10 s en réponse directe (RFC 6762 § 6.7)', () => {
    const r = traiterPaquet(fiche(), paquetQuestion(1), { address: '192.168.1.50', port: 53000 });
    expect(lireReponse(r.paquet).every((e) => e.ttl <= 10)).toBe(true);
  });

  it('une question venue du port 5353 reçoit une réponse au groupe, sans identifiant', () => {
    const q = encoderPaquet({ questions: [{ nom: TYPE_SERVICE, type: 12 }] });
    const r = traiterPaquet(fiche(), q, { address: '192.168.1.50', port: 5353 });
    expect(r.vers).toEqual({ address: '224.0.0.251', port: 5353 });
    expect(r.paquet.readUInt16BE(0)).toBe(0);
    expect(r.paquet.readUInt16BE(4)).toBe(0);
  });

  it('répond aussi aux questions sur l\'instance et sur l\'hôte', () => {
    const f = fiche();
    const srv = traiterPaquet(f, encoderPaquet({ questions: [{ nom: f.instance, type: 33 }] }), { address: '1.1.1.1', port: 5353 });
    expect(lireReponse(srv.paquet).some((e) => e.type === 33 && e.donnees.port === 4800)).toBe(true);
    const a = traiterPaquet(f, encoderPaquet({ questions: [{ nom: 'box.local', type: 1 }] }), { address: '1.1.1.1', port: 5353 });
    expect(lireReponse(a.paquet).map((e) => e.donnees)).toEqual(['192.168.1.20']);
  });

  it('se tait pour un autre service, une réponse reçue ou un paquet abîmé', () => {
    const autre = encoderPaquet({ questions: [{ nom: '_http._tcp.local', type: 12 }] });
    expect(traiterPaquet(fiche(), autre, { address: '1.1.1.1', port: 5353 })).toBeNull();
    const reponse = encoderPaquet({ reponse: true, ...fiche().tout() });
    expect(traiterPaquet(fiche(), reponse, { address: '1.1.1.1', port: 5353 })).toBeNull();
    for (const abime of [Buffer.alloc(3), Buffer.concat([paquetQuestion(1).subarray(0, 20)]), Buffer.from([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12])]) {
      expect(traiterPaquet(fiche(), abime, { address: '1.1.1.1', port: 5353 })).toBeNull();
    }
  });

  it('relit ses propres questions, pointeurs de compression compris', () => {
    // « _crymios._tcp.local » puis un pointeur vers lui : le décodeur doit suivre.
    const base = paquetQuestion(7);
    const deux = Buffer.concat([base, Buffer.from([0xc0, 12, 0, 12, 0, 1])]);
    deux.writeUInt16BE(2, 4);
    expect(lireQuestions(deux).questions.map((q) => q.nom)).toEqual([TYPE_SERVICE, TYPE_SERVICE]);
  });
});

describe('ce que l\'app retient', () => {
  it('transmet l\'adresse annoncée (relais https d\'entreprise)', () => {
    const r = traiterPaquet(fiche({ adresse: 'https://courrier.entreprise.lan' }), paquetQuestion(1), { address: '192.168.1.50', port: 53000 });
    expect(assembler([{ enregistrements: lireReponse(r.paquet), de: '192.168.1.20' }])[0].adresseAnnoncee).toBe('https://courrier.entreprise.lan');
  });

  it('ignore un adieu (durée 0) et un autre logiciel annoncé sous le même type', () => {
    const adieu = encoderPaquet({ reponse: true, ...fiche().tout(0) });
    expect(assembler([{ enregistrements: lireReponse(adieu), de: '192.168.1.20' }])).toEqual([]);
    const intrus = encoderPaquet({ reponse: true, ...creerFiche({ nom: 'x', port: 1, hote: 'x', adresses: () => ['192.168.1.9'] }).tout() });
    const enr = lireReponse(intrus).map((e) => (e.type === 16 ? { ...e, donnees: { app: 'autre' } } : e));
    expect(assembler([{ enregistrements: enr, de: '192.168.1.9' }])).toEqual([]);
  });

  it('n\'invente pas d\'adresse publique : sans IP privée, pas de serveur', () => {
    const r = traiterPaquet(creerFiche({ nom: 'x', port: 4800, hote: 'x', adresses: () => ['203.0.113.5'] }), paquetQuestion(1), { address: '1.1.1.1', port: 53000 });
    expect(assembler([{ enregistrements: lireReponse(r.paquet), de: '203.0.113.5' }])).toEqual([]);
  });

  it('un même serveur entendu deux fois n\'apparaît qu\'une fois', () => {
    const r = traiterPaquet(fiche(), paquetQuestion(1), { address: '192.168.1.50', port: 53000 });
    const enr = lireReponse(r.paquet);
    expect(assembler([{ enregistrements: enr, de: '192.168.1.20' }, { enregistrements: enr, de: '192.168.1.20' }])).toHaveLength(1);
  });

  it('le nom annoncé tient en une étiquette DNS', () => {
    expect(nomInstance('a.b.c')).toBe('a b c');
    expect(Buffer.byteLength(nomInstance('é'.repeat(80)), 'utf8')).toBeLessThanOrEqual(63);
    expect(nomInstance('')).toBe('Crymios');
  });
});

describe('démarrage', () => {
  let annonce = null;
  afterEach(() => { annonce?.arreter(); annonce = null; });

  it('n\'annonce rien par défaut', () => {
    expect(demarrerAnnonceLocale({ env: {}, journal: silencieux })).toBeNull();
    expect(demarrerAnnonceLocale({ env: { COMET_ANNONCE_LOCALE: 'oui' }, journal: silencieux })).toBeNull();
  });

  it('n\'annonce pas un serveur qui n\'écoute que la boucle locale', () => {
    expect(demarrerAnnonceLocale({ env: { COMET_ANNONCE_LOCALE: '1' }, host: '127.0.0.1', journal: silencieux })).toBeNull();
  });

  it('l\'app de bureau trouve le serveur par de vraies sockets', async () => {
    annonce = demarrerAnnonceLocale({
      env: { COMET_ANNONCE_LOCALE: '1', COMET_ANNONCE_NOM: 'Bureau de Léa' }, port: 4877,
      portEcoute: 0, adresseEcoute: '127.0.0.1', multicast: false, journal: silencieux, adresses: () => ['192.168.1.20'],
    });
    await once(annonce.socket, 'listening');
    const { port } = annonce.socket.address();
    const trouves = await chercherServeurs({ duree: 600, cible: { address: '127.0.0.1', port }, interfaces: ['127.0.0.1'] });
    expect(trouves).toEqual([{ nom: 'Bureau de Léa', origine: 'http://127.0.0.1:4877', adresseAnnoncee: '' }]);
  });

  it('une recherche sans personne pour répondre rend une liste vide', async () => {
    expect(await chercherServeurs({ duree: 300, cible: { address: '127.0.0.1', port: 9 }, interfaces: ['127.0.0.1'] })).toEqual([]);
  });
});

describe('serveur entendu par plusieurs cartes réseau', () => {
  it('garde une seule entrée, à l\'adresse du réseau domestique plutôt qu\'à celle de WSL', () => {
    const r = traiterPaquet(fiche(), paquetQuestion(1), { address: '192.168.1.50', port: 53000 });
    const enr = lireReponse(r.paquet);
    const vus = assembler([{ enregistrements: enr, de: '172.17.208.1' }, { enregistrements: enr, de: '192.168.1.15' }, { enregistrements: enr, de: '10.0.0.4' }]);
    expect(vus).toEqual([{ nom: 'Serveur de la maison', origine: 'http://192.168.1.15:4800', adresseAnnoncee: '' }]);
  });
});
