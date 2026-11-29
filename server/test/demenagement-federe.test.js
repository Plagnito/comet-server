// Déménagement d'un compte entre deux VRAIS serveurs Crymios (docs/demenagement.md, étape 2),
// plus un troisième serveur, D, où vit un correspondant.
//
//   A : le serveur que Camille quitte ; Lou y reste.
//   B : le serveur où Camille arrive (celui de son entreprise).
//   D : Dominique, qui écrivait à Camille avant le départ et continue après.
//
// Le chiffrement et la signature sont ceux du CLIENT (client/src/crypto.js), exécutés ici en
// Node : le test prouve que le courrier reçu AVANT le départ se lit encore sur B avec la même
// clé, et que ni A ni B n'ont eu besoin du mot de passe ou du texte des messages.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { rmSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as cc from '../../client/src/crypto.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const SERVEUR = join(ICI, '..', 'src', 'server.js');
const MDP = 'Déménagement-très-solide-2026!';

const portLibre = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));
async function jusqua(fn, { delai = 20_000, pas = 150 } = {}) {
  const fin = Date.now() + delai;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fin) throw new Error('délai dépassé');
    await attendre(pas);
  }
}

const S = {
  a: { domaine: 'serveur-a.test', secret: 'secret-serveur-A-demenagement-0123456789' },
  b: { domaine: 'serveur-b.test', secret: 'secret-serveur-B-demenagement-9876543210' },
  d: { domaine: 'serveur-d.test', secret: 'secret-serveur-D-demenagement-5555555555' },
};
const dossier = mkdtempSync(join(tmpdir(), 'comet-demenagement-'));

