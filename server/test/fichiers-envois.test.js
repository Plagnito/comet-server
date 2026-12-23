// Envois qui se reprennent et lecture en flux (docs/stockage-et-fichiers.md, lot 2) : le module
// de l'appareil (client/src/fichiers-chiffres.js) contre le VRAI serveur, avec un réseau qu'on
// coupe à volonté. Ce qui compte : une coupure ne perd que le paquet en cours, rien ne se publie
// avant le dernier octet, un fichier redéposé reprend son envoi, la place réservée est rendue à
// l'abandon, et une lecture coupée reprend sur la MÊME version.
import { describe, it, expect, beforeAll, afterAll, vi, afterEach } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import { mkdtempSync, mkdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const racine = mkdtempSync(join(tmpdir(), 'comet-envois-'));
const blobs = join(racine, 'attachments');
mkdirSync(blobs);
Object.assign(process.env, {
  COMET_ATTACHMENTS_DIR: blobs, COMET_VOLUMES_FILE: join(racine, 'volumes.json'),
  COMET_UPLOAD_MIN_FREE_BYTES: '0', COMET_FICHIERS_VERSIONS: '3',
});
delete process.env.COMET_VOLUMES;

let app;
let jeton = null;
let retouche = null;            // un test change ce que le serveur répond : (methode, chemin, json)
const appel = (m) => async (chemin, corps) => {
  const r = await request(app)[m](`/api${chemin}`).set('Authorization', `Bearer ${jeton}`).send(corps);
  if (r.status >= 400) throw Object.assign(new Error(r.body?.error || String(r.status)), { status: r.status, code: r.body?.code });
  retouche?.(m, chemin, r.body);
  return r.body;
};
vi.mock('../../client/src/api.js', () => ({
  api: { get: appel('get'), post: appel('post'), patch: appel('patch'), put: appel('put'), del: appel('delete') },
  getToken: () => jeton,
}));

// fetch de l'appareil → le serveur de test. `reseau` laisse un test couper, retarder ou
// altérer une requête : (url, opts, suite) => Response.
const journal = [];
let reseau = null;
async function versServeur(url, opts = {}) {
  const m = (opts.method || 'GET').toLowerCase();
  let req = request(app)[m](url);
  for (const [k, v] of Object.entries(opts.headers || {})) req = req.set(k, v);
  if (opts.body) req = req.send(Buffer.from(await opts.body.arrayBuffer()));
  const r = await req.buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
  return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
}
vi.stubGlobal('fetch', async (url, opts = {}) => {
  journal.push({ url, method: opts.method || 'GET', headers: { ...(opts.headers || {}) } });
  return reseau ? reseau(url, opts, versServeur) : versServeur(url, opts);
});
const coupure = () => Object.assign(new TypeError('Failed to fetch'));
// Une réponse dont le corps s'arrête au milieu (le serveur l'a pourtant envoyée entière).
async function corpsCoupe(r, octets) {
  const tout = new Uint8Array(await r.arrayBuffer());
  // L'erreur vient au tour suivant : lever une erreur vide la file, le début serait perdu.
  let servi = false;
  const corps = new ReadableStream({
    pull(c) { if (servi) c.error(new TypeError('network error')); else { servi = true; c.enqueue(tout.slice(0, octets)); } },
  });
  return new Response(corps, { status: r.status, headers: r.headers });
}

({ app } = await import('../src/server.js'));
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/fichiers-chiffres.js');
const { balayerFichiers } = await import('../src/services/fichiers.js');
const { blobPath } = await import('../src/services/attachment-storage.js');

async function compte(nom) {
  const email = `${nom}-${randomUUID().slice(0, 6)}@comet.mail`;
  const kp = await cc.generateKeyPair();
  const pub = await cc.exportPublicKey(kp);
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, ?, 'x', ?)").run(email, nom, pub).lastInsertRowid);
  return { id, email, publicKey: pub, privee: kp.privateKey, jeton: signToken({ id, email }) };
}
const en = (u) => { jeton = u.jeton; };
const brut = (u, m, chemin) => request(app)[m](`/api/fichiers${chemin}`).set('Authorization', `Bearer ${u.jeton}`);
const octets = (n, graine = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + graine) & 255);
const fichier = (nom, contenu, modifie = 1_700_000_000_000) => new File([contenu], nom, { type: 'application/octet-stream', lastModified: modifie });
const memes = async (blob, attendu) => expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(attendu))).toBe(true);
const utilise = async (u) => (await brut(u, 'get', '/quota').expect(200)).body.utilise;
const envoisDe = (u) => db.prepare('SELECT * FROM fichiers_envois WHERE auteur_id = ?').all(u.id);

