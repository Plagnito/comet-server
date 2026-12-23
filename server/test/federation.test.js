// Fédération entre serveurs Comet — DEUX vrais serveurs jetables (deux processus, deux
// ports, deux bases temporaires), plus un faux serveur « C » tenu par le test lui-même
// pour forger ce qu'un serveur honnête n'enverrait jamais : signature falsifiée, rejeu,
// usurpation, date périmée, changement de clé.
//
// Le chiffrement est celui du CLIENT (client/src/crypto.js), exécuté ici en Node : le test
// prouve donc qu'un message chiffré par Camille sur A est lisible par Dominique sur B, et
// que ni A ni B n'en ont vu le contenu.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';

import * as cc from '../../client/src/crypto.js';
import { verifierDestinatairesFederes } from '../../client/src/federation.js';
import { app } from '../src/server.js';
import { chaineCanonique, digestDe, nouveauNonce, signer, texteRotation, empreinte, suivreRotations, texteCle, texteCle2 } from '../src/federation/signature.js';
import { texteCertificat } from '../src/services/signature-auteur.js';
import { appeler, estAdressePrivee, ErreurReseau } from '../src/federation/reseau.js';
import { raisonLisible } from '../src/federation/service.js';
import { ErreurFederation } from '../src/federation/pairs.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Fédération-très-solide-2026!';

const portLibre = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, { delai = 10_000, pas = 100 } = {}) {
  const fin = Date.now() + delai;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fin) throw new Error('délai dépassé');
    await attendre(pas);
  }
}

// ── Faux serveur C (le test signe en son nom) ───────────────────────────────
function paireEd() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), priv: privateKey };
}
const C = { domaine: 'serveur-c.test', cle: paireEd(), rotation: null, port: 0, srv: null, cles: {} };
// Un serveur déclaré mais éteint : rien n'écoute sur son port.
const ETEINT = { domaine: 'eteint.test', port: 0 };

function demarrerC() {
  return new Promise((resolve) => {
    C.srv = http.createServer((req, res) => {
      if (req.url === '/.well-known/comet') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ comet: 1, domaine: C.domaine, cle: C.cle.pub, api: `http://127.0.0.1:${C.port}/api/federation/v1`, rotation: C.rotation }));
      }
      // Annuaire de C : ce que le test y a mis (C.cles), attesté par la clé courante de C.
      if (req.url === '/api/federation/v1/cles' && req.method === 'POST') {
        let brut = '';
        req.on('data', (d) => { brut += d; });
        return req.on('end', () => {
          const { adresses = [] } = JSON.parse(brut || '{}');
          const date = new Date().toISOString();
          const cles = {};
          for (const a of adresses) {
            const e = C.cles[a];
            if (!e) { cles[a] = null; continue; }
            const enr = { adresse: a, cle: e.cle, date };
            cles[a] = {
              ...enr, nom: e.nom || a, signature: signer(C.cle.priv, texteCle(enr)),
              cleSignature: e.cleSignature, signature2: signer(C.cle.priv, texteCle2({ ...enr, cleSignature: e.cleSignature })),
              certificat: e.certificat || '',
            };
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ cles }));
        });
      }
      res.statusCode = 404; res.end('{}');
    });
    C.srv.listen(C.port, '127.0.0.1', resolve);
  });
}

// ── Les deux vrais serveurs ─────────────────────────────────────────────────
const S = {
  a: { domaine: 'serveur-a.test', secret: 'secret-serveur-A-pour-les-tests-0123456789' },
  b: { domaine: 'serveur-b.test', secret: 'secret-serveur-B-pour-les-tests-9876543210' },
};
const dossier = mkdtempSync(join(tmpdir(), 'comet-federation-'));

function lancer(s, hotes) {
  const env = { ...process.env };
  delete env.COMET_SEED_DEMO;
  Object.assign(env, {
    NODE_ENV: 'test',
    PORT: String(s.port),
    HOST: '127.0.0.1',
    JWT_SECRET: s.secret,
    COMET_DB_PATH: s.db,
    COMET_INSCRIPTION: 'ouverte',
    COMET_DOMAINE: s.domaine,
    COMET_FEDERATION: 'ouverte',
    COMET_FEDERATION_HOTES: hotes,
    COMET_FEDERATION_DEBIT: '40',
  });
  s.proc = spawn(process.execPath, [SERVEUR], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = '';
  s.proc.stdout.on('data', (d) => { s.journal += d; });
  s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => { try { return (await fetch(`${s.url}/api/health`)).ok; } catch { return false; } }, { delai: 30_000 });
}