function lancer(s, hotes, env2 = {}) {
  const env = { ...process.env };
  delete env.COMET_SEED_DEMO;
  Object.assign(env, {
    NODE_ENV: 'test', PORT: String(s.port), HOST: '127.0.0.1', JWT_SECRET: s.secret, COMET_DB_PATH: s.db,
    COMET_INSCRIPTION: 'ouverte', COMET_DOMAINE: s.domaine, COMET_FEDERATION: 'ouverte',
    COMET_FEDERATION_HOTES: hotes, COMET_FEDERATION_DEBIT: '200', ...env2,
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

// Un compte créé comme le fait l'interface, avec son identité de signature publiée.
async function inscrire(s, local, nom) {
  const kp = await cc.generateKeyPair();
  const publicKey = await cc.exportPublicKey(kp);
  const encPrivateKey = await cc.wrapPrivateKey(kp, MDP);
  const r = await api(s, 'POST', '/auth/register', null, { email: `${local}@comet.mail`, displayName: nom, password: MDP, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN, publicKey, encPrivateKey });
  expect(r.statut, r.texte).toBe(201);
  const identite = await cc.creerIdentiteSignature(kp.privateKey);
  const p = await api(s, 'POST', '/users/cle-signature', r.json.token, { publicKey: identite.publicKey, enveloppe: identite.enveloppe, certificat: await cc.certifierCle(identite, publicKey) });
  expect(p.statut, p.texte).toBeLessThan(300);
  return { jeton: r.json.token, email: `${local}@comet.mail`, publicKey, privee: kp.privateKey, identite };
}

// Envoi chiffré comme Compose : résolution des clés, chiffrement pour chaque lecteur.
async function envoyer(s, moi, a, sujet, corps) {
  const res = await api(s, 'GET', `/users/recipients?emails=${encodeURIComponent(a)}`, moi.jeton);
  expect(res.statut, res.texte).toBe(200);
  expect(res.json.federationErrors, JSON.stringify(res.json)).toEqual([]);
  // Une adresse maison peut revenir sous sa variante (@comet.mail → @crymios.mail).
  const dest = res.json.recipients.find((r) => r.email === a) || (res.json.recipients.length === 1 && res.json.recipients[0]);
  expect(dest, JSON.stringify(res.json)).toBeTruthy();
  const enc = await cc.encryptMessage({ subject: sujet, body: corps, attachments: [] }, { [moi.email]: moi.publicKey, [dest.email]: dest.publicKey });
  const r = await api(s, 'POST', '/mail', moi.jeton, { encrypted: true, to: [a], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys });
  expect(r.statut, r.texte).toBe(201);
  return r.json;
}

// Les messages chiffrés seulement (le mot de bienvenue du serveur ne l'est pas).
const boite = async (s, moi) => ((await api(s, 'GET', '/mail?folder=inbox', moi.jeton)).json?.items || []).filter((m) => m.isEncrypted);
const lire = (m, privee) => cc.decryptMessage(m.ciphertext, m.iv, m.encKey, privee);

let camille, lou, dominique, depart;

beforeAll(async () => {
  [S.a.port, S.b.port, S.d.port] = await Promise.all([portLibre(), portLibre(), portLibre()]);
  for (const k of ['a', 'b', 'd']) S[k].db = join(dossier, `${k}.db`);
  const hote = (k) => `${S[k].domaine}=http://127.0.0.1:${S[k].port}`;
  await Promise.all([
    lancer(S.a, [hote('b'), hote('d')].join(',')),
    lancer(S.b, [hote('a'), hote('d')].join(','), { COMET_ARRIVEES: 'ouvertes' }),
    lancer(S.d, [hote('a'), hote('b')].join(',')),
  ]);
  camille = await inscrire(S.a, 'camille', 'Camille');
  lou = await inscrire(S.a, 'lou', 'Lou');
  dominique = await inscrire(S.d, 'dominique', 'Dominique');
}, 90_000);

afterAll(async () => {
  for (const s of Object.values(S)) {
    if (s.proc && s.proc.exitCode === null) {
      const fini = new Promise((r) => s.proc.once('exit', r));
      s.proc.kill();
      await Promise.race([fini, attendre(5000)]);
    }
  }
  try { rmSync(dossier, { recursive: true, force: true }); } catch { /* fichiers encore ouverts */ }
});

describe('déménagement entre deux serveurs', () => {
  it('avant le départ : du courrier de D et de A arrive chez Camille', async () => {
    await envoyer(S.d, dominique, 'camille@serveur-a.test', 'Avant', 'Écrit avant le déménagement');
    await envoyer(S.a, lou, 'camille@comet.mail', 'Interne', 'Lou, depuis A');
    const l = await jusqua(async () => { const x = await boite(S.a, camille); return x.length >= 2 && x; });
    expect(l.map((m) => m.from.email).sort()).toEqual(['dominique@serveur-d.test', 'lou@crymios.mail']);
  });

  it('un serveur qui n’accueille personne refuse l’annonce, et rien n’est gardé', async () => {
    // D n'a pas COMET_ARRIVEES : il suit ses inscriptions (ouvertes ici). On ferme donc
    // l'arrivée en visant une adresse qui n'est pas de D… depuis un domaine inconnu.
    const r = await api(S.a, 'POST', '/demenagement/depart', camille.jeton, { vers: 'camille@inconnu.test' });
    expect(r.statut).toBeGreaterThanOrEqual(400);
    expect((await api(S.a, 'GET', '/demenagement', camille.jeton)).json.depart).toBeNull();
  });

  it('annonce : B accepte, et l’empreinte rendue est celle de B', async () => {
    const etat = await api(S.a, 'GET', '/demenagement', camille.jeton);
    expect(etat.json).toMatchObject({ possible: true, depart: null });
    const r = await api(S.a, 'POST', '/demenagement/depart', camille.jeton, { vers: 'Camille@Serveur-B.test' });
    expect(r.statut, r.texte).toBe(200);
    expect(r.json).toMatchObject({ de: 'camille@serveur-a.test', vers: 'camille@serveur-b.test', domaine: S.b.domaine, site: S.b.url });
    const wk = await fetch(`${S.b.url}/.well-known/comet`).then((x) => x.json());
    expect(r.json.empreinte).toBe(wk.empreinte);
    depart = r.json;
  });

  it('la confirmation exige la signature de l’appareil ET le mot de passe', async () => {
    const bonne = await cc.signerRedirection(camille.identite, depart);
    // Signée pour une autre destination : refusée.
    const autre = await cc.signerRedirection(camille.identite, { ...depart, vers: 'pirate@serveur-d.test' });
    let r = await api(S.a, 'POST', '/demenagement/depart/confirmer', camille.jeton, { id: depart.id, signature: autre, currentPassword: MDP });
    expect(r.statut, r.texte).toBe(400);
    expect(r.json.code).toBe('signature_invalide');
    // Mauvais mot de passe : refusé.
    r = await api(S.a, 'POST', '/demenagement/depart/confirmer', camille.jeton, { id: depart.id, signature: bonne, currentPassword: 'faux' });
    expect(r.statut).toBe(403);
    // Rien n'est parti.
    const base = new DatabaseSync(S.a.db, { readOnly: true });
    expect(base.prepare("SELECT etat FROM demenagement_departs WHERE id = ?").get(depart.id).etat).toBe('annonce');
    base.close();
  });

  it('confirmé : B tire le compte, A le rend, Camille se reconnecte sur B', async () => {
    const signature = await cc.signerRedirection(camille.identite, depart);
    const r = await api(S.a, 'POST', '/demenagement/depart/confirmer', camille.jeton, { id: depart.id, signature, currentPassword: MDP });
    expect(r.statut, r.texte + S.a.journal.slice(-2000)).toBe(200);
    // Toutes les sessions de A sont fermées.
    expect((await api(S.a, 'GET', '/auth/me', camille.jeton)).statut).toBe(401);
    // Le suivi se lit sans session.
    const fin = await jusqua(async () => {
      const e = await api(S.a, 'GET', `/demenagement/depart/${depart.id}/etat`);
      return e.json?.etat === 'termine' && e.json;
    }, { delai: 30_000 }).catch((e) => { throw new Error(`${e.message}\nA:${S.a.journal.slice(-1500)}\nB:${S.b.journal.slice(-1500)}`); });
    expect(fin).toMatchObject({ vers: 'camille@serveur-b.test', site: S.b.url });

    // Sur B : même mot de passe, mêmes clés, le courrier d'avant se lit. On se connecte avec
    // l'adresse NOUVELLE, celle que l'écran de départ donne (l'adresse de B dans la fédération).
    const login = await api(S.b, 'POST', '/auth/login', null, { email: 'camille@serveur-b.test', password: MDP });
    expect(login.statut, login.texte).toBe(200);
    // Le nom nu marche aussi, comme pour tout compte de B.
    expect((await api(S.b, 'POST', '/auth/login', null, { email: 'camille', password: MDP })).statut).toBe(200);
    camille.jetonB = login.json.token;
    const me = await api(S.b, 'GET', '/auth/me', camille.jetonB);
    expect(me.json.user.publicKey).toBe(camille.publicKey);
    expect(me.json.signPublicKey).toBe(camille.identite.publicKey);
    expect(me.json.encSignKey).toBeTruthy();
    const l = await boite(S.b, { jeton: camille.jetonB });
    const corps = await Promise.all(l.map(async (m) => (await lire(m, camille.privee)).body));
    expect(corps.sort()).toEqual(['Lou, depuis A', 'Écrit avant le déménagement']);

    // Sur A : plus de connexion, plus de données personnelles, l'adresse est gardée.
    expect((await api(S.a, 'POST', '/auth/login', null, { email: 'camille@comet.mail', password: MDP })).statut).toBe(401);
    const base = new DatabaseSync(S.a.db, { readOnly: true });
    const u = base.prepare("SELECT * FROM users WHERE email = 'camille@serveur-b.test'").get();
    expect(u).toMatchObject({ distant_domaine: S.b.domaine, enc_private_key: null });
    expect(base.prepare('SELECT COUNT(*) AS n FROM mail_items WHERE user_id = ?').get(u.id).n).toBe(0);
    expect(base.prepare("SELECT owner_id FROM aliases WHERE alias_email = 'camille@crymios.mail' AND label = 'Déménagé'").get().owner_id).toBe(u.id);
    base.close();
    // Et l'ancienne adresse ne peut pas être reprise par une inscription.
    const vol = await api(S.a, 'POST', '/auth/register', null, { email: 'camille@comet.mail', displayName: 'X', password: MDP, publicKey: camille.publicKey, encPrivateKey: 'x' });
    expect(vol.statut).toBeGreaterThanOrEqual(400);
  }, 60_000);

  it('Lou (resté sur A) écrit à l’ancienne adresse : le message arrive sur B', async () => {
    await envoyer(S.a, lou, 'camille@comet.mail', 'Après', 'Lou, après le départ');
    const m = await jusqua(async () => {
      for (const x of await boite(S.b, { jeton: camille.jetonB })) {
        if ((await lire(x, camille.privee)).body === 'Lou, après le départ') return x;
      }
      return null;
    }).catch((e) => { throw new Error(`${e.message}\nA:${S.a.journal.slice(-1500)}`); });
    expect(m.from.email).toBe('lou@serveur-a.test');
    expect((await lire(m, camille.privee)).body).toBe('Lou, après le départ');
  }, 40_000);

  it('un message de D déjà en route vers l’ancienne adresse est renvoyé sur B', async () => {
    // Comme si Dominique avait résolu la clé avant le départ : l'envoi garde l'ancienne adresse.
    const res = await api(S.d, 'GET', `/users/recipients?emails=${encodeURIComponent('camille@serveur-a.test')}`, dominique.jeton);
    // Désormais, la résolution dit « a déménagé » au lieu d'un « inconnu » (qui partirait hors Crymios).
    expect(res.json.federationErrors).toEqual([expect.objectContaining({ adresse: 'camille@serveur-a.test', nouvelle: 'camille@serveur-b.test' })]);
    const enc = await cc.encryptMessage({ subject: 'En route', body: 'Parti avant de savoir', attachments: [] }, { [dominique.email]: dominique.publicKey, 'camille@serveur-a.test': camille.publicKey });
    const r = await api(S.d, 'POST', '/mail', dominique.jeton, { encrypted: true, to: ['camille@serveur-a.test'], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys });
    expect(r.statut, r.texte).toBe(201);
    const m = await jusqua(async () => {
      for (const x of await boite(S.b, { jeton: camille.jetonB })) {
        if (x.from.email === 'dominique@serveur-d.test' && (await lire(x, camille.privee)).body === 'Parti avant de savoir') return x;
      }
      return null;
    }, { delai: 40_000 }).catch((e) => {
      const base = new DatabaseSync(S.d.db, { readOnly: true });
      const file = base.prepare('SELECT domaine, etat, tentatives, derniere_erreur FROM federation_envois').all();
      base.close();
      throw new Error(`${e.message}\nfile D:${JSON.stringify(file)}\nD:${S.d.journal.slice(-1500)}`);
    });
    expect(m).toBeTruthy();
  }, 60_000);

  it('Dominique écrit à la nouvelle adresse : livré directement sur B', async () => {
    await envoyer(S.d, dominique, 'camille@serveur-b.test', 'Nouvelle adresse', 'Directement sur B');
    const m = await jusqua(async () => {
      for (const x of await boite(S.b, { jeton: camille.jetonB })) {
        if (x.from.email === 'dominique@serveur-d.test' && (await lire(x, camille.privee)).body === 'Directement sur B') return x;
      }
      return null;
    });
    expect(m).toBeTruthy();
  });
});