const T = 64 * 1024;           // la plus petite tranche admise : plusieurs paquets pour quelques centaines de Ko
const PLEINE = T + 16;
const PAQUET = F.TRANCHES_PAR_PAQUET * PLEINE;
const rapide = { tranche: T, pause: 1 };

let alice; let bob; let moiAlice;
beforeAll(async () => {
  alice = await compte('alice'); bob = await compte('bob');
  moiAlice = { email: alice.email, publicKey: alice.publicKey };
});
afterEach(() => { reseau = null; retouche = null; });
afterAll(() => { jeton = null; reseau = null; rmSync(racine, { recursive: true, force: true }); });

// Un fichier vide (nœud créé, sans contenu) et la session d'envoi qu'on lui ouvre à la main.
async function sessionBrute(u, tailleClaire, { tranche = T } = {}) {
  en(u);
  const { noeud } = await (await import('../../client/src/api.js')).api.post('/fichiers/noeuds',
    { type: 'fichier', parent: null, meta: 'AAAA', metaIv: 'AAAA', cle: 'AAAA' });
  const r = await brut(u, 'post', `/noeuds/${noeud.id}/envois`)
    .send({ taille: F.tailleChiffree(tailleClaire, tranche), chiffrement: { v: 1, sel: 'AAAAAAAAAAAAAAAAAAAAAA==', tranche } }).expect(201);
  return { noeud, envoi: r.body.envoi };
}