async function api(s, methode, chemin, jeton, corps) {
  const r = await fetch(`${s.url}/api${chemin}`, {
    method: methode,
    headers: { 'content-type': 'application/json', ...(jeton ? { authorization: `Bearer ${jeton}` } : {}) },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const texte = await r.text();
  let json = null; try { json = JSON.parse(texte); } catch { /* */ }
  return { statut: r.status, json, texte };
}

// Un compte créé exactement comme le fait l'interface : paire RSA générée côté client,
// clé privée enveloppée par le mot de passe.
async function inscrire(s, local, nom) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const encPrivateKey = await cc.wrapPrivateKey(kp, MDP);
  const r = await api(s, 'POST', '/auth/register', null, { email: `${local}@comet.mail`, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey });
  expect(r.statut, r.texte).toBe(201);
  return { jeton: r.json.token, email: `${local}@comet.mail`, publicKey, privee: kp.privateKey };
}

// Envoi chiffré, comme Compose : résolution, vérification de l'attestation, chiffrement.
async function envoyer(s, moi, a, sujet, corps, inReplyTo = null) {
  const res = await api(s, 'GET', `/users/recipients?emails=${encodeURIComponent(a)}`, moi.jeton);
  expect(res.statut, res.texte).toBe(200);
  expect(res.json.federationErrors, JSON.stringify(res.json)).toEqual([]);
  const dest = res.json.recipients.find((r) => r.email === a);
  expect(dest, JSON.stringify(res.json)).toBeTruthy();
  expect(dest.federe).toBeTruthy();
  expect(await cc.verifierEnregistrementCle(dest.federe.enregistrement, dest.federe.serveur.cle)).toBe(true);
  const enc = await cc.encryptMessage({ subject: sujet, body: corps, attachments: [] }, { [moi.email]: moi.publicKey, [a]: dest.publicKey });
  const r = await api(s, 'POST', '/mail', moi.jeton, { encrypted: true, to: [a], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys, inReplyTo });
  expect(r.statut, r.texte).toBe(201);
  return { ...r.json, dest };
}

async function boite(s, moi) {
  const r = await api(s, 'GET', '/mail?folder=inbox', moi.jeton);
  return r.json.items;
}

// ── Requêtes forgées au nom de C ────────────────────────────────────────────
function signee(objet, { cle = C.cle, emetteur = C.domaine, hote = S.b.domaine, chemin = '/v1/livraison', date = new Date().toISOString(), nonce = nouveauNonce(), corpsBrut = null } = {}) {
  const corps = corpsBrut ?? Buffer.from(JSON.stringify(objet));
  const digest = digestDe(corps);
  const signature = signer(cle.priv, chaineCanonique({ methode: 'POST', hote, chemin, emetteur, date, nonce, digest }));
  return {
    corps,
    entetes: { 'content-type': 'application/json', 'comet-emetteur': emetteur, 'comet-date': date, 'comet-nonce': nonce, 'content-digest': digest, 'comet-signature': signature },
  };
}
const poster = (s, chemin, req) => fetch(`${s.url}/api/federation/v1${chemin}`, { method: 'POST', headers: req.entetes, body: req.corps })
  .then(async (r) => ({ statut: r.status, json: await r.json().catch(() => null) }));

const livraisonDeC = (pour = 'dominique@serveur-b.test', de = 'eve@serveur-c.test') => ({
  v: 1, id: `comet:${randomUUID()}@${C.domaine}`, enReponseA: null,
  de: { adresse: de, nom: 'Ève', cle: 'Y2xlLWZpY3RpdmUtZGUtdGVzdA==' },
  a: [pour], cc: [], envoyeLe: new Date().toISOString(),
  chiffre: { ciphertext: 'Y2hpZmZyZQ==', iv: 'aXYtZGUtdGVzdA==' },
  cles: { [pour]: 'Y2xlLWVudmVsb3BwZWU=' },
});

let camille, dominique;

beforeAll(async () => {
  [S.a.port, S.b.port, C.port, ETEINT.port] = await Promise.all([portLibre(), portLibre(), portLibre(), portLibre()]);
  S.a.db = join(dossier, 'a.db');
  S.b.db = join(dossier, 'b.db');
  await demarrerC();
  await Promise.all([
    lancer(S.a, `${S.b.domaine}=http://127.0.0.1:${S.b.port}`),
    lancer(S.b, `${S.a.domaine}=http://127.0.0.1:${S.a.port},${C.domaine}=http://127.0.0.1:${C.port},${ETEINT.domaine}=http://127.0.0.1:${ETEINT.port}`),
  ]);
  camille = await inscrire(S.a, 'camille', 'Camille');
  dominique = await inscrire(S.b, 'dominique', 'Dominique');
}, 60_000);

afterAll(async () => {
  for (const s of [S.a, S.b]) {
    if (s.proc && s.proc.exitCode === null) {
      const fini = new Promise((r) => s.proc.once('exit', r));
      s.proc.kill();
      await Promise.race([fini, attendre(5000)]);
    }
  }
  await new Promise((r) => (C.srv ? C.srv.close(r) : r()));
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* fichiers encore ouverts : le dossier temporaire sera nettoyé par le système */ }
});

