// La relève du relais personnel (client/src/relais-releve.js), avec le VRAI module disque et un
// relais simulé. La chaîne entière, avec le vrai relais, est dans relais-courrier/test/.
//
// Ce que ces tests protègent — chacun est une façon de PERDRE du courrier ou d'en être trompé :
//   • un accusé envoyé avant que la copie soit écrite, relue et rouverte ;
//   • un message illisible qui serait accusé (donc effacé), ou qui bloquerait les suivants ;
//   • un accusé perdu qui remettrait « non lu » un message déjà classé ;
//   • un message du relais qui écraserait un message du serveur ;
//   • une app de bureau qui servirait de passage vers le réseau local.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exportPublicKey, generateKeyPair } from '../src/crypto.js';
import { lireCourrierLocal, modifierLocal, viderCache } from '../src/courrier-local.js';
import { elementDuCourriel, messageErreur, numeroLocal, releverRelais } from '../src/relais-releve.js';
import { ErreurRelais } from '../src/relais-courrier.js';
import * as formatRelais from '../../relais-courrier/src/format.js';

const require = createRequire(import.meta.url);
const disque = require('../../desktop/courrier-local.cjs');
const { origineRelais, demander } = require('../../desktop/relais-courrier.cjs');

const EMAIL = 'lea@crymios.mail';
const RECU = Date.parse('2026-12-22T09:00:00Z');
const te = new TextEncoder();
let racine; let paire; let publique; let journal;

const pont = (extra = {}) => ({
  identite: async () => ({ cle: 'a'.repeat(32), nom: 'App de bureau (Windows)' }),
  ecrire: async (c, n, o) => { journal.push('ecrire'); return disque.ecrire(racine, c, n, o); },
  lister: async (c) => disque.lister(racine, c),
  lire: async (c, n) => { journal.push('lire'); return disque.lire(racine, c, n); },
  supprimer: async (c, n) => disque.supprimer(racine, c, n),
  ...extra,
});
const courriel = (objet, date = 'Tue, 22 Dec 2026 09:55:00 +0100') =>
  te.encode(`From: Zoé <zoe@exemple.org>\r\nTo: lea@acme.test\r\nDate: ${date}\r\nSubject: ${objet}\r\n\r\nBonjour.\r\n`);

/** Un relais simulé qui scelle avec le vrai format du relais. */
async function relaisSimule(objets, { cle = publique, accuser = true } = {}) {
  const attente = await Promise.all(objets.map(async (o, i) => {
    const id = `${i + 1}`.padEnd(32, '0');
    const s = await formatRelais.sceller(id, courriel(o), { de: 'zoe@exemple.org', vers: 'lea@acme.test' }, o === 'autre clé' ? (await exportPublicKey(await generateKeyPair())) : cle);
    return { seq: i + 1, recu: RECU + i * 1000, ...s };
  }));
  let inscrit = false;
  return {
    nom: 'PC', attente, casse: !accuser,
    async inscrireAppareil() { inscrit = true; journal.push('inscrire'); },
    async lister({ apres }) {
      if (!inscrit) throw new ErreurRelais(409, 'appareil_inconnu');
      const reste = attente.filter((m) => m.seq > apres);
      return { messages: reste.slice(0, 2), suite: reste.length > 2 };
    },
    async telecharger(id) { journal.push('telecharger'); return attente.find((m) => m.id === id).octets; },
    async accuser([id]) {
      if (this.casse) throw new ErreurRelais(0, 'injoignable');
      journal.push('accuser'); attente.splice(attente.findIndex((m) => m.id === id), 1);
    },
  };
}
const relever = (relais, p = pont()) => releverRelais({ relais, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: p });
const boite = () => lireCourrierLocal({ email: EMAIL, privateKey: paire.privateKey, pont: pont() });

beforeEach(async () => {
  racine = mkdtempSync(path.join(tmpdir(), 'crymios-relais-'));
  paire = await generateKeyPair(); publique = await exportPublicKey(paire); journal = []; viderCache();
});
afterEach(() => rmSync(racine, { recursive: true, force: true }));