describe('envoyer par paquets', () => {
  it('un fichier de plusieurs paquets arrive entier ; rien n’est publié avant le dernier', async () => {
    en(alice);
    const contenu = octets(10 * T + 100);         // 11 tranches → 3 paquets
    const vus = [];
    const surProgres = (fait, total) => vus.push([fait, total]);
    // Entre deux paquets, le fichier n'a pas de version : personne ne lit un contenu à moitié.
    let pendant = null;
    reseau = async (url, opts, suite) => {
      if (opts.method === 'PUT' && Number(opts.headers['X-Debut']) === PAQUET) {
        const id = db.prepare('SELECT noeud_id FROM fichiers_envois ORDER BY cree_le DESC, rowid DESC LIMIT 1').get().noeud_id;
        pendant = db.prepare('SELECT version_id FROM fichiers_noeuds WHERE id = ?').get(id).version_id;
      }
      return suite(url, opts);
    };
    const n = await F.televerser(fichier('gros.bin', contenu), { moi: moiAlice, surProgres, ...rapide });
    reseau = null;
    expect(pendant).toBeNull();
    expect(n.taille).toBe(contenu.length);
    const puts = journal.filter((j) => j.method === 'PUT' && j.url.includes('/envois/'));
    expect(puts.slice(-3).map((j) => Number(j.headers['X-Debut']))).toEqual([0, PAQUET, 2 * PAQUET]);
    expect(vus.at(-1)).toEqual([F.tailleChiffree(contenu.length, T), F.tailleChiffree(contenu.length, T)]);
    await memes(await F.lireContenu(n), contenu);
    expect(envoisDe(alice)).toEqual([]);
    // La place compte une fois, à la taille chiffrée exacte.
    expect(await utilise(alice)).toBe(F.tailleChiffree(contenu.length, T));
  });

  it('le serveur ne garde de l’empreinte qu’un scellé : ni le nom ni la taille en clair', async () => {
    en(alice);
    const contenu = octets(3 * T);
    reseau = async (url, opts, suite) => {
      if (opts.method === 'PUT') throw coupure();
      return suite(url, opts);
    };
    await expect(F.televerser(fichier('releve-bancaire-secret.pdf', contenu), { moi: moiAlice, ...rapide, patience: 0 }))
      .rejects.toMatchObject({ reprenable: true });
    reseau = null;
    const [e] = envoisDe(alice);
    expect(e.empreinte).toBeTruthy();
    expect(Buffer.from(e.empreinte, 'base64').toString('latin1')).not.toMatch(/releve|secret|pdf/);
    expect(e.empreinte).not.toContain(String(contenu.length));
    await F.abandonnerEnvoi({ id: e.id, noeud: { id: e.noeud_id, versionId: null } });
  });

  it('refuse un paquet mal placé, sans longueur ou trop grand, et dit où il en est', async () => {
    const { envoi } = await sessionBrute(alice, 5 * T);
    const paquet = Buffer.alloc(PLEINE, 1);
    const put = (debut, corps) => brut(alice, 'put', `/envois/${envoi.id}`).set('X-Debut', String(debut)).set('Content-Type', 'application/octet-stream').send(corps);
    await put(0, paquet).expect(200).then((r) => expect(r.body.recu).toBe(PLEINE));
    // Rejoué (réponse perdue) : 409 avec la position du serveur, rien n'est écrit deux fois.
    const rejoue = await put(0, paquet).expect(409);
    expect(rejoue.body).toMatchObject({ code: 'position', recu: PLEINE });
    await put(PLEINE * 3, paquet).expect(409);
    // Requête brute : le serveur répond sur l'en-tête, sans lire le corps, puis ferme.
    const brute = (entetes, corps, fin = true) => new Promise((ok, ko) => {
      const srv = app.listen(0, () => {
        const q = http.request({ port: srv.address().port, method: 'PUT', path: `/api/fichiers/envois/${envoi.id}`,
          headers: { Authorization: `Bearer ${alice.jeton}`, 'X-Debut': String(PLEINE), ...entetes } }, (r) => {
          let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { srv.close(); ok({ status: r.statusCode, body: JSON.parse(b) }); });
        });
        q.on('error', (e) => { srv.close(); ko(e); });
        if (fin) q.end(corps); else q.write(corps);
      });
    });
    // Plus grand que ce qui reste à recevoir : refusé sur la longueur annoncée.
    const tropGrand = await brute({ 'Content-Length': String(5 * PLEINE) }, Buffer.alloc(16, 1), false);
    expect(tropGrand).toMatchObject({ status: 413, body: { recu: PLEINE } });
    // Sans longueur annoncée (envoi « chunked ») : on ne saurait pas s'il est arrivé entier.
    const chunked = await brute({ 'Transfer-Encoding': 'chunked' }, Buffer.alloc(PLEINE, 1));
    expect(chunked.status).toBe(411);
    expect((await brut(alice, 'get', `/envois/${envoi.id}`).expect(200)).body.envoi.recu).toBe(PLEINE);
    // Ni Bob, ni personne d'autre que l'auteur ne poursuit cet envoi.
    await brut(bob, 'put', `/envois/${envoi.id}`).set('X-Debut', String(PLEINE)).send(paquet).expect(404);
    await brut(bob, 'get', `/envois/${envoi.id}`).expect(404);
    await brut(alice, 'delete', `/envois/${envoi.id}`).expect(200);
  });

  it('un paquet coupé en route ne compte pas : le fichier partiel revient à la position confirmée', async () => {
    const { envoi } = await sessionBrute(alice, 6 * T);
    const transfert = db.prepare('SELECT transfer_id FROM fichiers_envois WHERE id = ?').get(envoi.id).transfer_id;
    const partiel = `${blobPath(transfert)}.part`;
    await brut(alice, 'put', `/envois/${envoi.id}`).set('X-Debut', '0').send(Buffer.alloc(PLEINE, 1)).expect(200);
    // Annonce 3 tranches, n'en envoie qu'une et demie, puis la connexion tombe.
    await new Promise((ok) => {
      const srv = app.listen(0, () => {
        const q = http.request({ port: srv.address().port, method: 'PUT', path: `/api/fichiers/envois/${envoi.id}`,
          headers: { Authorization: `Bearer ${alice.jeton}`, 'X-Debut': String(PLEINE), 'Content-Length': String(3 * PLEINE) } });
        q.on('error', () => {});
        q.write(Buffer.alloc(Math.floor(1.5 * PLEINE), 2));
        setTimeout(() => { q.destroy(); setTimeout(() => { srv.close(); ok(); }, 150); }, 100);
      });
    });
    expect((await brut(alice, 'get', `/envois/${envoi.id}`).expect(200)).body.envoi.recu).toBe(PLEINE);
    expect(statSync(partiel).size).toBe(PLEINE);
    // La suite repart de là et finit normalement.
    await brut(alice, 'put', `/envois/${envoi.id}`).set('X-Debut', String(PLEINE)).send(Buffer.alloc(F.tailleChiffree(6 * T, T) - PLEINE, 3)).expect(201);
    expect(existsSync(partiel)).toBe(false);
    expect(existsSync(blobPath(transfert))).toBe(true);
  });
});