describe('fédération — désactivée par défaut', () => {
  it('sans COMET_DOMAINE, rien n\'est publié ni accepté', async () => {
    expect((await request(app).get('/.well-known/comet')).status).toBe(404);
    expect((await request(app).post('/api/federation/v1/livraison').send({})).status).toBe(404);
  });
});

describe('fédération — deux serveurs', () => {
  it('chaque serveur publie son identité', async () => {
    const r = await fetch(`${S.a.url}/.well-known/comet`).then((x) => x.json());
    expect(r.comet).toBe(1);
    expect(r.domaine).toBe(S.a.domaine);
    expect(r.api).toBe(`${S.a.url}/api/federation/v1`);
    expect(r.empreinte).toBe(empreinte(r.cle));
    const etat = await api(S.a, 'GET', '/federation/etat', camille.jeton);
    expect(etat.json).toMatchObject({ active: true, domaine: S.a.domaine, adresse: 'camille@serveur-a.test', empreinteServeur: r.empreinte });
  });

  it('Camille (A) écrit à Dominique (B) : chiffré, lisible par Dominique seulement', async () => {
    await envoyer(S.a, camille, 'dominique@serveur-b.test', 'Bonjour de A', 'Message secret de Camille');
    const deCamille = (l) => l.find((x) => x.from?.email === 'camille@serveur-a.test');
    const m = await jusqua(async () => deCamille(await boite(S.b, dominique)));
    expect(m.isEncrypted).toBe(true);
    expect(m.subject).toBeNull();                       // le serveur B n'a pas le texte
    expect(m.from.email).toBe('camille@serveur-a.test');
    expect(m.from.federe.domaine).toBe(S.a.domaine);
    const clair = await cc.decryptMessage(m.ciphertext, m.iv, m.encKey, dominique.privee);
    expect(clair).toMatchObject({ subject: 'Bonjour de A', body: 'Message secret de Camille' });

    // Ni A ni B n'ont le texte en base.
    for (const s of [S.a, S.b]) {
      const base = new DatabaseSync(s.db, { readOnly: true });
      const fuite = base.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject LIKE '%Bonjour de A%' OR body LIKE '%secret de Camille%' OR ciphertext LIKE '%secret%'").get().n;
      base.close();
      expect(fuite).toBe(0);
    }
  });

  it('Dominique (B) répond à Camille (A) : même fil des deux côtés', async () => {
    const recu = (await boite(S.b, dominique)).find((x) => x.from?.email === 'camille@serveur-a.test');
    await envoyer(S.b, dominique, 'camille@serveur-a.test', 'RE: Bonjour de A', 'Réponse de Dominique', recu.messageId);
    const items = await jusqua(async () => { const l = await boite(S.a, camille); return l.find((x) => x.from.email === 'dominique@serveur-b.test') && l; });
    const rep = items.find((x) => x.from.email === 'dominique@serveur-b.test');
    const clair = await cc.decryptMessage(rep.ciphertext, rep.iv, rep.encKey, camille.privee);
    expect(clair.body).toBe('Réponse de Dominique');
    const detail = await api(S.a, 'GET', `/mail/${rep.itemId}`, camille.jeton);
    // Le fil vu par Camille contient son message d'origine ET la réponse venue de B.
    expect(detail.json.item.thread.length).toBe(2);
    const base = new DatabaseSync(S.a.db, { readOnly: true });
    const fils = base.prepare('SELECT COUNT(DISTINCT thread_id) AS n FROM messages WHERE is_encrypted = 1').get().n;
    base.close();
    expect(fils).toBe(1);
  });

  it('les deux correspondants calculent le même numéro de sécurité', async () => {
    const vuParCamille = await cc.numeroDeSecurite('camille@serveur-a.test', camille.publicKey, 'dominique@serveur-b.test', dominique.publicKey);
    const vuParDominique = await cc.numeroDeSecurite('dominique@serveur-b.test', dominique.publicKey, 'camille@serveur-a.test', camille.publicKey);
    expect(vuParCamille).toMatch(/^(\d{5} ){11}\d{5}$/);
    expect(vuParCamille).toBe(vuParDominique);
  });

  it('signature de l’auteur : la clé de Camille traverse la fédération, attestée, et son message arrive signé', async () => {
    // Camille publie son identité de signature sur A.
    const id = await cc.creerIdentiteSignature(camille.privee);
    const pub = await api(S.a, 'POST', '/users/cle-signature', camille.jeton, { publicKey: id.publicKey, enveloppe: id.enveloppe });
    expect(pub.statut, pub.texte).toBe(201);

    // Dominique résout Camille depuis B : la clé de signature vient attestée par A (v2),
    // et l'appareil le vérifie lui-même, sans croire B.
    const res = await api(S.b, 'GET', `/users/recipients?emails=${encodeURIComponent('camille@serveur-a.test')}`, dominique.jeton);
    const enr = res.json.recipients.find((r) => r.email === 'camille@serveur-a.test').federe;
    expect(enr.enregistrement.cleSignature).toBe(id.publicKey);
    expect(await cc.verifierEnregistrementCleV2(enr.enregistrement, enr.serveur.cle)).toBe(true);
    expect(await cc.verifierEnregistrementCleV2({ ...enr.enregistrement, cleSignature: S.b.domaine }, enr.serveur.cle)).toBe(false);

    // Camille écrit, signé ; Dominique lit et vérifie sur son appareil.
    const a = 'dominique@serveur-b.test';
    const dest = (await api(S.a, 'GET', `/users/recipients?emails=${encodeURIComponent(a)}`, camille.jeton)).json.recipients.find((r) => r.email === a);
    const cles = { [camille.email]: camille.publicKey, [a]: dest.publicKey };
    const objet = await cc.signerContenu({ subject: 'Signé de A', body: 'Vraiment de Camille', attachments: [] }, { lecteurs: Object.keys(cles), identite: id });
    const enc = await cc.encryptMessage(objet, cles);
    const r = await api(S.a, 'POST', '/mail', camille.jeton, { encrypted: true, to: [a], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys });
    expect(r.statut, r.texte).toBe(201);
    const m = await jusqua(async () => (await boite(S.b, dominique)).find((x) => x.from?.email === 'camille@serveur-a.test' && x.messageId && x.ciphertext === enc.ciphertext));
    expect(m.from.signPublicKey).toBe(id.publicKey);
    const v = await cc.verifierContenu(await cc.decryptMessage(m.ciphertext, m.iv, m.encKey, dominique.privee));
    expect(v.objet.body).toBe('Vraiment de Camille');
    expect(cc.etatSignature(v, { cleAnnuaire: m.from.signPublicKey, mesAdresses: [a] }).niveau).toBe('signe');
  });

  it('certificat de la clé de chiffrement : il traverse la fédération, et l’appareil le contrôle comme pour un voisin', async () => {
    // Camille a déjà son identité (test précédent) ; elle certifie sa clé RSA.
    const me = await api(S.a, 'GET', '/auth/me', camille.jeton);
    const id = await cc.ouvrirIdentiteSignature(me.json.encSignKey, camille.privee, me.json.signPublicKey);
    const certificat = await cc.certifierCle(id, camille.publicKey);
    expect((await api(S.a, 'PUT', '/users/certificat-cle', camille.jeton, { certificat })).statut).toBe(200);

    const resoudre = async () => (await api(S.b, 'GET', `/users/recipients?emails=${encodeURIComponent('camille@serveur-a.test')}`, dominique.jeton)).json;
    const res = await resoudre();
    expect(res.federationErrors).toEqual([]);
    const dest = res.recipients.find((r) => r.email === 'camille@serveur-a.test');
    expect(dest.federe.enregistrement.certificat).toBe(certificat);

    // B le retient aussi : /users/keys (lu par le poste Windows) le rend pour Camille…
    const cles = await api(S.b, 'GET', `/users/keys?signature=1&emails=${encodeURIComponent('camille@serveur-a.test')}`, dominique.jeton);
    expect(cles.json.certificats['camille@serveur-a.test']).toBe(certificat);
    expect(cles.json.signatureKeys['camille@serveur-a.test']).toBe(id.publicKey);

    // Côté appareil de Dominique : même table que pour un compte de son propre serveur.
    const retenues = {};
    const opts = (vu = false) => ({ retenue: (a) => retenues[a] || null, certifie: () => vu });
    const ok = await cc.verifierClesDestinataires([dest], opts());
    expect(ok.erreurs).toEqual([]);
    expect(ok.certifiees).toEqual(['camille@serveur-a.test']);
    expect(ok.aRetenir).toEqual([{ adresse: 'camille@serveur-a.test', cle: id.publicKey, remplacer: false }]);
    retenues['camille@serveur-a.test'] = id.publicKey;

    // B (ou A) substitue la clé de chiffrement : le certificat ne la couvre plus → bloqué.
    const autre = await cc.exportPublicKey(await cc.generateKeyPair());
    // Attestée, mais par un autre serveur que celui de l'adresse.
    const ailleurs = await verifierDestinatairesFederes([{ ...dest, federe: { ...dest.federe, domaine: 'autre.test' } }]);
    expect(ailleurs.erreurs[0]).toMatch(/incomplète/);
    const substitue = { ...dest, publicKey: autre, federe: { ...dest.federe, enregistrement: { ...dest.federe.enregistrement, cle: autre } } };
    expect((await cc.verifierClesDestinataires([substitue], opts(true))).erreurs).toHaveLength(1);
    // Certificat retiré en route alors que l'appareil l'avait vu : confirmation.
    const { certificat: _c, ...sansCert } = dest.federe.enregistrement;
    const retire = await cc.verifierClesDestinataires([{ ...dest, federe: { ...dest.federe, enregistrement: sansCert } }], opts(true));
    expect(retire.erreurs).toEqual([]);
    expect(retire.confirmations).toHaveLength(1);
    // L'attestation v2 altérée par le relais : l'appareil refuse avant même le certificat.
    const v2Faux = { ...dest, federe: { ...dest.federe, enregistrement: { ...dest.federe.enregistrement, cleSignature: (await cc.creerIdentiteSignature(camille.privee)).publicKey } } };
    const fed = await verifierDestinatairesFederes([v2Faux]);
    expect(fed.erreurs).toHaveLength(1);
    expect(fed.erreurs[0]).toMatch(/identité/);
    expect((await verifierDestinatairesFederes([dest])).erreurs).toEqual([]);
  });

  it('un compte distant ne peut pas se connecter', async () => {
    const r = await api(S.b, 'POST', '/auth/login', null, { email: 'camille@serveur-a.test', password: '!' });
    expect(r.statut).toBe(401);
  });

  it('une adresse inexistante chez B reste « inconnue » (rien n\'est mis en file)', async () => {
    const r = await api(S.a, 'GET', `/users/recipients?emails=${encodeURIComponent('personne@serveur-b.test')}`, camille.jeton);
    expect(r.json.unknown).toContain('personne@serveur-b.test');
    expect(r.json.recipients).toEqual([]);
  });

  it('le courrier vers un autre serveur est forcément chiffré', async () => {
    const r = await api(S.a, 'POST', '/mail', camille.jeton, { to: ['dominique@serveur-b.test'], subject: 'en clair', body: 'non' });
    expect(r.statut).toBe(400);
    expect(r.json.code).toBe('non_chiffre');
  });
});

