// Box maison, étape 2 : le canal chiffré de bout en bout appareil ↔ box, son transport par
// le réseau local, et le stockage externe (sauvegarde, restauration, déplacement).
//
// Une VRAIE box (box/index.js, son processus, sa base) contre un vrai central, et le VRAI
// code de l'appareil (client/src/canalbox.js) : la même poignée de main que le navigateur.
//
// Ce que ces tests protègent :
//   • un appareil sans l'identité du propriétaire qui lirait la boîte par le canal ;
//   • une fausse box (clé non certifiée) à qui l'appareil parlerait ;
//   • deux copies d'un message (central et box) qui divergeraient ;
//   • une sauvegarde lisible par qui trouve la clé USB, ou impossible à restaurer ;
//   • une box qui repartirait d'une base VIDE parce que la clé USB est débranchée.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { attachWebSocket } from '../src/ws.js';
import { codeVerification, deB64, b64 } from '../../client/src/noise.js';
import { ouvrirCanalBox, certifierBox, certificatValide } from '../../client/src/canalbox.js';

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, lea, marc, leaToken, jeton, dossierBox, volA, volB, box, sortie = '';
let identite, rsa, cleCanal;

async function nouvelleIdentite() {
  const k = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { privee: k.privateKey, publicKey: b64(new Uint8Array(await subtle.exportKey('spki', k.publicKey))) };
}