describe('reprendre', () => {
  it('traverse des coupures et une réponse perdue sans rien recommencer', async () => {
    en(alice);
    const contenu = octets(14 * T + 7, 3);     // 15 tranches → 4 paquets
    let n = 0;
    reseau = async (url, opts, suite) => {
      if (opts.method !== 'PUT') return suite(url, opts);
      n += 1;
      if (n === 2) throw coupure();                                // rien n'arrive
      if (n === 4) { await suite(url, opts); throw coupure(); }    // arrivé, mais la réponse se perd
      if (n === 6) return new Response(JSON.stringify({ error: 'Service indisponible' }), { status: 503 });
      return suite(url, opts);
    };
    const f = await F.televerser(fichier('coupures.bin', contenu), { moi: moiAlice, ...rapide });
    reseau = null;
    await memes(await F.lireContenu(f), contenu);
    // Chaque paquet n'a été écrit qu'une fois : la taille comptée est exacte.
    expect(db.prepare('SELECT taille FROM fichiers_versions WHERE noeud_id = ?').get(f.id).taille).toBe(F.tailleChiffree(contenu.length, T));
  });

  it('le même fichier, redéposé plus tard, reprend son envoi ; un autre fichier non', async () => {
    en(alice);
    const contenu = octets(9 * T + 1, 5);       // 10 tranches → 3 paquets
    let puts = 0;
    reseau = async (url, opts, suite) => {
      if (opts.method === 'PUT' && ++puts > 1) return new Response('{}', { status: 502 });
      return suite(url, opts);
    };
    const erreur = await F.televerser(fichier('reprise.bin', contenu), { moi: moiAlice, ...rapide, patience: 0 }).catch((e) => e);
    reseau = null;
    expect(erreur).toMatchObject({ reprenable: true });
    const [e] = envoisDe(alice);
    expect(e.recu).toBe(PAQUET);
    // Après un rechargement, l'appareil ne sait plus rien : la liste des envois lui rend tout.
    const enAttente = await F.listerEnvois({ privateKey: alice.privee });
    expect(enAttente.map((x) => x.origine)).toEqual([{ nom: 'reprise.bin', taille: contenu.length, modifie: 1_700_000_000_000, sel: enAttente[0].chiffrement.sel, tranche: T }]);

    // Même nom, même taille, autre date : c'est un autre fichier, il ne reprend pas.
    const autre = await F.televerser(fichier('reprise.bin', octets(9 * T + 1, 6), 1_700_000_000_001), { moi: moiAlice, privateKey: alice.privee, ...rapide });
    expect(autre.repris).toBeUndefined();

    journal.length = 0;
    const f = await F.televerser(fichier('reprise.bin', contenu), { moi: moiAlice, privateKey: alice.privee, ...rapide });
    expect(f).toMatchObject({ id: e.noeud_id, repris: true });
    // Seuls les paquets manquants sont repartis.
    expect(journal.filter((j) => j.method === 'PUT').map((j) => Number(j.headers['X-Debut']))).toEqual([PAQUET, 2 * PAQUET]);
    await memes(await F.lireContenu(f), contenu);
    expect(envoisDe(alice)).toEqual([]);
  });

  it('un refus net (droit perdu) ne réessaie pas et jette le fichier vide', async () => {
    en(alice);
    reseau = async (url, opts, suite) => (opts.method === 'PUT' ? new Response(JSON.stringify({ error: 'Non' }), { status: 403 }) : suite(url, opts));
    const avant = db.prepare('SELECT COUNT(*) AS n FROM fichiers_noeuds WHERE proprietaire_id = ?').get(alice.id).n;
    journal.length = 0;
    await expect(F.televerser(fichier('refuse.bin', octets(T)), { moi: moiAlice, ...rapide })).rejects.toMatchObject({ status: 403, reprenable: false });
    reseau = null;
    expect(journal.filter((j) => j.method === 'PUT')).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM fichiers_noeuds WHERE proprietaire_id = ?').get(alice.id).n).toBe(avant);
    expect(envoisDe(alice)).toEqual([]);
  });
});