describe('fédération — requêtes forgées (faux serveur C)', () => {
  it('une livraison correctement signée par C est acceptée (premier contact : TOFU)', async () => {
    const r = await poster(S.b, '/livraison', signee(livraisonDeC()));
    expect(r.statut, JSON.stringify(r.json)).toBe(200);
    expect(r.json.acceptes).toEqual(['dominique@serveur-b.test']);
  });

  it('C présente une clé de chiffrement que l’identité n’a pas signée → B refuse, sans repli', async () => {
    const identite = paireEd(); const intrus = paireEd();
    const cle = Buffer.from('cle-rsa-fictive-de-eve').toString('base64');
    const juste = signer(identite.priv, texteCertificat(cle));
    C.cles = {
      'eve@serveur-c.test': { cle, cleSignature: identite.pub, certificat: juste },
      'faux@serveur-c.test': { cle, cleSignature: identite.pub, certificat: signer(intrus.priv, texteCertificat(cle)) },
    };
    const r = await api(S.b, 'GET', `/users/recipients?emails=${encodeURIComponent('eve@serveur-c.test,faux@serveur-c.test')}`, dominique.jeton);
    expect(r.statut, r.texte).toBe(200);
    expect(r.json.recipients.find((x) => x.email === 'eve@serveur-c.test').federe.enregistrement.certificat).toBe(juste);
    expect(r.json.recipients.find((x) => x.email === 'faux@serveur-c.test')).toBeUndefined();
    expect(r.json.unknown).not.toContain('faux@serveur-c.test');
    expect(r.json.federationErrors.map((e) => e.adresse)).toEqual(['faux@serveur-c.test']);
    C.cles = {};
  });

  it('demander les clés sans signature est refusé (pas d\'énumération des comptes)', async () => {
    const r = await fetch(`${S.b.url}/api/federation/v1/cles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adresses: ['dominique@serveur-b.test'] }) });
    expect(r.status).toBe(401);
    expect((await r.json()).code).toBe('non_signee');
  });

  it('signature falsifiée → 401', async () => {
    const req = signee(livraisonDeC(), { cle: paireEd() }); // signée par une AUTRE clé
    const r = await poster(S.b, '/livraison', req);
    expect(r.statut).toBe(401);
    expect(r.json.code).toBe('signature');
  });

  it('corps modifié après signature → 401', async () => {
    const req = signee(livraisonDeC());
    const altere = JSON.parse(req.corps.toString()); altere.a = ['autre@serveur-b.test'];
    const r = await poster(S.b, '/livraison', { ...req, corps: Buffer.from(JSON.stringify(altere)) });
    expect(r.statut).toBe(401);
    expect(r.json.code).toBe('digest');
  });

  it('rejeu de la même requête → refusé', async () => {
    const req = signee(livraisonDeC());
    expect((await poster(S.b, '/livraison', req)).statut).toBe(200);
    const deux = await poster(S.b, '/livraison', req);
    expect(deux.statut).toBe(409);
    expect(deux.json.code).toBe('rejeu');
  });

  it('date périmée → 401', async () => {
    const req = signee(livraisonDeC(), { date: new Date(Date.now() - 11 * 60_000).toISOString() });
    const r = await poster(S.b, '/livraison', req);
    expect(r.statut).toBe(401);
    expect(r.json.code).toBe('date');
  });

  it('requête signée pour un AUTRE serveur, rejouée chez B → 401', async () => {
    const req = signee(livraisonDeC(), { hote: S.a.domaine });
    const r = await poster(S.b, '/livraison', req);
    expect(r.statut).toBe(401);
    expect(r.json.code).toBe('signature');
  });

  it('C ne peut pas parler au nom d\'un compte de A (usurpation) → 403', async () => {
    const r = await poster(S.b, '/livraison', signee(livraisonDeC('dominique@serveur-b.test', 'camille@serveur-a.test')));
    expect(r.statut).toBe(403);
    expect(r.json.code).toBe('usurpation');
  });

  it('taille maximale : un corps de plus de 1 Mio est refusé', async () => {
    const gros = livraisonDeC(); gros.chiffre.ciphertext = 'A'.repeat(1100 * 1024);
    expect((await poster(S.b, '/livraison', signee(gros))).statut).toBe(413);
  });

  it('serveur bloqué par l\'admin → 403, puis débloqué → accepté', async () => {
    // Dominique est le premier compte de B : administrateur.
    expect((await api(S.b, 'POST', `/federation/serveurs/${C.domaine}/bloquer`, dominique.jeton)).statut).toBe(200);
    expect((await poster(S.b, '/livraison', signee(livraisonDeC()))).statut).toBe(403);
    expect((await api(S.b, 'POST', `/federation/serveurs/${C.domaine}/debloquer`, dominique.jeton)).statut).toBe(200);
    expect((await poster(S.b, '/livraison', signee(livraisonDeC()))).statut).toBe(200);
  });

  it('clé de C changée SANS rotation signée → gelé jusqu\'à l\'admin', async () => {
    const ancienne = C.cle;
    C.cle = paireEd(); C.rotation = null;
    const r = await poster(S.b, '/livraison', signee(livraisonDeC()));
    expect(r.statut).toBe(403);
    expect(r.json.code).toBe('cle_changee');
    // Même l'ancienne clé ne passe plus : le serveur est gelé.
    expect((await poster(S.b, '/livraison', signee(livraisonDeC(), { cle: ancienne }))).statut).toBe(403);

    const liste = await api(S.b, 'GET', '/federation/serveurs', dominique.jeton);
    const c = liste.json.serveurs.find((x) => x.domaine === C.domaine);
    expect(c.etat).toBe('cle_changee');
    expect(c.empreinteProposee).toBe(empreinte(C.cle.pub));
    // Mauvaise empreinte recopiée : refus.
    expect((await api(S.b, 'POST', `/federation/serveurs/${C.domaine}/accepter-cle`, dominique.jeton, { empreinte: empreinte(ancienne.pub) })).statut).toBe(409);
    expect((await api(S.b, 'POST', `/federation/serveurs/${C.domaine}/accepter-cle`, dominique.jeton, { empreinte: c.empreinteProposee })).statut).toBe(200);
    expect((await poster(S.b, '/livraison', signee(livraisonDeC()))).statut).toBe(200);
  });

  it('rotation signée par l\'ancienne clé → acceptée sans intervention', async () => {
    const ancienne = C.cle;
    const nouvelle = paireEd();
    const date = new Date().toISOString();
    C.rotation = { ancienne: ancienne.pub, date, signature: signer(ancienne.priv, texteRotation({ domaine: C.domaine, nouvelle: nouvelle.pub, date })) };
    C.cle = nouvelle;
    expect((await poster(S.b, '/livraison', signee(livraisonDeC()))).statut).toBe(200);
    // Une rotation signée par une clé quelconque ne vaut rien.
    const intrus = paireEd(); const autre = paireEd();
    C.rotation = { ancienne: intrus.pub, date, signature: signer(intrus.priv, texteRotation({ domaine: C.domaine, nouvelle: autre.pub, date })) };
    C.cle = autre;
    expect((await poster(S.b, '/livraison', signee(livraisonDeC()))).statut).toBe(403);
  });

  it('limite de débit par serveur distant → 429', async () => {
    // B admet 40 livraisons/min par serveur (COMET_FEDERATION_DEBIT). C, gelé au test
    // précédent, est rétabli par l'admin avec sa clé actuelle.
    const liste = await api(S.b, 'GET', '/federation/serveurs', dominique.jeton);
    const c = liste.json.serveurs.find((x) => x.domaine === C.domaine);
    await api(S.b, 'POST', `/federation/serveurs/${C.domaine}/accepter-cle`, dominique.jeton, { empreinte: c.empreinteProposee });
    let statut = 0;
    for (let i = 0; i < 45 && statut !== 429; i++) statut = (await poster(S.b, '/livraison', signee(livraisonDeC()))).statut;
    expect(statut).toBe(429);
  });
});

// ── Ce que lit l'utilisateur quand un serveur ne répond pas ─────────────────
// Autrefois la raison était le message système brut (« connect ECONNREFUSED 127.0.0.1:… »),
// affiché tel quel par le web et par Android, et recopié dans le courrier « non remis ».
describe('fédération — raisons lisibles', () => {
  it('serveur éteint, adresse jamais vue : raison lisible, sans détail technique', async () => {
    const r = await api(S.b, 'GET', `/users/recipients?emails=${encodeURIComponent('personne@eteint.test')}`, dominique.jeton);
    expect(r.statut, r.texte).toBe(200);
    expect(r.json.recipients).toEqual([]);
    expect(r.json.unknown).toEqual([]);   // injoignable ≠ absent : jamais de repli en clair
    const [e] = r.json.federationErrors;
    expect(e.adresse).toBe('personne@eteint.test');
    expect(e.raison).toMatch(/^Le serveur eteint\.test ne répond pas pour l’instant/);
    expect(e.raison).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|connect/);
  });

  it('chaque cas rend une phrase adressée à l’utilisateur', () => {
    const panne = new ErreurReseau('connect ECONNREFUSED 127.0.0.1:9', 'reseau');
    expect(raisonLisible(panne, 'loin.fr', { essaisEpuises: true })).toBe('Le serveur loin.fr n’a pas répondu pendant 48 h.');
    expect(raisonLisible(new ErreurReseau('délai dépassé', 'delai'), 'loin.fr')).toMatch(/^Le serveur loin\.fr ne répond pas/);
    // Les refus de la fédération sont déjà rédigés pour être lus : gardés tels quels.
    const bloque = new ErreurFederation('Le serveur loin.fr est bloqué sur ce serveur.', 'bloque', 403);
    expect(raisonLisible(bloque, 'loin.fr')).toBe(bloque.message);
    expect(raisonLisible(new ErreurReseau('redirection refusée', 'redirection'), 'loin.fr')).toBe('Échange impossible avec le serveur loin.fr (redirection refusée).');
    expect(raisonLisible(new Error('réponse 418'), 'loin.fr')).toBe('Échange impossible avec le serveur loin.fr.');
  });
});

describe('fédération — garde-fous réseau', () => {
  it('reconnaît les adresses privées et locales', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(estAdressePrivee(ip), ip).toBe(true);
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700::1111']) expect(estAdressePrivee(ip), ip).toBe(false);
  });

  it('http refusé hors réseau local', async () => {
    await expect(appeler('http://93.184.216.34/.well-known/comet', { autoriserPrive: true })).rejects.toThrow(/http refusé/);
  });

  it('adresse privée refusée par découverte (anti-SSRF), sauf hôte déclaré', async () => {
    await expect(appeler('https://127.0.0.1/.well-known/comet')).rejects.toThrow(/privée ou locale/);
    await expect(appeler('http://10.0.0.1/.well-known/comet')).rejects.toThrow(/privée ou locale/);
  });

  it('une redirection n\'est jamais suivie', async () => {
    const srv = http.createServer((req, res) => { res.statusCode = 302; res.setHeader('location', 'http://169.254.169.254/'); res.end(); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await expect(appeler(`http://127.0.0.1:${srv.address().port}/.well-known/comet`, { autoriserPrive: true })).rejects.toThrow(/redirection/);
    } finally { await new Promise((r) => srv.close(r)); }
  });
});