describe('relever', () => {
  it('se présente, garde tout (plusieurs pages), et n’accuse qu’après avoir relu', async () => {
    const relais = await relaisSimule(['un', 'deux', 'trois']);
    expect(await relever(relais)).toEqual({ gardes: 3, illisibles: 0, erreur: null });
    expect(journal.slice(0, 5)).toEqual(['inscrire', 'telecharger', 'ecrire', 'lire', 'accuser']);
    expect(relais.attente).toHaveLength(0);
    expect((await boite()).map((m) => m.subject).sort()).toEqual(['deux', 'trois', 'un']);
    const [dossier] = readdirSync(path.join(racine, 'Courrier-local'));
    for (const f of readdirSync(path.join(racine, 'Courrier-local', dossier))) {
      // « @ » n'existe pas en base64 : trois lettres seules y sortent parfois par hasard.
      expect(readFileSync(path.join(racine, 'Courrier-local', dossier, f), 'utf8')).not.toMatch(/zoe@|@acme|Bonjour/);
    }
  });

  it('disque plein : rien n’est accusé, et le message le dit', async () => {
    const relais = await relaisSimule(['un', 'deux']);
    const b = await relever(relais, pont({ ecrire: async () => { throw new Error('ENOSPC'); } }));
    expect(b.erreur).toMatch(/ENOSPC.*Votre relais garde ce message/);
    expect(journal).not.toContain('accuser');
    expect(relais.attente).toHaveLength(2);
  });

  it('un message illisible reste au relais et laisse passer les autres', async () => {
    const relais = await relaisSimule(['un', 'autre clé', 'trois']);
    expect(await relever(relais)).toMatchObject({ gardes: 2, illisibles: 1, erreur: null });
    expect(relais.attente).toHaveLength(1);
  });

  it('un accusé perdu : au passage suivant, « lu » et le classement sont gardés', async () => {
    const relais = await relaisSimule(['un'], { accuser: false });
    expect((await relever(relais)).erreur).toMatch(/ne répond pas/);
    const [m] = await boite();
    await modifierLocal({ email: EMAIL, publicKey: publique, privateKey: paire.privateKey, itemId: m.itemId, changements: { isRead: true, folder: 'archive' }, pont: pont() });
    relais.casse = false; journal = [];
    expect(await relever(relais)).toMatchObject({ gardes: 0, erreur: null });
    expect(journal).toEqual(['lire', 'accuser']); // relu avant d'accuser, jamais réécrit
    expect((await boite())[0]).toMatchObject({ isRead: true, folder: 'archive' });
  });

  it('deux messages au même numéro : le second n’est jamais accusé pour l’autre', async () => {
    await relever(await relaisSimule(['un']));
    const relais = await relaisSimule(['un']);
    relais.attente[0].id = `1${'0'.repeat(30)}f`;
    expect(await relever(relais)).toMatchObject({ gardes: 0, illisibles: 1 });
    expect(relais.attente).toHaveLength(1);
  });

  it('un numéro qui ne peut pas être celui d’un message du serveur', () => {
    for (const id of ['0'.repeat(32), 'f'.repeat(32)]) {
      expect(Number.isSafeInteger(numeroLocal(id))).toBe(true);
      expect(numeroLocal(id)).toBeGreaterThanOrEqual(2 ** 52);
    }
  });
});