describe('ne pas confondre les envois', () => {
  it('un remplacement interrompu n’est pas repris par l’ajout du même fichier', async () => {
    const lea = await compte('lea'); en(lea);
    const moi = { email: lea.email, publicKey: lea.publicKey };
    const n = await F.televerser(fichier('contrat.txt', Buffer.from('v1')), { moi });
    const f = fichier('avenant.bin', octets(3 * T));
    reseau = async (url, o, suite) => { if (o.method === 'PUT') throw coupure(); return suite(url, o); };
    await F.remplacerContenu(n, f, { ...rapide, patience: 0 }).catch(() => null);
    reseau = null;
    expect(envoisDe(lea)).toHaveLength(1);
    const neuf = await F.televerser(f, { moi, privateKey: lea.privee, ...rapide });
    expect(neuf.repris ?? false).toBe(false);
    expect(neuf.id).not.toBe(n.id);
    await memes(await F.lireContenu(n), Buffer.from('v1'));
  });

  it('un envoi disparu en route ne laisse pas de fichier vide', async () => {
    const lea = await compte('lea2'); en(lea);
    reseau = async (url, o, suite) => {
      if (o.method === 'PUT') for (const e of envoisDe(lea)) await brut(lea, 'delete', `/envois/${e.id}`);
      return suite(url, o);
    };
    await expect(F.televerser(fichier('perdu.bin', octets(T)), { moi: { email: lea.email, publicKey: lea.publicKey }, ...rapide, patience: 0 })).rejects.toThrow();
    reseau = null;
    expect((await brut(lea, 'get', '/')).body.noeuds).toEqual([]);
  });

  it('trop d’envois inachevés : un code, pas seulement une phrase', async () => {
    const lea = await compte('lea3');
    for (let i = 0; i < 10; i += 1) await sessionBrute(lea, 10);
    const { noeud } = await (await import('../../client/src/api.js')).api.post('/fichiers/noeuds', { type: 'fichier', parent: null, meta: 'AAAA', metaIv: 'AAAA', cle: 'AAAA' });
    const r = await brut(lea, 'post', `/noeuds/${noeud.id}/envois`).send({ taille: 100, chiffrement: { v: 1, sel: 'AAAAAAAAAAAAAAAAAAAAAA==', tranche: T } });
    expect([r.status, r.body.code]).toEqual([429, 'envois_max']);
  });
});

