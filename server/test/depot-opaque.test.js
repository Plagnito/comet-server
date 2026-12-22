// Dépôt opaque (box maison, étape 3, livraison 1) contre le VRAI serveur Express et sa base,
// avec le VRAI code de l'appareil (client/src/depot.js). Les cas reprennent les invariants
// de la recherche ECLIPSE-16 (PR #34) qui se vérifient sur un serveur : BOX-01 séparation
// des droits, BOX-04 non-énumération, BOX-06 isolation, BOX-07 anti-rejeu, BOX-08 rotation,
// BOX-10 anti-abus. Les contre-exemples de la recherche (omission, corrélation) ne sont PAS
// testés ici comme des réussites : ils restent des limites, écrites dans la documentation.
import { describe, it, expect, beforeAll, vi } from 'vitest';

vi.hoisted(() => { process.env.COMET_DEPOT_OPAQUE = '1'; });

const request = (await import('supertest')).default;
const { app } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const { purgerDepot } = await import('../src/services/depot.js');
const { nouvelleBoite, nouvelObjet, signerDescripteur, verifierDescripteur } = await import('../../client/src/depot.js');

const URL_ = '/api/depot/v1/boites';
const b64 = (s) => Buffer.from(s).toString('base64');
let jeton, boite, autre;

const creer = (b, auth = `Bearer ${jeton}`) => request(app).post(URL_).set('Authorization', auth).send({ boite: b.boite, empreintes: b.empreintes });
const deposer = (b, secret, objet, contenu) => request(app).post(`${URL_}/${b.boite}/objets`).set('Authorization', `Depot ${secret}`).send({ objet, chiffre: b64(contenu) });
const lire = (b, secret, apres) => request(app).get(`${URL_}/${b.boite}/objets${apres ? `?apres=${apres}` : ''}`).set('Authorization', `Lecture ${secret}`);
const supprimer = (b, secret, objet) => request(app).delete(`${URL_}/${b.boite}/objets/${objet}`).set('Authorization', `Suppression ${secret}`);

beforeAll(async () => {
  jeton = signToken(db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get());
  boite = await nouvelleBoite();
  autre = await nouvelleBoite();
  expect((await creer(boite)).status).toBe(200);
  expect((await creer(autre)).status).toBe(200);
});

describe('création', () => {
  it('exige une session ou un jeton de box (anti-abus)', async () => {
    expect((await creer(await nouvelleBoite(), '')).status).toBe(401);
    const box = (await request(app).post('/api/box').set('Authorization', `Bearer ${jeton}`).send({ currentPassword: 'comet1234', })).body.jeton;
    expect((await creer(await nouvelleBoite(), `Bearer ${box}`)).status).toBe(200);
  });

  it('le serveur ne garde que des empreintes, jamais les secrets', () => {
    const ligne = JSON.stringify(db.prepare('SELECT * FROM depot_boites WHERE boite = ?').get(boite.boite));
    for (const s of Object.values(boite.secrets)) expect(ligne).not.toContain(s);
  });

  it('refuse un numéro déjà pris, et un même secret pour deux droits', async () => {
    expect((await creer(boite)).status).toBe(409);
    const b = await nouvelleBoite();
    b.empreintes.lecture = b.empreintes.depot;
    expect((await creer(b)).status).toBe(400);
  });
});

