// BANC « CENTRAL COUPÉ » — docs/plan-decentralisation.md, chantier A.
//
// La boussole du projet : dépendre le moins possible du serveur central. Ce banc MESURE
// cette dépendance au lieu de la supposer : deux vrais serveurs jetables fédérés (« central »,
// celui de Camille, et « voisin », celui de Dominique et Élise), des comptes créés et des
// messages chiffrés exactement comme dans l'app (client/src/crypto.js), l'app de bureau qui
// garde le courrier (le vrai client/src/courrier-local.js sur le vrai module disque), puis on
// COUPE le central et on essaie chaque fonction pour de bon.
//
// Chaque fonction finit dans l'un de trois états :
//   marche      — l'utilisateur ne voit pas la panne ;
//   retarde     — ça ne marche pas pendant la panne, mais rien n'est perdu : ça part au retour ;
//   impossible  — la fonction dépend du central.
//
// Le tableau ATTENDU est l'état mesuré au 26/11/2026. Le test échoue si un état CHANGE, dans
// un sens comme dans l'autre : une régression (une fonction recommence à dépendre du central)
// doit se voir, et une amélioration doit être consignée — mettre à jour ATTENDU ET le tableau
// du plan dans la même PR.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as cc from '../../client/src/crypto.js';
import { api as apiClient, setToken } from '../../client/src/api.js';
import { relever, lireCourrierLocal, viderCache } from '../../client/src/courrier-local.js';
import { sendMail, flushOutbox, outboxSize } from '../../client/src/outbox.js';

const require = createRequire(import.meta.url);
const disque = require('../../desktop/courrier-local.cjs');

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Banc-central-coupé-2026!';

export const ATTENDU = {
  'lire-garde-bureau': 'marche',
  'lire-sans-copie': 'impossible',
  'ecrire-pendant-panne': 'impossible',
  'envoi-deja-chiffre': 'retarde',
  'recevoir-correspondant-connu': 'retarde',
  'recevoir-nouveau-correspondant': 'retarde',
  'recevoir-adresse-jamais-vue': 'impossible',
  'voisins-entre-eux': 'marche',
  'connexion-nouvel-appareil': 'impossible',
  'temps-reel': 'impossible',
};

const LIBELLES = {
  'lire-garde-bureau': 'Lire le courrier gardé par l\'app de bureau',
  'lire-sans-copie': 'Lire le courrier sans copie locale (web, Android)',
  'ecrire-pendant-panne': 'Écrire un nouveau message',
  'envoi-deja-chiffre': 'Un envoi chiffré juste avant la coupure (file d\'envoi)',
  'recevoir-correspondant-connu': 'Recevoir d\'un autre serveur, correspondant déjà connu',
  'recevoir-nouveau-correspondant': 'Recevoir d\'un autre serveur, premier message (son serveur connaît déjà l\'adresse)',
  'recevoir-adresse-jamais-vue': 'Recevoir d\'un autre serveur qui n\'a jamais vu l\'adresse',
  'voisins-entre-eux': 'Les comptes d\'un autre serveur s\'écrivent entre eux',
  'connexion-nouvel-appareil': 'Se connecter sur un nouvel appareil',
  'temps-reel': 'Être prévenu en direct (WebSocket)',
};

// ── Outillage ─────────────────────────────────────────────────────────────────
const portLibre = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, { delai = 10_000, pas = 200 } = {}) {
  const fin = Date.now() + delai;
  let derniere = null;
  for (;;) {
    const v = await fn().catch((e) => { derniere = e; return null; });
    if (v) return v;
    if (Date.now() > fin) throw new Error(`délai dépassé${derniere ? ` (dernière erreur : ${derniere.message})` : ''}`);
    await attendre(pas);
  }
}

const S = {
  central: { domaine: 'central.test', secret: 'secret-central-pour-le-banc-0123456789' },
  voisin: { domaine: 'voisin.test', secret: 'secret-voisin-pour-le-banc-9876543210' },
};
const dossier = mkdtempSync(join(tmpdir(), 'crymios-banc-coupe-'));
const racineBureau = join(dossier, 'app-de-bureau');

