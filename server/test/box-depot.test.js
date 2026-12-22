// Box maison, étape 3, livraison 2 : le dépôt opaque CÂBLÉ entre un expéditeur et la box.
//
// Une VRAIE box (box/index.js, son processus, sa base) contre un vrai central, avec le VRAI
// code de l'appareil (client/src/depot.js, hpke.js, canalbox.js) :
//   1. l'appareil du destinataire demande à SA box, par le canal chiffré, une paire de
//      boîtes pour un correspondant (l'une chez la box, l'autre au central en secours) ;
//   2. il signe le descripteur avec son identité ; le correspondant le vérifie ;
//   3. le correspondant scelle son message pour la clé de la box et dépose aux deux relais ;
//   4. la box l'écrit UNE fois dans sa base, et fait effacer la copie de secours.
//
// Ce que ces tests protègent :
//   • un central qui garderait le message, ou qui pourrait le lire (enveloppe scellée) ;
//   • un doublon (deux relais, un rejeu) ;
//   • un détenteur de droit qui écrirait au nom d'un autre ;
//   • une box éteinte qui ferait perdre le message ;
//   • un numéro local qui heurterait un numéro du central.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.hoisted(() => { process.env.COMET_DEPOT_OPAQUE = '1'; });

const request = (await import('supertest')).default;
const { app } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const { attachWebSocket } = await import('../src/ws.js');
const { b64 } = await import('../../client/src/noise.js');
const { ouvrirCanalBox } = await import('../../client/src/canalbox.js');
const { signerDescripteur, verifierDescripteur, deposerPour, nouvelObjet } = await import('../../client/src/depot.js');

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, lea, marc, leaToken, jeton, dossierBox, box, sortie = '';
let identite, cleCanal, canal, descripteur;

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
      COMET_BOX_RELEVE_MS: '500', COMET_BOX_PORT_LOCAL: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
}
async function arreterBox() {
  if (!box || box.exitCode !== null) return;
  const fini = new Promise((r) => box.once('exit', r));
  box.kill();
  await fini;
}
const etat = async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box;
const ouvrir = () => ouvrirCanalBox({
  cleBoxAttendue: cleCanal, identite,
  transport: { url: `${base.replace(/^http/, 'ws')}/api/box/canal`, token: leaToken },
});

/** Ce que l'appareil de Marc met dans l'enveloppe (forme d'une livraison fédérée). */
const enveloppe = (o = {}) => ({
  v: 1, id: `comet:${randomUUID()}@comet.mail`, enReponseA: null,
  de: { adresse: 'marc@comet.mail', nom: 'Marc', cle: 'CLE-RSA-MARC' },
  a: ['lea@comet.mail'], cc: [], envoyeLe: new Date().toISOString(),
  chiffre: { ciphertext: b64(new TextEncoder().encode(`chiffré ${randomUUID()}`)), iv: 'SVYtVEVTVA==' },
  cles: { 'lea@comet.mail': 'CLE-MESSAGE-POUR-LEA' },
  ...o,
});

const boiteDeLea = async () => {
  const r = await canal.http('GET', '/?folder=inbox');
  expect(r.statut).toBe(200);
  return r.donnees.items || r.donnees;
};
const trouver = async (ciphertext) => (await boiteDeLea()).filter((i) => i.ciphertext === ciphertext);
const objetsAuCentral = () => db.prepare('SELECT COUNT(*) AS n FROM depot_objets').get().n;

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  marc = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
  const k = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  identite = { privee: k.privateKey, publicKey: b64(new Uint8Array(await subtle.exportKey('spki', k.publicKey))) };
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identite.publicKey, lea.id);
  lea = db.prepare('SELECT * FROM users WHERE id = ?').get(lea.id);
  leaToken = signToken(lea);

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box3-'));

  jeton = (await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Box dépôt' })).body.jeton;
  lancerBox();
  await jusqua(async () => (await etat())?.connectee && (await etat())?.cleCanal);
  cleCanal = (await etat()).cleCanal;
  await jusqua(() => sortie.includes('code de vérification'));
  canal = await ouvrir();
});