describe('un serveur qui ment', () => {
  // Change la réponse du vrai serveur aux envois ouverts (post) ou listés (get).
  const mentir = (methode, changer) => { retouche = (m, chemin, json) => { if (m === methode && /\/envois$/.test(chemin)) changer(json); }; };
  let eve; let moiEve; // un compte à part : ces envois restent ouverts exprès
  beforeAll(async () => { eve = await compte('eve'); moiEve = { email: eve.email, publicKey: eve.publicKey }; });
  afterEach(async () => { for (const e of envoisDe(eve)) await brut(eve, 'delete', `/envois/${e.id}`); });
  const partis = () => journal.filter((j) => j.method === 'PUT' && j.url.includes('/envois/')).length;

  // Même clé, même sel, même compteur : le « ou exclusif » de deux versions chiffrées serait celui
  // des deux textes. Le serveur connaît le sel de l'ancienne ; il ne doit jamais pouvoir l'imposer.
  it('ne fait pas chiffrer avec le sel d’une ancienne version, ni à l’ouverture, ni à la reprise', async () => {
    en(eve);
    const n = await F.televerser(fichier('v1.txt', Buffer.from('ancien')), { moi: moiEve });
    const ancien = JSON.parse(db.prepare('SELECT chiffrement FROM fichiers_versions WHERE noeud_id = ?').get(n.id).chiffrement);
    for (const plus of [{ sel: ancien.sel }, { tranche: 2 * T }]) {
      const avant = partis();
      mentir('post', (j) => { Object.assign(j.envoi.chiffrement, plus); });
      await expect(F.envoyerContenu(n, fichier('v2.txt', octets(100)), rapide)).rejects.toThrow('ne correspond pas');
      expect(partis()).toBe(avant); // rien n'est parti, pas même un octet
    }
    // Reprise : l'envoi interrompu est le bon, seul son sel est échangé.
    const v2 = fichier('v2.txt', octets(3 * T));
    reseau = async (url, o, suite) => { if (o.method === 'PUT') throw coupure(); return suite(url, o); };
    await F.remplacerContenu(n, v2, { ...rapide, patience: 0 }).catch(() => null);
    reseau = null;
    const avant = partis();
    mentir('get', (j) => { for (const e of j.envois) e.chiffrement.sel = ancien.sel; });
    await expect(F.remplacerContenu(n, v2, { ...rapide, confirmer: () => true })).rejects.toThrow('ne correspond pas');
    expect(partis()).toBe(avant);
    retouche = null;
    await F.remplacerContenu(n, v2, { ...rapide, confirmer: () => true });
    await memes(await F.lireContenu(n), Buffer.from(await v2.arrayBuffer()));
  });

  it('un envoi ouvert avant que le sel soit scellé n’est pas repris : il est recommencé', async () => {
    en(eve);
    const n = await F.televerser(fichier('v1.txt', Buffer.from('ancien')), { moi: moiEve });
    const { envoi } = (await brut(eve, 'post', `/noeuds/${n.id}/envois`)
      .send({ taille: F.tailleChiffree(5, T), chiffrement: { v: 1, sel: 'AAAAAAAAAAAAAAAAAAAAAA==', tranche: T } }).expect(201)).body;
    await expect(F.envoyerContenu(n, Buffer.from('coucou'.slice(0, 5)), { ...rapide, reprise: envoi })).rejects.toThrow('ne correspond pas');
  });

  it('ne fait pas chiffrer hors du fichier (position négative, géante ou absente)', async () => {
    en(eve);
    const n = await F.televerser(fichier('v1.txt', Buffer.from('ancien')), { moi: moiEve });
    for (const recu of [-(T + 16), 2 ** 32 * (T + 16), 1, '0', null, 2 * (T + 16)]) {
      const avant = partis();
      mentir('post', (j) => { j.envoi.recu = recu; });
      await expect(F.envoyerContenu(n, fichier('v2.txt', octets(T + 10)), rapide), String(recu)).rejects.toThrow('incohérente');
      expect(partis()).toBe(avant);
    }
  });

  it('ne fait pas tourner l’appareil sans fin : ni « position » répété, ni accusé qui n’avance pas', async () => {
    en(eve);
    const n = await F.televerser(fichier('v1.txt', Buffer.from('ancien')), { moi: moiEve });
    for (const reponse of [() => [409, { error: 'x', code: 'position', recu: 0 }], (i) => [409, { error: 'x', code: 'position', recu: (i % 2) * (T + 16) }], () => [200, { recu: 0 }]]) {
      let i = 0;
      reseau = async (url, o, suite) => {
        if (o.method !== 'PUT') return suite(url, o);
        const [status, json] = reponse(i += 1);
        return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
      };
      const e = await F.envoyerContenu(n, fichier('v2.txt', octets(6 * T)), { ...rapide, patience: 200, pause: 20 }).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e.reprenable, e.message).toBe(true);
      expect(i).toBeLessThan(15);
    }
  });

  it('ne montre pas un fichier vide, et ne remplit pas la mémoire', async () => {
    en(eve);
    const cle = F.nouvelleCle();
    const { corps, chiffrement } = await F.chiffrerContenu(new Blob(['Contenu réel']), cle);
    const vrai = new Uint8Array(await corps.arrayBuffer());
    const lire = async (chif, total = vrai.length) => {
      const recus = []; let servis = 0;
      const body = new ReadableStream({
        start(c) { c.enqueue(vrai); },
        pull(c) { servis += 1; if (servis > 64) c.close(); else c.enqueue(new Uint8Array(1024 * 1024)); },
      });
      const headers = new Headers({ 'X-Chiffrement': JSON.stringify(chif), 'Content-Range': `bytes 0-1/${total}` });
      const e = await F.lireEnFlux({ ouvrir: async () => ({ status: 206, body, headers }), cle, ecrire: (o) => { recus.push(...o); }, essais: 0 }).catch((x) => x);
      expect(servis).toBeLessThan(20);
      return e?.message || Buffer.from(recus).toString();
    };
    expect(await lire(chiffrement)).toBe('Contenu réel');
    for (const tranche of ['x', -100, null, {}, 0, 1.5]) expect(await lire({ ...chiffrement, tranche }), String(tranche)).toContain('altéré');
    expect(await lire({ ...chiffrement, tranche: 2 ** 40 }, 2 ** 40)).toContain('altéré');
    for (const sel of [undefined, '', 'AAAA', 5, '***']) expect(await lire({ ...chiffrement, sel }), String(sel)).toContain('altéré');
  });
});