function lancer(s) {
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
    COMET_FEDERATION_HOTES: s.hotes,
    COMET_FEDERATION_DEBIT: '60',
  });
  s.proc = spawn(process.execPath, [SERVEUR], { cwd: join(ICI, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  s.journal = '';
  s.proc.stdout.on('data', (d) => { s.journal += d; });
  s.proc.stderr.on('data', (d) => { s.journal += d; });
  s.url = `http://127.0.0.1:${s.port}`;
  return jusqua(async () => (await fetch(`${s.url}/api/health`)).ok, { delai: 30_000 });
}

async function couper(s) {
  if (!s.proc || s.proc.exitCode !== null) return;
  const fini = new Promise((r) => s.proc.once('exit', r));
  s.proc.kill();
  await Promise.race([fini, attendre(8000)]);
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

async function inscrire(s, local, nom) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const encPrivateKey = await cc.wrapPrivateKey(kp, MDP);
  const r = await api(s, 'POST', '/auth/register', null, { email: `${local}@comet.mail`, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey });
  if (r.statut !== 201) throw new Error(`inscription de ${local} : ${r.statut} ${r.texte}`);
  return { jeton: r.json.token, email: `${local}@comet.mail`, adresse: `${local}@${s.domaine}`, publicKey, privee: kp.privateKey };
}

// Comme Compose : résoudre (clé du destinataire, attestée par son serveur), chiffrer.
// Lève si la résolution échoue : sans la clé, on ne peut pas chiffrer, donc pas écrire.
async function chiffrerPour(s, moi, a, sujet, corps) {
  const res = await api(s, 'GET', `/users/recipients?emails=${encodeURIComponent(a)}`, moi.jeton);
  if (res.statut !== 200) throw new Error(`résolution : ${res.statut}`);
  if ((res.json.federationErrors || []).length) throw new Error(`résolution : ${JSON.stringify(res.json.federationErrors)}`);
  // Un compte du même serveur revient sous son adresse interne (…@comet.mail) : un seul
  // destinataire est demandé, c'est donc l'unique réponse.
  const dest = res.json.recipients.length === 1 ? res.json.recipients[0] : null;
  if (!dest?.publicKey) throw new Error(`résolution : destinataire sans clé (${JSON.stringify(res.json).slice(0, 200)})`);
  const enc = await cc.encryptMessage({ subject: sujet, body: corps, attachments: [] }, { [moi.email]: moi.publicKey, [dest.email]: dest.publicKey });
  return { encrypted: true, to: [dest.email], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys, inReplyTo: null };
}
async function envoyer(s, moi, a, sujet, corps) {
  const charge = await chiffrerPour(s, moi, a, sujet, corps);
  const r = await api(s, 'POST', '/mail', moi.jeton, charge);
  if (r.statut !== 201) throw new Error(`envoi : ${r.statut} ${r.texte}`);
  return r.json;
}

async function sujetsRecus(s, moi) {
  const r = await api(s, 'GET', '/mail?folder=inbox', moi.jeton);
  const sujets = [];
  for (const it of r.json?.items || []) {
    if (!it.isEncrypted) continue;
    try { sujets.push((await cc.decryptMessage(it.ciphertext, it.iv, it.encKey, moi.privee)).subject); } catch { /* */ }
  }
  return sujets;
}

// ── « L'app » : le vrai client, branché sur le central par un fetch qui résout /api ──
// Le client appelle fetch('/api/…') (même origine que la page). On ne change RIEN à sa
// logique : on dit seulement à quelle adresse se trouve « la page ».
const fetchReel = globalThis.fetch;
const memoire = new Map();
let localStorageAjoute = false;

const pontBureau = (cle) => ({
  identite: async () => ({ cle, nom: 'App de bureau (Windows)' }),
  ecrire: async (c, n, o) => disque.ecrire(racineBureau, c, n, o),
  lister: async (c) => disque.lister(racineBureau, c),
  lire: async (c, n) => disque.lire(racineBureau, c, n),
  supprimer: async (c, n) => disque.supprimer(racineBureau, c, n),
});

// ── Le scénario ────────────────────────────────────────────────────────────────
let camille, bertrand, dominique, elise;
const mesures = {};
const preuves = {};
const indicateurs = {};

beforeAll(async () => {
  [S.central.port, S.voisin.port] = await Promise.all([portLibre(), portLibre()]);
  S.central.db = join(dossier, 'central.db');
  S.voisin.db = join(dossier, 'voisin.db');
  S.central.hotes = `${S.voisin.domaine}=http://127.0.0.1:${S.voisin.port}`;
  S.voisin.hotes = `${S.central.domaine}=http://127.0.0.1:${S.central.port}`;
  await Promise.all([lancer(S.central), lancer(S.voisin)]);

  globalThis.fetch = (url, opts) => (typeof url === 'string' && url.startsWith('/api')
    ? fetchReel(`${S.central.url}${url}`, opts) : fetchReel(url, opts));
  if (!globalThis.localStorage) {
    localStorageAjoute = true;
    globalThis.localStorage = {
      getItem: (k) => (memoire.has(k) ? memoire.get(k) : null),
      setItem: (k, v) => { memoire.set(k, String(v)); },
      removeItem: (k) => { memoire.delete(k); },
    };
  }
  viderCache();

  camille = await inscrire(S.central, 'camille', 'Camille');
  dominique = await inscrire(S.voisin, 'dominique', 'Dominique');
  elise = await inscrire(S.voisin, 'elise', 'Élise');
  // Bertrand est sur le central, mais personne sur le voisin ne lui a jamais écrit.
  bertrand = await inscrire(S.central, 'bertrand', 'Bertrand');
  setToken(camille.jeton);
}, 90_000);

afterAll(async () => {
  globalThis.fetch = fetchReel;
  if (localStorageAjoute) delete globalThis.localStorage;
  setToken(null);
  await Promise.all([couper(S.central), couper(S.voisin)]);
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* fichiers encore ouverts : le système nettoiera */ }
});

// Essaie une action pendant la coupure : « marche » si elle aboutit, « impossible » sinon.
async function essayer(id, action) {
  try { preuves[id] = await action(); mesures[id] = 'marche'; } catch (e) { preuves[id] = String(e.message || e); mesures[id] = 'impossible'; }
}

describe('banc « central coupé »', () => {
  it('avant la coupure : le courrier circule et l\'app de bureau le garde', async () => {
    // Camille garde son courrier sur son PC (remise directe).
    expect((await api(S.central, 'POST', '/appareils/remise-directe', camille.jeton, { actif: true })).statut).toBe(200);
    // L'app de bureau se présente (premier lancement) : seul le courrier arrivé ENSUITE lui
    // est confié — l'activation n'efface jamais rétroactivement.
    const cle = 'c'.repeat(32);
    expect((await relever({ email: camille.email, publicKey: camille.publicKey, privateKey: camille.privee, pont: pontBureau(cle) })).erreur).toBeNull();

    // Dominique lui écrit deux fois ; elle lui répond une fois (il devient un correspondant connu).
    await envoyer(S.voisin, dominique, camille.adresse, 'Avant la coupure 1', 'corps 1');
    await envoyer(S.voisin, dominique, camille.adresse, 'Avant la coupure 2', 'corps 2');
    await envoyer(S.central, camille, dominique.adresse, 'Réponse de Camille', 'bien reçu');
    await jusqua(async () => (await sujetsRecus(S.voisin, dominique)).includes('Réponse de Camille'), { delai: 20_000 });

    // L'app de bureau relève : elle écrit, relit, rouvre, puis accuse ; le central oublie.
    await jusqua(async () => {
      await relever({ email: camille.email, publicKey: camille.publicKey, privateKey: camille.privee, pont: pontBureau(cle) });
      return (await lireCourrierLocal({ email: camille.email, privateKey: camille.privee, pont: pontBureau(cle) })).length >= 2;
    }, { delai: 20_000, pas: 500 });
    const bilan = await relever({ email: camille.email, publicKey: camille.publicKey, privateKey: camille.privee, pont: pontBureau(cle) });
    expect(bilan.erreur).toBeNull();
    await api(S.central, 'POST', '/appareils/purger', camille.jeton);

    indicateurs.gardesParLeCentral = (await api(S.central, 'GET', '/mail?folder=inbox', camille.jeton)).json.items.filter((i) => i.isEncrypted).length;
    indicateurs.gardesSurLePC = (await lireCourrierLocal({ email: camille.email, privateKey: camille.privee, pont: pontBureau(cle) })).length;
    expect(indicateurs.gardesSurLePC).toBeGreaterThanOrEqual(2);
  }, 90_000);

  it('pendant la coupure : chaque fonction essayée pour de bon', async () => {
    // Un message chiffré par l'app à l'instant où la connexion tombe : il est déjà prêt.
    const enVol = await chiffrerPour(S.central, camille, dominique.adresse, 'Écrit juste avant la coupure', 'parti au retour');

    await couper(S.central);
    expect(S.central.proc.exitCode !== null || S.central.proc.signalCode !== null).toBe(true);

    await essayer('lire-garde-bureau', async () => {
      viderCache(); // relire le DISQUE, pas un cache en mémoire
      const copies = await lireCourrierLocal({ email: camille.email, privateKey: camille.privee, pont: pontBureau('c'.repeat(32)) });
      const sujets = [];
      for (const el of copies) sujets.push((await cc.decryptMessage(el.ciphertext, el.iv, el.encKey, camille.privee)).subject);
      if (!sujets.includes('Avant la coupure 1')) throw new Error(`copies illisibles : ${JSON.stringify(sujets)}`);
      return sujets;
    });

    await essayer('lire-sans-copie', () => apiClient.get('/mail?folder=inbox'));

    await essayer('ecrire-pendant-panne', () => apiClient.get(`/users/recipients?emails=${encodeURIComponent(dominique.adresse)}`));

    // La file d'envoi du client : rien de perdu si le message part au retour (vérifié plus bas).
    const r = await sendMail(enVol);
    mesures['envoi-deja-chiffre'] = r.queued && outboxSize() === 1 ? 'retarde' : (r.ok ? 'marche' : 'impossible');
    preuves['envoi-deja-chiffre'] = r;

    // Recevoir : Dominique (connu) puis Élise (premier message) écrivent à Camille ; Élise
    // écrit aussi à Bertrand, que son serveur n'a jamais vu (aucune clé attestée en main).
    for (const [id, qui, sujet, pour] of [
      ['recevoir-correspondant-connu', dominique, 'Pendant la coupure (Dominique)'],
      ['recevoir-nouveau-correspondant', elise, 'Pendant la coupure (Élise)'],
      ['recevoir-adresse-jamais-vue', elise, 'Pendant la coupure (pour Bertrand)', bertrand],
    ]) {
      try {
        preuves[id] = await envoyer(S.voisin, qui, (pour || camille).adresse, sujet, 'arrivera-t-il ?');
        mesures[id] = 'retarde'; // accepté par le voisin, en file : confirmé ou démenti au retour
      } catch (e) { preuves[id] = String(e.message || e); mesures[id] = 'impossible'; }
    }

    await essayer('voisins-entre-eux', async () => {
      await envoyer(S.voisin, dominique, elise.adresse, 'Entre voisins', 'le central est coupé');
      if (!(await sujetsRecus(S.voisin, elise)).includes('Entre voisins')) throw new Error('non reçu');
      return 'reçu';
    });

    await essayer('connexion-nouvel-appareil', () => apiClient.post('/auth/login', { email: camille.email, password: MDP }));

    await essayer('temps-reel', () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${S.central.port}/ws?token=${encodeURIComponent(camille.jeton)}`);
      const t = setTimeout(() => { ws.close(); reject(new Error('délai')); }, 3000);
      ws.onopen = () => { clearTimeout(t); ws.close(); resolve('ouvert'); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('connexion refusée')); };
    }));
  }, 60_000);

  it('au retour du central : ce qui était « retardé » arrive, rien n\'est perdu', async () => {
    await lancer(S.central);

    // La file d'envoi du client se vide, et Dominique reçoit.
    if (mesures['envoi-deja-chiffre'] === 'retarde') {
      expect(await flushOutbox()).toBe(0);
      const ok = await jusqua(async () => (await sujetsRecus(S.voisin, dominique)).includes('Écrit juste avant la coupure'), { delai: 25_000 })
        .then(() => true, () => false);
      if (!ok) mesures['envoi-deja-chiffre'] = 'perdu';
    }

    // Le voisin réessaie (on avance son horloge d'essai au lieu d'attendre une minute).
    const base = new DatabaseSync(S.voisin.db);
    try { base.prepare("UPDATE federation_envois SET prochain_essai = 0 WHERE etat = 'attente'").run(); } finally { base.close(); }
    const cle = 'c'.repeat(32);
    for (const [id, sujet] of [
      ['recevoir-correspondant-connu', 'Pendant la coupure (Dominique)'],
      ['recevoir-nouveau-correspondant', 'Pendant la coupure (Élise)'],
    ]) {
      if (mesures[id] !== 'retarde') continue;
      const arrive = await jusqua(async () => {
        await relever({ email: camille.email, publicKey: camille.publicKey, privateKey: camille.privee, pont: pontBureau(cle) });
        viderCache();
        const copies = await lireCourrierLocal({ email: camille.email, privateKey: camille.privee, pont: pontBureau(cle) });
        for (const el of copies) {
          if ((await cc.decryptMessage(el.ciphertext, el.iv, el.encKey, camille.privee)).subject === sujet) return true;
        }
        return false;
      }, { delai: 40_000, pas: 1000 }).then(() => true, () => false);
      if (!arrive) mesures[id] = 'perdu';
    }
  }, 120_000);

  it('le tableau mesuré est celui attendu', () => {
    const lignes = Object.keys(ATTENDU).map((id) => `| ${LIBELLES[id]} | ${mesures[id] ?? 'non mesuré'} |`);
    console.log([
      '\nBanc « central coupé » — état mesuré',
      '| Fonction | État |', '|---|---|', ...lignes,
      `Courrier encore gardé par le central pour Camille : ${indicateurs.gardesParLeCentral} ; sur son PC : ${indicateurs.gardesSurLePC}`,
    ].join('\n'));
    for (const id of Object.keys(ATTENDU)) {
      expect(mesures[id], `${LIBELLES[id]} : ${JSON.stringify(preuves[id])?.slice(0, 300)}`).toBe(ATTENDU[id]);
    }
    expect(Object.values(mesures)).not.toContain('perdu');
    expect(indicateurs.gardesParLeCentral).toBe(0);
  });
});