afterAll(async () => {
  if (process.env.SORTIE_BOX) console.log(sortie);
  try { canal?.fermer(); } catch { /* */ }
  await arreterBox();
  wss?.close();
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('box maison, étape 3 (L2) — préparer et signer', () => {
  it('la box prépare UNE paire de boîtes par correspondant : chez elle et au central', async () => {
    const r = await canal.requete('depot:preparer', { pour: 'Marc@comet.mail' });
    expect(r.ok).toBe(true);
    expect(r.pour).toBe('marc@comet.mail');
    expect(r.cle).toBe(cleCanal); // c'est pour la clé de la box que l'expéditeur scellera
    expect(r.depots).toHaveLength(2);
    expect(r.depots[0].relais).toMatch(new RegExp(`^${base}/api/box/relais/[0-9a-f]{32}/depot/v1$`));
    expect(r.depots[1].relais).toBe(`${base}/api/depot/v1`);
    // Le central connaît la boîte de secours par les empreintes seulement.
    const b = db.prepare('SELECT * FROM depot_boites WHERE boite = ?').get(r.depots[1].boite);
    expect(b).toBeTruthy();
    expect(JSON.stringify(b)).not.toContain(r.depots[1].depot);
    // La boîte chez la box n'existe pas au central.
    expect(db.prepare('SELECT 1 FROM depot_boites WHERE boite = ?').get(r.depots[0].boite)).toBeUndefined();

    const encore = await canal.requete('depot:preparer', { pour: 'marc@comet.mail' });
    expect(encore.depots).toEqual(r.depots); // pas une nouvelle paire à chaque demande
    const autre = await canal.requete('depot:preparer', { pour: 'sophie@comet.mail' });
    expect(autre.depots[0].boite).not.toBe(r.depots[0].boite);
    expect(autre.depots[1].boite).not.toBe(r.depots[1].boite);

    // L'appareil de Léa signe ; celui de Marc vérifie avec l'identité de Léa qu'il connaît.
    descripteur = await signerDescripteur({ identite, pour: r.pour, cle: r.cle, depots: r.depots });
    expect(await verifierDescripteur(descripteur, { identitePublique: identite.publicKey, moi: 'marc@comet.mail' })).toEqual({ ok: true });
  });
});

describe('box maison, étape 3 (L2) — déposer et recevoir', () => {
  it('le message arrive UNE fois chez la box ; le central n\'en garde rien', async () => {
    const env = enveloppe();
    const d = await deposerPour({ descripteur, enveloppe: env });
    expect(d.ok).toBe(true);
    expect(d.resultats.map((x) => x.statut)).toEqual([200, 200]);

    await jusqua(async () => (await trouver(env.chiffre.ciphertext)).length === 1 && objetsAuCentral() === 0);
    await attendre(1200); // deux relèves de plus : la copie de secours ne fait pas de doublon
    const recus = await trouver(env.chiffre.ciphertext);
    expect(recus).toHaveLength(1);
    expect(recus[0].itemId).toBeGreaterThanOrEqual(2 ** 50); // numéro local, hors de ceux du central
    expect(recus[0].encKey).toBe('CLE-MESSAGE-POUR-LEA');

    // Le central : ni message, ni objet en attente, ni trace du contenu.
    expect(db.prepare('SELECT 1 FROM messages WHERE ciphertext = ?').get(env.chiffre.ciphertext)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM messages WHERE ext_message_id = ?').get(env.id)).toBeUndefined();
    expect(objetsAuCentral()).toBe(0);

    // Le message se lit chez la box, avec son expéditeur.
    const lu = await canal.http('GET', `/${recus[0].itemId}`);
    expect(lu.statut).toBe(200);
    expect(lu.donnees.item.ciphertext).toBe(env.chiffre.ciphertext);
    expect(lu.donnees.item.from.email).toBe('marc@comet.mail');
    expect(lu.donnees.item.federe).toEqual({ a: ['lea@comet.mail'], cc: [] });
  });

  it('ce que voit un relais : des octets, sans adresse ni clé de message', async () => {
    const env = enveloppe();
    const capture = [];
    const espion = (url, o) => { capture.push(o.body); return fetch(url, o); };
    await deposerPour({ descripteur, enveloppe: env, fetchImpl: espion });
    expect(capture).toHaveLength(2);
    for (const corps of capture) {
      const brut = Buffer.from(JSON.parse(corps).chiffre, 'base64').toString('latin1');
      for (const secret of ['marc@comet.mail', 'lea@comet.mail', 'CLE-MESSAGE-POUR-LEA', env.chiffre.ciphertext, env.id]) {
        expect(brut).not.toContain(secret);
      }
    }
    // Deux scellements différents (une clé éphémère chacun) : les deux copies ne se recoupent pas.
    expect(JSON.parse(capture[0]).chiffre).not.toBe(JSON.parse(capture[1]).chiffre);
    await jusqua(async () => (await trouver(env.chiffre.ciphertext)).length === 1);
  });

  it('un rejeu (même objet, déposé à nouveau) ne crée rien', async () => {
    const env = enveloppe();
    const objet = nouvelObjet();
    await deposerPour({ descripteur, enveloppe: env, objet });
    await jusqua(async () => (await trouver(env.chiffre.ciphertext)).length === 1 && objetsAuCentral() === 0);
    // Un nouveau scellement du même message sous le même numéro : la tombe du relais le refuse.
    const r = await deposerPour({ descripteur, enveloppe: env, objet });
    expect(r.resultats.map((x) => x.statut)).toEqual([409, 409]);
    // Sous un numéro neuf : accepté par les relais, mais la box reconnaît le message.
    await deposerPour({ descripteur, enveloppe: env });
    await jusqua(() => objetsAuCentral() === 0);
    await attendre(800);
    expect(await trouver(env.chiffre.ciphertext)).toHaveLength(1);
  });

  it('le droit de Marc ne permet pas d\'écrire au nom de Sophie', async () => {
    const env = enveloppe({ de: { adresse: 'sophie@comet.mail', nom: 'Sophie', cle: 'X' } });
    await deposerPour({ descripteur, enveloppe: env });
    await jusqua(() => objetsAuCentral() === 0 && sortie.includes('il se dit de sophie@comet.mail'));
    expect(await trouver(env.chiffre.ciphertext)).toHaveLength(0);
  });

  it('un objet qui n\'est pas scellé pour la box est écarté (et effacé)', async () => {
    const x = descripteur.depots[1];
    const r = await fetch(`${x.relais}/boites/${x.boite}/objets`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Depot ${x.depot}` },
      body: JSON.stringify({ objet: nouvelObjet(), chiffre: b64(new Uint8Array(80).fill(3)) }),
    });
    expect(r.status).toBe(200);
    await jusqua(() => objetsAuCentral() === 0 && sortie.includes('dépôt illisible'));
  });

  it('sans le bon droit, le relais de la box répond comme le central : introuvable', async () => {
    const [chezBox, central] = descripteur.depots;
    const faux = 'ab'.repeat(32);
    for (const x of [chezBox, central]) {
      const r = await fetch(`${x.relais}/boites/${x.boite}/objets`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Depot ${faux}` },
        body: JSON.stringify({ objet: nouvelObjet(), chiffre: 'AAAA' }),
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'Introuvable.' });
    }
    const inconnu = await fetch(`${base}/api/box/relais/${'0'.repeat(32)}/depot/v1/boites/${chezBox.boite}/objets`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Depot ${chezBox.depot}` },
      body: JSON.stringify({ objet: nouvelObjet(), chiffre: 'AAAA' }),
    });
    expect(inconnu.status).toBe(410); // relais qui ne mène à aucune box : fermé
  });
});

describe('box maison, étape 3 (L2) — box éteinte, puis correspondant connu du central', () => {
  it('box éteinte : le secours garde le message, la box le reprend au retour', async () => {
    canal.fermer();
    await arreterBox();
    await jusqua(async () => !(await etat())?.connectee);
    const env = enveloppe();
    const d = await deposerPour({ descripteur, enveloppe: env });
    expect(d.resultats.map((x) => x.statut)).toEqual([503, 200]); // la box ne répond pas ; le central, si
    expect(d.ok).toBe(true);
    expect(objetsAuCentral()).toBe(1);

    lancerBox();
    await jusqua(async () => (await etat())?.connectee);
    canal = await ouvrir();
    await jusqua(async () => (await trouver(env.chiffre.ciphertext)).length === 1 && objetsAuCentral() === 0);
  });

  it('un correspondant d\'abord connu par dépôt garde ses messages quand le central le transmet', async () => {
    // La box a créé Marc sous un numéro local. Un message ordinaire de Marc, passé par le
    // central, apporte son vrai numéro : le message déposé doit toujours dire « de Marc ».
    const premier = (await boiteDeLea()).find((i) => i.itemId >= 2 ** 50);
    const m = db.prepare(`INSERT INTO messages (sender_id, thread_id, subject, body, is_sent, sent_at)
      VALUES (?, ?, 'Par le central', 'corps', 1, datetime('now'))`).run(marc.id, randomUUID());
    db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(m.lastInsertRowid, lea.id);
    db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(lea.id, m.lastInsertRowid);
    await jusqua(async () => (await boiteDeLea()).some((i) => i.subject === 'Par le central'));
    const lu = await canal.http('GET', `/${premier.itemId}`);
    expect(lu.statut).toBe(200);
    expect(lu.donnees.item.from.email).toBe('marc@comet.mail');
    expect(lu.donnees.item.from.id ?? marc.id).toBe(marc.id);
  });
});