describe('abandon et ménage', () => {
  it('abandonner rend la place et efface le fichier partiel', async () => {
    const avant = await utilise(alice);
    const { noeud, envoi } = await sessionBrute(alice, 50 * T);
    const transfert = db.prepare('SELECT transfer_id FROM fichiers_envois WHERE id = ?').get(envoi.id).transfer_id;
    // La place est réservée dès l'ouverture : on ne promet pas ce qu'on n'a pas.
    expect(await utilise(alice)).toBe(avant + F.tailleChiffree(50 * T, T));
    en(alice);
    await F.abandonnerEnvoi({ id: envoi.id, noeud: { ...noeud, versionId: null } });
    expect(await utilise(alice)).toBe(avant);
    expect(existsSync(`${blobPath(transfert)}.part`)).toBe(false);
    expect(db.prepare('SELECT id FROM fichiers_noeuds WHERE id = ?').get(noeud.id)).toBeUndefined();
  });

  it('une place réservée dont la session n’existe plus est rendue au ménage', async () => {
    const avant = await utilise(alice);
    const { envoi } = await sessionBrute(alice, 4 * T);
    const { transfer_id: t } = db.prepare('SELECT transfer_id FROM fichiers_envois WHERE id = ?').get(envoi.id);
    db.prepare('DELETE FROM fichiers_envois WHERE id = ?').run(envoi.id); // arrêt entre deux écritures
    balayerFichiers();
    expect(db.prepare('SELECT 1 FROM attachment_storage WHERE transfer_id = ?').get(t)).toBeTruthy(); // trop récent
    db.prepare("UPDATE attachment_storage SET created_at = datetime('now', '-2 days') WHERE transfer_id = ?").run(t);
    balayerFichiers();
    expect(existsSync(`${blobPath(t)}.part`)).toBe(false);
    expect(await utilise(alice)).toBe(avant);
  });

  it('un envoi sans nouvelles depuis un jour est abandonné ; un fichier effacé emporte son envoi', async () => {
    const avant = await utilise(alice);
    const vieux = await sessionBrute(alice, 4 * T);
    const recent = await sessionBrute(alice, 4 * T);
    db.prepare("UPDATE fichiers_envois SET maj_le = datetime('now', '-2 days') WHERE id = ?").run(vieux.envoi.id);
    // Le nœud vide d'un envoi en cours n'est pas pris pour un fichier abandonné.
    db.prepare("UPDATE fichiers_noeuds SET cree_le = datetime('now', '-2 days') WHERE id = ?").run(recent.noeud.id);
    balayerFichiers();
    expect(envoisDe(alice).map((e) => e.id)).toEqual([recent.envoi.id]);
    expect(db.prepare('SELECT id FROM fichiers_noeuds WHERE id = ?').get(recent.noeud.id)).toBeTruthy();
    // Effacé pour de bon : l'envoi part avec, la place revient.
    await brut(alice, 'post', `/noeuds/${recent.noeud.id}/corbeille`).send({}).expect(200);
    await brut(alice, 'delete', `/noeuds/${recent.noeud.id}`).expect(200);
    expect(envoisDe(alice)).toEqual([]);
    await brut(alice, 'delete', `/noeuds/${vieux.noeud.id}`).send().then(() => {});
    expect(await utilise(alice)).toBe(avant);
  });
});