function deposer(dest, de, sujet) {
  const m = db.prepare(`INSERT INTO messages (sender_id, thread_id, subject, body, is_sent, sent_at)
    VALUES (?, ?, ?, 'corps', 1, datetime('now'))`).run(de.id, randomUUID(), sujet);
  db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(m.lastInsertRowid, dest.id);
  return Number(db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(dest.id, m.lastInsertRowid).lastInsertRowid);
}

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortie}`);
    await attendre(100);
  }
}

function lancerBox() {
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jeton, COMET_BOX_DATA: dossierBox,
      COMET_BOX_RELEVE_MS: '1000', COMET_BOX_PORT_LOCAL: 'auto', COMET_BOX_VOLUMES: `${volA};${volB}`,
      COMET_BOX_LIMITE_MIN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
  return box;
}
async function arreterBox() {
  if (!box || box.exitCode !== null) return;
  const fini = new Promise((r) => box.once('exit', r));
  box.kill();
  await fini;
}
const etat = async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box;
const connectee = async () => (await etat())?.connectee;

const relais = () => ({ url: `${base.replace(/^http/, 'ws')}/api/box/canal`, token: leaToken });
const ouvrir = (o = {}) => ouvrirCanalBox({ cleBoxAttendue: cleCanal, identite, transport: relais(), ...o });

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  marc = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
  // L'identité et la clé de chiffrement de Léa, telles qu'un appareil déverrouillé les a.
  identite = await nouvelleIdentite();
  rsa = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const pub = b64(new Uint8Array(await subtle.exportKey('spki', rsa.publicKey)));
  // Deux écritures, dans cet ordre : changer la clé RSA efface l'identité de signature
  // (déclencheur cle_signature_suit_cle_rsa), comme en production.
  db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(pub, lea.id);
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identite.publicKey, lea.id);
  lea = db.prepare('SELECT * FROM users WHERE id = ?').get(lea.id);
  leaToken = signToken(lea);

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box2-'));
  volA = mkdtempSync(join(tmpdir(), 'comet-usbA-'));
  volB = mkdtempSync(join(tmpdir(), 'comet-usbB-'));
});

afterAll(async () => {
  if (process.env.SORTIE_BOX) console.log(sortie);
  await arreterBox();
  wss?.close();
  await new Promise((r) => serveur.close(r));
  for (const d of [dossierBox, volA, volB]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows */ } }
});

describe('box maison, étape 2 — appairage vérifié', () => {
  let premier;

  it('la box annonce sa clé de canal, et affiche le MÊME code que l\'appareil', async () => {
    premier = deposer(lea, marc, 'Pour le canal');
    jeton = (await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Box test' })).body.jeton;
    lancerBox();
    await jusqua(async () => (await etat())?.cleCanal && (await connectee()));
    cleCanal = (await etat()).cleCanal;
    expect(deB64(cleCanal).length).toBe(32);

    const attendu = await codeVerification(deB64(cleCanal), identite.publicKey);
    await jusqua(() => sortie.includes('code de vérification'));
    expect(sortie).toContain(`code de vérification : ${attendu}`);
  });

  it('sans certificat, l\'appareil ne se fie pas à la box', async () => {
    expect(await certificatValide({ userId: lea.id, cleCanal, certificat: null, identitePublique: identite.publicKey })).toBe(false);
  });

  it('un certificat signé par une autre identité est refusé par le serveur', async () => {
    const autre = await nouvelleIdentite();
    const faux = await certifierBox({ userId: lea.id, cleCanal, identite: autre });
    expect((await request(app).put('/api/box/certificat').set(auth(leaToken)).send({ certificat: faux })).status).toBe(400);
  });

  it('le propriétaire certifie la clé après comparaison des codes', async () => {
    const certificat = await certifierBox({ userId: lea.id, cleCanal, identite });
    const r = await request(app).put('/api/box/certificat').set(auth(leaToken)).send({ certificat });
    expect(r.status).toBe(200);
    expect(await certificatValide({ userId: lea.id, cleCanal, certificat: r.body.box.certificat, identitePublique: identite.publicKey })).toBe(true);
  });

  describe('le canal chiffré par le relais du central', () => {
    let canal;
    it('s\'ouvre, et la box y sert la boîte', async () => {
      canal = await ouvrir();
      const r = await canal.http('GET', '/?folder=inbox');
      expect(r.statut).toBe(200);
      expect(r.donnees.items.map((i) => i.itemId)).toContain(premier);
    });

    it('un message encore gardé par le central se modifie chez lui (409 « central »)', async () => {
      const r = await canal.http('PATCH', `/${premier}`, { isStarred: true });
      expect(r.statut).toBe(409);
      expect(r.donnees.code).toBe('central');
    });

    it('une fois oublié par le central, il se modifie chez la box', async () => {
      await request(app).post('/api/box/oubli').set(auth(leaToken)).send({ actif: true, currentPassword: 'comet1234' });
      await jusqua(() => !db.prepare('SELECT 1 FROM mail_items WHERE id = ?').get(premier));
      await canal.http('GET', '/?folder=inbox'); // relève : la box apprend qu'elle détient seule
      const r = await canal.http('PATCH', `/${premier}`, { isStarred: true });
      expect(r.statut).toBe(200);
      const l = await canal.http('GET', '/?folder=inbox');
      expect(l.donnees.items.find((i) => i.itemId === premier).isStarred).toBe(true);
    });

    it('un message arrivé ensuite apparaît sans attendre (relève avant de répondre)', async () => {
      const n = deposer(lea, marc, 'Tout frais');
      const l = await canal.http('GET', '/?folder=inbox');
      expect(l.donnees.items.map((i) => i.itemId)).toContain(n);
    });

    it('les requêtes simultanées reçoivent chacune leur réponse', async () => {
      const rs = await Promise.all([canal.http('GET', '/counts'), canal.http('GET', '/?folder=inbox'), canal.http('GET', '/sync')]);
      expect(rs.map((r) => r.statut)).toEqual([200, 200, 200]);
      expect(rs[0].donnees.counts).toBeDefined();
      expect(rs[2].donnees.curseur).toBeGreaterThanOrEqual(1_000_000_000_000);
    });

    it('ferme le canal proprement', () => { canal.fermer(); expect(canal.ferme).toBe(true); });
  });

  it('un appareil qui n\'a pas l\'identité du propriétaire est refusé par la box', async () => {
    const intrus = await nouvelleIdentite();
    const c = await ouvrir({ identite: intrus });
    // La poignée de main côté appareil se termine ; c'est la box qui refuse au message 3,
    // et ferme : aucune requête n'aboutit.
    await expect(c.http('GET', '/?folder=inbox')).rejects.toThrow();
    await jusqua(() => sortie.includes('canal refusé'));
  });

  it('l\'appareil refuse de parler à une box dont la clé n\'est pas celle certifiée', async () => {
    const autreCle = b64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    await expect(ouvrir({ cleBoxAttendue: autreCle })).rejects.toThrow(/certifiée/);
  });

  it('sans session, le relais refuse d\'ouvrir un canal', async () => {
    await expect(ouvrirCanalBox({ cleBoxAttendue: cleCanal, identite, transport: { url: relais().url, token: 'faux' } })).rejects.toThrow();
  });
});

describe('box maison, étape 2 — réseau local', () => {
  it('la box donne ses adresses locales, et le canal s\'y ouvre directement', async () => {
    const c = await ouvrir();
    const { adresses } = await c.requete('reseau');
    c.fermer();
    expect(adresses.length).toBeGreaterThan(0);
    const port = new URL(adresses[0]).port;
    // Connexion DIRECTE à la box (127.0.0.1 : le même port que l'adresse annoncée) : aucun
    // passage par le central, aucune session à présenter, seule l'identité fait foi.
    const local = await ouvrir({ transport: { url: `ws://127.0.0.1:${port}/canal` } });
    const r = await local.http('GET', '/?folder=inbox');
    expect(r.statut).toBe(200);
    expect(r.donnees.items.length).toBeGreaterThan(0);
    local.fermer();
  });
});