// ── C-17 : la chaîne de rotations va jusqu'à l'appareil ─────────────────────
// Autrefois, un serveur qui acceptait la rotation d'un pair en jetait la preuve : l'appareil
// qui avait retenu l'ancienne clé recevait ensuite des clés signées par une clé inconnue,
// sans rien pour relier les deux, et l'envoi était bloqué. Et deux rotations entre deux
// contacts gelaient le pair (seule la dernière étape était publiée).
describe('fédération — chaîne de rotations (C-17)', () => {
  const etape = (domaine, de, vers, date = new Date().toISOString()) => ({ ancienne: de.pub, nouvelle: vers.pub, date, signature: signer(de.priv, texteRotation({ domaine, nouvelle: vers.pub, date })) });

  it('même règle côté serveur et côté appareil : chemin vérifié, branche, boucle, maillon faux', async () => {
    const d = 'serveur-x.test'; const [k0, k1, k2, k3, intrus] = [paireEd(), paireEd(), paireEd(), paireEd(), paireEd()];
    const cas = [
      { etapes: [etape(d, k1, k2), etape(d, k0, k1)], de: k0, vers: k2, attendu: 2 },                       // ordre quelconque
      { etapes: [etape(d, k0, k3), etape(d, k0, k1), etape(d, k1, k2)], de: k0, vers: k2, attendu: 2 },     // branche morte ignorée
      { etapes: [etape(d, k0, k1), etape(d, k1, k0)], de: k0, vers: k2, attendu: -1 },                      // boucle, pas d'issue
      { etapes: [etape(d, k0, k1), etape(d, intrus, k2)], de: k0, vers: k2, attendu: -1 },                  // maillon signé par un tiers
      { etapes: [etape('autre.test', k0, k1), etape(d, k1, k2)], de: k0, vers: k2, attendu: -1 },           // preuve d'un autre domaine
      { etapes: [{ ...etape(d, k0, k1), nouvelle: k2.pub }], de: k0, vers: k2, attendu: -1 },               // nouvelle clé substituée
      { etapes: [], de: k0, vers: k0, attendu: 0 },
    ];
    for (const c of cas) {
      const serveur = suivreRotations({ domaine: d, depuis: c.de.pub, jusqua: c.vers.pub, etapes: c.etapes });
      expect(serveur === null ? -1 : serveur.length).toBe(c.attendu);
      expect(await cc.suivreRotationsServeur(d, c.de.pub, c.vers.pub, c.etapes)).toBe(c.attendu);
    }
  });

  it('B change deux fois de clé : A suit la chaîne, et l’appareil qui a retenu la première clé aussi', async () => {
    const adresse = 'dominique@serveur-b.test';
    const resoudre = async () => {
      const r = await api(S.a, 'GET', `/users/recipients?emails=${encodeURIComponent(adresse)}`, camille.jeton);
      expect(r.statut, r.texte).toBe(200);
      return r.json;
    };
    const avant = (await fetch(`${S.b.url}/.well-known/comet`).then((x) => x.json())).cle;
    expect((await resoudre()).recipients.find((x) => x.email === adresse).federe.serveur.cle).toBe(avant);

    for (let i = 0; i < 2; i++) expect((await api(S.b, 'POST', '/federation/identite/rotation', dominique.jeton)).statut).toBe(200);
    const doc = await fetch(`${S.b.url}/.well-known/comet`).then((x) => x.json());
    expect(doc.cle).not.toBe(avant);
    expect(doc.chaine.length).toBeGreaterThanOrEqual(2);

    const apres = await resoudre();
    expect(apres.federationErrors, JSON.stringify(apres)).toEqual([]);   // A n'a pas gelé B
    const dest = apres.recipients.find((x) => x.email === adresse);
    expect(dest.federe.serveur.cle).toBe(doc.cle);
    expect(dest.federe.serveur.rotations.length).toBeGreaterThanOrEqual(2);

    // L'appareil de Camille, qui avait retenu la clé d'avant les deux rotations.
    const stockage = new Map();
    globalThis.localStorage = { getItem: (k) => stockage.get(k) ?? null, setItem: (k, v) => stockage.set(k, v), removeItem: (k) => stockage.delete(k) };
    const { verifierDestinatairesFederes } = await import('../../client/src/federation.js');
    const retenir = (cle) => stockage.set('comet.fed.serveurs', JSON.stringify({ [S.b.domaine]: cle }));
    retenir(avant);
    const v = await verifierDestinatairesFederes([dest]);
    expect(v.erreurs).toEqual([]);
    expect(v.avertissements.join(' ')).toMatch(/2 fois/);
    expect(JSON.parse(stockage.get('comet.fed.serveurs'))[S.b.domaine]).toBe(doc.cle);  // l'appareil retient la nouvelle

    // Un appareil qui a retenu une autre clé : aucun chemin, envoi bloqué.
    retenir(paireEd().pub);
    expect((await verifierDestinatairesFederes([dest])).erreurs).toHaveLength(1);
    // Une chaîne trafiquée par le serveur relais (une signature abîmée) : bloqué aussi.
    retenir(avant);
    const trafique = structuredClone(dest);
    const s = trafique.federe.serveur.rotations[0].signature;
    trafique.federe.serveur.rotations[0].signature = (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    trafique.federe.serveur.rotation = null;
    expect((await verifierDestinatairesFederes([trafique])).erreurs).toHaveLength(1);
  });
});