describe('lire en flux', () => {
  let f; let contenu;
  beforeAll(async () => {
    en(alice);
    contenu = octets(6 * T + 333, 9);
    f = await F.televerser(fichier('lecture.bin', contenu), { moi: moiAlice, ...rapide });
  });

  it('une lecture coupée reprend à la tranche en cours, sur la même version', async () => {
    en(alice);
    let premier = true;
    reseau = async (url, opts, suite) => {
      const r = await suite(url, opts);
      if (!url.includes('/contenu') || !premier) return r;
      premier = false;
      // Pendant la coupure, quelqu'un envoie une nouvelle version : la lecture n'en tient pas compte.
      await F.envoyerContenu(f, fichier('x', 'version suivante'), rapide);
      return corpsCoupe(r, 2 * PLEINE + 500);
    };
    journal.length = 0;
    const morceaux = [];
    await F.lireContenuEnFlux(f, { ecrire: (o) => morceaux.push(o), pause: 1 });
    reseau = null;
    await memes(new Blob(morceaux), contenu);
    // Le clair est passé tranche par tranche (jamais le fichier entier d'un coup).
    expect(morceaux.length).toBe(7);
    const lectures = journal.filter((j) => j.url.includes('/contenu'));
    expect(lectures.map((j) => j.headers.Range)).toEqual(['bytes=0-', `bytes=${2 * PLEINE}-`]);
    expect(lectures[1].url).toMatch(/\?version=\d+$/);
    // La version courante est bien la nouvelle.
    expect(await (await F.lireContenu(f)).text()).toBe('version suivante');
  });

  it('une tranche altérée arrête tout, sans réessayer', async () => {
    en(alice);
    reseau = async (url, opts, suite) => {
      const r = await suite(url, opts);
      if (!url.includes('/contenu')) return r;
      const b = new Uint8Array(await r.arrayBuffer()); b[3] ^= 1;
      return new Response(b, { status: r.status, headers: r.headers });
    };
    journal.length = 0;
    await expect(F.lireContenu(f, { pause: 1 })).rejects.toThrow(/altéré ou incomplet/);
    reseau = null;
    expect(journal.filter((j) => j.url.includes('/contenu'))).toHaveLength(1);
  });

  it('un serveur qui ment sur la taille ne fait pas passer une tranche pour la dernière', async () => {
    en(alice);
    // Une seule tranche, pleine (donc la dernière) ; le serveur annonce 20 octets de plus, comme
    // s'il en restait une seconde : la première ne s'ouvre pas comme « non finale ».
    const total = F.tailleChiffree(T, T);
    reseau = async (url, opts, suite) => {
      const r = await suite(url, opts);
      if (!url.includes('/contenu')) return r;
      const h = new Headers(r.headers); h.set('Content-Range', `bytes 0-${total - 1}/${total + 20}`);
      return new Response(await r.arrayBuffer(), { status: 206, headers: h });
    };
    const court = await F.televerser(fichier('court.bin', octets(T)), { moi: moiAlice, ...rapide });
    await expect(F.lireContenu(court, { pause: 1 })).rejects.toThrow(/altéré ou incomplet/);
    reseau = null;
  });
});

describe('places pour les paquets entre serveurs', () => {
  it('une personne lente n’arrête pas les autres, et sa place est rendue même après un échec', async () => {
    const { placesLimitees } = await import('../src/federation/fichiers-ecriture.js');
    const places = placesLimitees(3, 2);
    const refus = () => new Error('occupé');
    const fins = [];
    const lent = (qui) => places(qui, () => new Promise((ok, non) => fins.push({ ok, non })), refus);
    const a1 = lent('a'); const a2 = lent('a');
    await expect(lent('a')).rejects.toThrow('occupé');   // deux au plus par personne
    const b = lent('b');
    await expect(lent('c')).rejects.toThrow('occupé');   // plein
    fins[0].non(new Error('coupé'));
    await expect(a1).rejects.toThrow('coupé');
    await expect(places('c', async () => 'passe', refus)).resolves.toBe('passe');
    fins[1].ok(); fins[2].ok();
    await Promise.all([a2, b]);
  });
});