describe('dépôt et lecture', () => {
  it('le propriétaire relit à l’octet ce qu’un correspondant a déposé', async () => {
    const o = nouvelObjet();
    const r = await deposer(boite, boite.secrets.depot, o, 'chiffré n°1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ objet: o, deja: false });
    const l = await lire(boite, boite.secrets.lecture);
    expect(l.status).toBe(200);
    expect(l.body.objets).toHaveLength(1);
    expect(Buffer.from(l.body.objets[0].chiffre, 'base64').toString()).toBe('chiffré n°1');
  });

  it('BOX-01 : chaque droit ne vaut que pour son usage', async () => {
    const o = nouvelObjet();
    expect((await deposer(boite, boite.secrets.lecture, o, 'x')).status).toBe(404); // lire ≠ déposer
    expect((await lire(boite, boite.secrets.depot)).status).toBe(404); // déposer ≠ lire
    expect((await lire(boite, boite.secrets.gestion)).status).toBe(404); // gérer ≠ lire
    expect((await supprimer(boite, boite.secrets.lecture, o)).status).toBe(404); // lire ≠ supprimer
  });

  it('BOX-04 : une boîte inconnue et un droit faux répondent exactement pareil', async () => {
    const inconnue = await nouvelleBoite();
    const a = await lire(inconnue, inconnue.secrets.lecture);
    const b = await lire(boite, inconnue.secrets.lecture);
    expect([a.status, a.body]).toEqual([b.status, b.body]);
    expect(a.status).toBe(404);
    // Droit absent, mal formé, ou numéro de boîte mal formé : toujours la même réponse.
    const sans = await request(app).get(`${URL_}/${boite.boite}/objets`);
    const malForme = await lire(boite, 'pas-un-secret');
    const numeroFaux = await request(app).get(`${URL_}/zz/objets`).set('Authorization', `Lecture ${boite.secrets.lecture}`);
    for (const r of [sans, malForme, numeroFaux]) expect([r.status, r.body]).toEqual([a.status, a.body]);
  });

  it('BOX-06 : le droit d’une boîte n’ouvre pas une autre', async () => {
    expect((await lire(autre, boite.secrets.lecture)).status).toBe(404);
    expect((await deposer(autre, boite.secrets.depot, nouvelObjet(), 'x')).status).toBe(404);
  });

  it('un droit placé dans l’adresse ne vaut rien', async () => {
    const r = await request(app).get(`${URL_}/${boite.boite}/objets?lecture=${boite.secrets.lecture}`);
    expect(r.status).toBe(404);
  });

  it('pagine avec un curseur', async () => {
    const b = await nouvelleBoite();
    await creer(b);
    for (let i = 0; i < 5; i++) await deposer(b, b.secrets.depot, nouvelObjet(), `m${i}`);
    const p1 = await request(app).get(`${URL_}/${b.boite}/objets?limite=3`).set('Authorization', `Lecture ${b.secrets.lecture}`);
    expect(p1.body.objets).toHaveLength(3);
    expect(p1.body.encore).toBe(true);
    const p2 = await lire(b, b.secrets.lecture, p1.body.curseur);
    expect(p2.body.objets.map((x) => Buffer.from(x.chiffre, 'base64').toString())).toEqual(['m3', 'm4']);
  });
});

describe('relecture ECLIPSE-16 (23/11)', () => {
  it('BOX-06/11 : le curseur compte les objets de la boîte, pas ceux de tout le serveur', async () => {
    const a = await nouvelleBoite(); const b = await nouvelleBoite();
    await creer(a); await creer(b);
    await deposer(a, a.secrets.depot, nouvelObjet(), 'a1');
    for (let i = 0; i < 7; i++) await deposer(b, b.secrets.depot, nouvelObjet(), `b${i}`); // le trafic des autres
    await deposer(a, a.secrets.depot, nouvelObjet(), 'a2');
    const l = await lire(a, a.secrets.lecture);
    expect(l.body.objets.map((x) => Buffer.from(x.chiffre, 'base64').toString())).toEqual(['a1', 'a2']);
    expect(Buffer.from(l.body.curseur, 'base64url').toString()).toBe('2');
    // Et la suite de la lecture repart bien de là.
    await deposer(a, a.secrets.depot, nouvelObjet(), 'a3');
    expect((await lire(a, a.secrets.lecture, l.body.curseur)).body.objets.map((x) => Buffer.from(x.chiffre, 'base64').toString())).toEqual(['a3']);
  });

  it('BOX-10 : un créateur a un plafond de boîtes par jour, compté sans garder lesquelles', async () => {
    const sophie = signToken(db.prepare("SELECT * FROM users WHERE email = 'sophie@comet.mail'").get());
    const marc = signToken(db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get());
    process.env.COMET_DEPOT_CREATIONS_JOUR = '2';
    try {
      const crees = [];
      for (let i = 0; i < 2; i++) { const b = await nouvelleBoite(); crees.push(b.boite); expect((await creer(b, `Bearer ${sophie}`)).status).toBe(200); }
      expect((await creer(await nouvelleBoite(), `Bearer ${sophie}`)).status).toBe(429);
      expect((await creer(await nouvelleBoite(), `Bearer ${marc}`)).status).toBe(200); // un autre créateur n'est pas touché
      const compte = JSON.stringify(db.prepare('SELECT * FROM depot_creations').all());
      for (const n of crees) expect(compte).not.toContain(n);
    } finally { delete process.env.COMET_DEPOT_CREATIONS_JOUR; }
  });

  it('BOX-10 : le dépôt entier a un plafond de stockage, quelle que soit la boîte', async () => {
    const b = await nouvelleBoite();
    await creer(b);
    const total = db.prepare('SELECT COALESCE(SUM(utilise), 0) AS n FROM depot_boites').get().n;
    process.env.COMET_DEPOT_TOTAL_OCTETS = String(total + 1500);
    try {
      expect((await deposer(b, b.secrets.depot, nouvelObjet(), 'x'.repeat(1000))).status).toBe(200);
      const r = await deposer(b, b.secrets.depot, nouvelObjet(), 'y'.repeat(1000));
      expect(r.status).toBe(507);
      expect(r.body.error).toBe('Dépôt saturé.');
    } finally { delete process.env.COMET_DEPOT_TOTAL_OCTETS; }
  });
});

describe('BOX-07 : rejeu', () => {
  it('le même dépôt rejoué ne fait rien ; un autre contenu sous le même numéro est refusé', async () => {
    const o = nouvelObjet();
    expect((await deposer(boite, boite.secrets.depot, o, 'un')).body.deja).toBe(false);
    expect((await deposer(boite, boite.secrets.depot, o, 'un')).body.deja).toBe(true);
    expect((await deposer(boite, boite.secrets.depot, o, 'deux')).status).toBe(409);
  });

  it('après suppression, un rejeu ne ressuscite pas le message', async () => {
    const o = nouvelObjet();
    await deposer(boite, boite.secrets.depot, o, 'à effacer');
    const avant = await deposer(boite, boite.secrets.depot, o, 'à effacer'); // encore là
    expect((await supprimer(boite, boite.secrets.suppression, o)).body.supprime).toBe(true);
    const r = await deposer(boite, boite.secrets.depot, o, 'à effacer');
    expect(r.status).toBe(200);
    // Indiscernable de « encore là » : le dépôt n'est pas un accusé de lecture.
    expect(r.body).toEqual(avant.body);
    expect(r.body).toEqual({ objet: o, deja: true });
    expect((await deposer(boite, boite.secrets.depot, o, 'autre')).status).toBe(409);
    const l = await lire(boite, boite.secrets.lecture);
    expect(l.body.objets.map((x) => x.objet)).not.toContain(o);
  });
});

describe('BOX-08 : rotation et fermeture', () => {
  it('de nouveaux secrets remplacent tous les anciens d’un bloc', async () => {
    const b = await nouvelleBoite();
    await creer(b);
    const n = await nouvelleBoite();
    const r = await request(app).post(`${URL_}/${b.boite}/rotation`).set('Authorization', `Gestion ${b.secrets.gestion}`).send({ empreintes: n.empreintes });
    expect(r.body.epoque).toBe(2);
    expect((await deposer(b, b.secrets.depot, nouvelObjet(), 'x')).status).toBe(404);
    expect((await lire(b, b.secrets.lecture)).status).toBe(404);
    expect((await deposer(b, n.secrets.depot, nouvelObjet(), 'x')).status).toBe(200);
    expect((await lire(b, n.secrets.lecture)).status).toBe(200);
  });

  it('une boîte fermée n’accepte plus rien et ne rend plus rien', async () => {
    const b = await nouvelleBoite();
    await creer(b);
    await deposer(b, b.secrets.depot, nouvelObjet(), 'x');
    expect((await request(app).delete(`${URL_}/${b.boite}`).set('Authorization', `Gestion ${b.secrets.gestion}`)).body.fermee).toBe(true);
    expect((await lire(b, b.secrets.lecture)).status).toBe(404);
    expect((await deposer(b, b.secrets.depot, nouvelObjet(), 'x')).status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE boite = ?').get(b.boite).n).toBe(0);
  });
});

describe('BOX-10 : limites', () => {
  it('refuse un objet trop gros, et un dépôt au-delà du quota', async () => {
    const b = await nouvelleBoite();
    await request(app).post(URL_).set('Authorization', `Bearer ${jeton}`).send({ boite: b.boite, empreintes: b.empreintes, quota: 2048 });
    expect((await deposer(b, b.secrets.depot, nouvelObjet(), 'a'.repeat(1500))).status).toBe(200);
    expect((await deposer(b, b.secrets.depot, nouvelObjet(), 'b'.repeat(1500))).status).toBe(507);
    const gros = await request(app).post(`${URL_}/${boite.boite}/objets`).set('Authorization', `Depot ${boite.secrets.depot}`)
      .send({ objet: nouvelObjet(), chiffre: Buffer.alloc(1024 * 1024 + 1).toString('base64') });
    expect(gros.status).toBe(413);
  });

  it('un objet échu (30 jours) disparaît, et sa tombe empêche son retour', async () => {
    const o = nouvelObjet();
    await deposer(boite, boite.secrets.depot, o, 'vieux');
    db.prepare("UPDATE depot_objets SET expire_a = datetime('now', '-1 minute') WHERE objet = ?").run(o);
    expect(purgerDepot().echus).toBeGreaterThanOrEqual(1);
    expect((await lire(boite, boite.secrets.lecture)).body.objets.map((x) => x.objet)).not.toContain(o);
    expect((await deposer(boite, boite.secrets.depot, o, 'vieux')).body).toEqual({ objet: o, deja: true });
  });
});

describe('descripteur de relais signé', () => {
  let identite, pub;
  const cleBox = Buffer.alloc(32, 7).toString('base64'); // clé X25519 (publique) de la box
  const depots = () => [{ relais: 'https://comet.exemple.org/api/depot/v1', boite: boite.boite, depot: boite.secrets.depot }];
  beforeAll(async () => {
    const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    identite = { privee: k.privateKey };
    pub = Buffer.from(await crypto.subtle.exportKey('spki', k.publicKey)).toString('base64');
  });

  it('se vérifie avec l’identité du destinataire, pour le bon correspondant', async () => {
    const d = await signerDescripteur({ identite, cle: cleBox, pour: 'Marc@comet.mail', depots: depots() });
    expect(await verifierDescripteur(d, { identitePublique: pub, moi: 'marc@comet.mail' })).toEqual({ ok: true });
  });

  it('refuse un relais détourné, un autre destinataire, une autre identité, un descripteur échu', async () => {
    const d = await signerDescripteur({ identite, cle: cleBox, pour: 'marc@comet.mail', depots: depots() });
    const detourne = { ...d, depots: [{ ...d.depots[0], relais: 'https://relais-pirate.exemple/api/depot/v1' }] };
    expect((await verifierDescripteur(detourne, { identitePublique: pub, moi: 'marc@comet.mail' })).raison).toBe('signature');
    // Une clé de box substituée (un relais qui voudrait lire les enveloppes) : signature fausse.
    const autreCle = { ...d, cle: Buffer.alloc(32, 9).toString('base64') };
    expect((await verifierDescripteur(autreCle, { identitePublique: pub, moi: 'marc@comet.mail' })).raison).toBe('signature');
    expect((await verifierDescripteur(d, { identitePublique: pub, moi: 'sophie@comet.mail' })).raison).toBe('pas-pour-moi');
    const k2 = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const autrePub = Buffer.from(await crypto.subtle.exportKey('spki', k2.publicKey)).toString('base64');
    expect((await verifierDescripteur(d, { identitePublique: autrePub, moi: 'marc@comet.mail' })).raison).toBe('signature');
    const vieux = await signerDescripteur({ identite, cle: cleBox, pour: 'marc@comet.mail', depots: depots(), joursValidite: 1, maintenant: new Date(Date.now() - 3 * 86_400_000) });
    expect((await verifierDescripteur(vieux, { identitePublique: pub, moi: 'marc@comet.mail' })).raison).toBe('expire');
  });

  it('refuse de signer une adresse de relais douteuse ou trop de dépôts', async () => {
    await expect(signerDescripteur({ identite, cle: cleBox, pour: 'marc@comet.mail', depots: [{ ...depots()[0], relais: 'https://x.exemple/?jeton=1' }] })).rejects.toThrow(/relais/);
    await expect(signerDescripteur({ identite, cle: cleBox, pour: 'marc@comet.mail', depots: Array(5).fill(depots()[0]) })).rejects.toThrow(/depots/);
    await expect(signerDescripteur({ identite, cle: 'AAAA', pour: 'marc@comet.mail', depots: depots() })).rejects.toThrow(/cle/);
  });
});