describe('un courriel devient un message de la boîte', () => {
  const meta = { id: 'b'.repeat(32), recu: RECU };
  const lire = (brut) => elementDuCourriel({ brut: te.encode(brut.replace(/\n/g, '\r\n')), de: 'rebond@exemple.org', vers: 'lea@acme.test' }, meta);

  it('texte, HTML, image affichée et pièce jointe', async () => {
    const e = await lire(`From: =?utf-8?q?Zo=C3=A9?= <zoe@exemple.org>
To: lea@acme.test
Date: Tue, 22 Dec 2026 09:55:00 +0100
Subject: =?utf-8?q?Photos_d=27=C3=A9t=C3=A9?=
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary=M

--M
Content-Type: multipart/related; boundary=R

--R
Content-Type: text/html; charset=utf-8

<p>Regarde <img src="cid:logo@x"> <img src="https://pisteur.example/p.gif"></p>
--R
Content-Type: image/png
Content-ID: <logo@x>
Content-Transfer-Encoding: base64

iVBORw0KGgo=
--R--
--M
Content-Type: application/pdf; name="devis.pdf"
Content-Disposition: attachment; filename="devis.pdf"
Content-Transfer-Encoding: base64

JVBERi0=
--M--
`);
    expect(e).toMatchObject({ subject: "Photos d'été", from: { email: 'zoe@exemple.org', displayName: 'Zoé' }, folder: 'inbox', isRead: false, sentAt: '2026-12-22 08:55:00', relais: { adresse: 'lea@acme.test' } });
    expect(e.bodyHtml).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(e.bodyHtml).toContain('https://pisteur.example/p.gif'); // bloquée à l'affichage, comme pour tout courrier du dehors
    expect(e.attachments).toEqual([{ index: 0, filename: 'devis.pdf', mimetype: 'application/pdf', size: 5, disponible: true, etat: 'presente', donnees: 'JVBERi0=' }]);
  });

  it('une date absurde ne place pas le message en tête pour toujours', async () => {
    for (const d of ['Thu, 01 Jan 2099 00:00:00 +0000', 'hier', 'Thu, 01 Jan 1970 00:00:00 +0000']) {
      expect((await elementDuCourriel({ brut: courriel('x', d), de: 'a@b.fr', vers: 'l@a.fr' }, meta)).sentAt).toBe('2026-12-22 09:00:00');
    }
  });

  it('sans expéditeur lisible, on montre celui de l’enveloppe ; un message vide passe', async () => {
    expect((await lire('Subject: x\n\ny')).from.email).toBe('rebond@exemple.org');
    expect(await lire('')).toMatchObject({ subject: '', attachments: [] });
  });
});

describe('le passage par l’app de bureau', () => {
  it('n’accepte que l’adresse publique, en https, d’un relais', () => {
    expect(origineRelais('https://crymios-courrier.moi.workers.dev/abc?x')).toBe('https://crymios-courrier.moi.workers.dev');
    for (const u of ['http://relais.exemple.fr', 'https://192.168.1.1', 'https://127.0.0.1', 'https://[::1]', 'https://localhost', 'https://box.local', 'https://nas.lan',
      'https://2130706433', 'https://0x7f.1', 'https://a:b@relais.exemple.fr', 'https://relais.exemple.fr:8443', 'file:///c:/x', 'nimporte']) {
      expect(() => origineRelais(u), u).toThrow('adresse_invalide');
    }
  });

  it('ne joint que les routes du relais, sans redirection, et borne la réponse', async () => {
    const aller = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const u = 'https://relais.exemple.fr';
    expect(await demander({ url: `${u}/admin` }, { fetch: aller })).toEqual({ erreur: 'requete_refusee' });
    expect(await demander({ url: `${u}/v1/../admin` }, { fetch: aller })).toEqual({ erreur: 'requete_refusee' });
    expect(await demander({ url: `${u}/v1/etat`, methode: 'PATCH' }, { fetch: aller })).toEqual({ erreur: 'requete_refusee' });
    expect(await demander({ url: `${u}/v1/x`, methode: 'POST', corps: new Uint8Array(65 * 1024) }, { fetch: aller })).toEqual({ erreur: 'requete_refusee' });
    expect(aller).not.toHaveBeenCalled();
    expect((await demander({ url: `${u}/v1/etat` }, { fetch: aller })).statut).toBe(200);
    expect(aller.mock.calls[0][1]).toMatchObject({ redirect: 'error', credentials: 'omit' });
    const enorme = async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(8 * 1024 * 1024)); } }));
    expect(await demander({ url: `${u}/v1/messages/x` }, { fetch: enorme })).toEqual({ erreur: 'reponse_trop_grosse' });
    expect(await demander({ url: `${u}/v1/etat` }, { fetch: async () => { throw new TypeError('x'); } })).toEqual({ erreur: 'injoignable' });
  });

  it('chaque panne a une phrase qui dit quoi faire', () => {
    for (const raison of ['injoignable', 'adresse_invalide', 'code_installation', 'compte_inconnu', 'horloge', 'http_404', 'code_invalide', 'courriel_invalide', 'derniere_adresse', 'courrier_en_attente']) {
      expect(messageErreur({ raison }), raison).not.toMatch(/a répondu|undefined/);
    }
  });
});