describe('box maison — la page de la box sur le réseau local', () => {
  it('affiche le code de vérification, sans terminal, et rien de confidentiel', async () => {
    const c = await ouvrir();
    const { adresses } = await c.requete('reseau');
    c.fermer();
    const port = new URL(adresses[0]).port;
    const r = await fetch(`http://127.0.0.1:${port}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await r.text();
    expect(html).toContain(await codeVerification(deB64(cleCanal), identite.publicKey));
    expect(html).not.toContain('lea@comet.mail');
    expect(html).not.toContain('Pour le canal'); // aucun objet de message
    const etat = await (await fetch(`http://127.0.0.1:${port}/etat.json`)).json();
    expect(etat).toMatchObject({ connecteeAuCentral: true, central: base });
    // Ce que fait la box : compteurs depuis le démarrage, derniers événements, sans adresse.
    expect(etat.stats.connexionsAuCentral).toBeGreaterThanOrEqual(1);
    expect(etat.stats.relevees).toBeGreaterThanOrEqual(1);
    expect(etat.stats.canauxOuverts).toBeGreaterThanOrEqual(1);
    expect(etat.messagesGardes).toBeGreaterThan(0);
    expect(etat.evenements.some((v) => v.texte.includes('connectée au central'))).toBe(true);
    expect(JSON.stringify(etat.evenements)).not.toMatch(/@comet\.mail|@crymios\.mail/);
    expect(html).toContain('Ce que fait cette box');
    expect(html).toContain('Derniers événements');
    expect((await fetch(`http://127.0.0.1:${port}/autre`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })).status).toBe(405);
  });
});

describe('box maison, étape 2 — stockage externe', () => {
  let canal, nomSauvegarde, aJeter;

  it('liste les supports et sauvegarde sur l\'un d\'eux', async () => {
    canal = await ouvrir();
    const e = await canal.requete('stockage:etat');
    expect(e.volumes.map((v) => v.chemin)).toEqual(expect.arrayContaining([volA, volB]));
    // L'indicateur de stockage de l'application : la base occupe de la place, le support en a.
    const esp = await canal.requete('stockage:espace');
    expect(esp.externe).toBe(false);
    expect(esp.courrier).toBeGreaterThan(0);
    expect(esp.total).toBeGreaterThan(esp.libre);
    expect(e.donnees.espace.courrier).toBeGreaterThan(0);
    const s = await canal.requete('stockage:sauvegarder', { volume: volA });
    nomSauvegarde = s.nom;
    expect(readdirSync(join(volA, 'comet-box', 'sauvegardes'))).toContain(nomSauvegarde);
  });

  it('la sauvegarde ne contient rien de lisible sans la clé du propriétaire', async () => {
    const brut = readFileSync(join(volA, 'comet-box', 'sauvegardes', nomSauvegarde));
    expect(brut.includes(Buffer.from('SQLite format 3'))).toBe(false);
    expect(brut.includes(Buffer.from('lea@comet.mail'))).toBe(false);
    expect(brut.includes(Buffer.from('Pour le canal'))).toBe(false);
  });

  it('limite de place : la relève s\'arrête quand elle est atteinte, et reprend quand on l\'enlève', async () => {
    await expect(canal.requete('stockage:limite', { octets: 12345, purgeAuto: false })).resolves.toMatchObject({ limite: 12345, purgeAuto: false });
    await jusqua(async () => (await canal.requete('stockage:espace')).plein === true);
    await expect(canal.requete('stockage:limite', { octets: -5 })).rejects.toThrow(/invalide/);
    await canal.requete('stockage:limite', { octets: null, purgeAuto: false });
    await jusqua(async () => (await canal.requete('stockage:espace')).plein === false);
    expect((await canal.requete('stockage:espace')).limite).toBeNull();
  });

  it('refuse un chemin qui n\'est pas un support proposé', async () => {
    await expect(canal.requete('stockage:sauvegarder', { volume: dossierBox })).rejects.toThrow(/introuvable/);
  });

  it('administration : santé, intégrité et réglages passent par le canal', async () => {
    const sante = await canal.requete('systeme:sante');
    expect(sante.machine.node).toBe(process.version);
    expect(sante.memoire.totale).toBeGreaterThan(0);
    expect(sante.disponibilite.box).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(sante.historiqueTemperature)).toBe(true);
    expect(sante.evenements.length).toBeGreaterThan(0);

    const integrite = await canal.requete('systeme:integrite', { complet: true });
    const parId = Object.fromEntries(integrite.controles.map((c) => [c.id, c]));
    expect(parId.base.ok).toBe(true);
    expect(parId.support).toMatchObject({ ok: true });
    expect(parId.support.mesures.ecritureMoS).toBeGreaterThan(0);
    // Le test précédent a fait échouer une sauvegarde (support refusé) : le contrôle le dit,
    // plutôt que de se fier à la réussite plus ancienne sur volA.
    expect(parId.sauvegarde).toMatchObject({ ok: false, detail: expect.stringMatching(/introuvable/) });
    expect(integrite.resultat).toBe('erreur');
    await canal.requete('stockage:sauvegarder', { volume: volA });
    const apres = await canal.requete('systeme:integrite', {});
    expect(apres.controles.find((c) => c.id === 'sauvegarde')).toMatchObject({ ok: true, detail: expect.stringMatching(/lisible/) });
    expect((await canal.requete('systeme:derniere-integrite')).resultat.faitLe).toBe(apres.faitLe);

    const r = await canal.requete('systeme:reglages');
    expect(r).toMatchObject({ pageLocale: true, sauvegardeHeures: { valeur: 24 }, sauvegardesGardees: { valeur: 7 } });
    await expect(canal.requete('systeme:regler', { sauvegardeHeures: 2 })).rejects.toThrow(/entre 6 et 168/);
    expect(await canal.requete('systeme:regler', { sauvegardeHeures: 12, alerteTemperature: 70, pageLocale: false }))
      .toMatchObject({ pageLocale: false, sauvegardeHeures: { valeur: 12 }, alerteTemperature: { valeur: 70 } });
    // Page masquée : le réseau de la maison ne la voit plus ; le canal, lui, reste ouvert.
    const { adresses } = await canal.requete('reseau');
    const port = new URL(adresses[0]).port;
    expect((await fetch(`http://127.0.0.1:${port}/etat.json`)).status).toBe(404);
    await canal.requete('systeme:regler', { pageLocale: true });
    expect((await fetch(`http://127.0.0.1:${port}/etat.json`)).status).toBe(200);
  });

  it('restaure : la clé est ouverte sur l\'appareil, la box redémarre et retrouve tout', async () => {
    // Un message que SEULE la box détient, jeté après la sauvegarde.
    aJeter = (await canal.http('GET', '/?folder=inbox')).donnees.items[0].itemId;
    expect((await canal.http('DELETE', `/${aJeter}`)).statut).toBe(200);
    expect((await canal.http('GET', '/?folder=inbox')).donnees.items.map((i) => i.itemId)).not.toContain(aJeter);

    const entete = await canal.requete('stockage:entete', { volume: volA, nom: nomSauvegarde });
    const cle = b64(new Uint8Array(await subtle.decrypt({ name: 'RSA-OAEP' }, rsa.privateKey, deB64(entete.cleEnveloppee))));
    // Une mauvaise clé ne touche à rien.
    await expect(canal.requete('stockage:restaurer', { volume: volA, nom: nomSauvegarde, cle: b64(new Uint8Array(32)) })).rejects.toThrow(/rien n'a été modifié/);

    const avant = sortie.length;
    await canal.requete('stockage:restaurer', { volume: volA, nom: nomSauvegarde, cle });
    await jusqua(() => sortie.slice(avant).includes('sauvegarde restaurée'));
    await jusqua(connectee);
    canal = await ouvrir();
    const l = await canal.http('GET', '/?folder=inbox');
    expect(l.donnees.items.map((i) => i.itemId)).toContain(aJeter);
  });

  it('déplace les données sur un support, et redémarre dessus', async () => {
    const avant = sortie.length;
    const r = await canal.requete('stockage:deplacer', { volume: volB });
    expect(r.redemarrage).toBe(true);
    await jusqua(() => sortie.slice(avant).includes('support externe'));
    await jusqua(connectee);
    expect(existsSync(join(volB, 'comet-box', 'donnees', 'box.db'))).toBe(true);
    canal = await ouvrir();
    expect((await canal.requete('stockage:etat')).donnees.externe).toBe(true);
    const esp = await canal.requete('stockage:espace');
    expect(esp.externe).toBe(true);
    expect(esp.courrier).toBeGreaterThan(0); // mesurée sur le support, là où vit maintenant la base
    expect((await canal.http('GET', '/?folder=inbox')).statut).toBe(200);
    canal.fermer();
  });

  it('support débranché : la box refuse de démarrer plutôt que de repartir à vide', async () => {
    await arreterBox();
    const cache = `${volB}-debranche`;
    renameSync(volB, cache);
    try {
      const avant = sortie.length;
      lancerBox();
      const code = await new Promise((ok) => box.once('exit', ok));
      expect(code).toBe(4);
      expect(sortie.slice(avant)).toMatch(/support externe introuvable/);
    } finally {
      renameSync(cache, volB);
    }
    mkdirSync(volB, { recursive: true });
  });
});
