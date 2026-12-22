// Box maison, étape 4 : l'APPAREIL de l'invité (client/src/invite.js) sur le vrai trajet.
//
// Une vraie box (celle de Léa) derrière un vrai central. Sophie n'a pas de box : elle accepte
// l'invitation de Léa, ouvre ses boîtes chez la box de Léa (et une de secours au central), donne
// à Marc un descripteur signé qui porte SA clé ; Marc dépose ; l'appareil de Sophie relève,
// ouvre, garde, puis efface. Ni la box ni le central ne peuvent lire ce qu'ils gardent.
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
const { signerDescripteur, verifierDescripteur, deposerPour } = await import('../../client/src/depot.js');
const { encoderInvitation } = await import('../../client/src/invitation.js');
const invite = await import('../../client/src/invite.js');

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, lea, leaToken, sophieToken, jeton, dossierBox, box, sortie = '';
let identiteLea, identiteSophie, canal, texteInvitation, relaisInvitation, carnet, descripteur;
const gardes = new Map();
const garder = async (m) => { if (gardes.has(m.id)) return false; gardes.set(m.id, m); return true; };

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortie}`);
    await attendre(100);
  }
}
const etat = async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box;
async function identite() {
  const k = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return { privee: k.privateKey, publicKey: b64(new Uint8Array(await subtle.exportKey('spki', k.publicKey))) };
}
/** La boîte de secours de Sophie, ouverte au central avec SA session (anti-abus). */
async function creerAuCentral(corps) {
  const r = await fetch(`${base}/api/depot/v1/boites`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(sophieToken) }, body: JSON.stringify(corps) });
  if (!r.ok) throw new Error(`central : ${r.status}`);
}
const enveloppe = (id, de = 'marc@comet.mail') => ({
  v: 1, id, enReponseA: null, de: { adresse: de, nom: 'Marc Dubois' }, a: ['sophie@comet.mail'], cc: [],
  envoyeLe: new Date().toISOString(), chiffre: { ciphertext: 'Y2hpZmZyw6k=', iv: 'aXY=' }, cles: { 'sophie@comet.mail': 'Y2zDqQ==' },
});
const objetsAuCentral = () => db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE boite = ?').get(carnet.correspondants['marc@comet.mail'].centrale.boite).n;

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  identiteLea = await identite();
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identiteLea.publicKey, lea.id);
  lea = db.prepare('SELECT * FROM users WHERE id = ?').get(lea.id);
  leaToken = signToken(lea);
  sophieToken = signToken(db.prepare("SELECT * FROM users WHERE email = 'sophie@comet.mail'").get());
  identiteSophie = await identite();

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box4a-'));

  jeton = (await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Box de Léa' })).body.jeton;
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jeton, COMET_BOX_DATA: dossierBox,
      COMET_BOX_RELEVE_MS: '500', COMET_BOX_PORT_LOCAL: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
  await jusqua(async () => (await etat())?.connectee && (await etat())?.cleCanal);
  await jusqua(() => sortie.includes('code de vérification'));
  canal = await ouvrirCanalBox({
    cleBoxAttendue: (await etat()).cleCanal, identite: identiteLea,
    transport: { url: `${base.replace(/^http/, 'ws')}/api/box/canal`, token: leaToken },
  });
  const r = await canal.requete('invitation:creer', { nom: 'Sophie', quota: 5 * 1024 * 1024, boitesMax: 5 });
  texteInvitation = encoderInvitation(r.invitation);
  relaisInvitation = r.invitation.relais;
});

afterAll(async () => {
  if (process.env.SORTIE_BOX) console.log(sortie);
  try { canal?.fermer(); } catch { /* */ }
  if (box && box.exitCode === null && box.signalCode === null) {
    const fini = new Promise((r) => box.once('exit', r));
    box.kill();
    await fini;
  }
  wss?.close();
  serveur.closeAllConnections?.();
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('box maison, étape 4 — l’appareil de l’invité', () => {
  it('le texte d’invitation donne un carnet ; l’essai refuse tant que la box est fermée aux invités', async () => {
    // L'application ne montre « recevoir chez un proche » que si le dépôt existe sur ce serveur.
    expect((await request(app).get('/api/depot/v1/etat')).body).toEqual({ actif: true });
    await expect(invite.nouveauCarnet({ texte: 'n’importe quoi', moi: 'sophie@comet.mail' })).rejects.toThrow('Ce n’est pas une invitation Crymios.');
    carnet = await invite.nouveauCarnet({ texte: texteInvitation, moi: 'Sophie@Comet.mail' });
    expect(carnet).toMatchObject({ v: 1, moi: 'sophie@comet.mail', correspondants: {} });
    expect(carnet.cle.secret).toMatch(/^[0-9a-f]{64}$/);

    // Léa n'a pas encore ouvert sa box aux invités : le même 404 qu'un code faux.
    const e = await invite.essayerInvitation(carnet).catch((x) => x);
    expect(e).toBeInstanceOf(invite.ErreurInvite);
    expect(e.statut).toBe(404);

    await canal.requete('relais:ouvrir', { ouvertA: 'invites' });
    await invite.essayerInvitation(carnet);
    // L'essai referme sa boîte : rien ne reste ouvert au nom de l'invitation.
    expect((await canal.requete('relais:etat', {})).invitations[0].boites).toBe(0);
    const faux = { ...carnet, code: 'ab'.repeat(32) };
    expect((await invite.essayerInvitation(faux).catch((x) => x)).statut).toBe(404);
  });

  it('écrire à Marc ouvre ses deux boîtes ; le descripteur porte la clé de Sophie, pas celle de la box', async () => {
    const r = await invite.boitesPour(carnet, 'Marc@comet.mail', { central: base, creerAuCentral });
    carnet = r.carnet;
    const c = carnet.correspondants['marc@comet.mail'];
    expect(r.descripteur.cle).toBe(carnet.cle.publique);
    expect(r.descripteur.depots).toEqual([
      { relais: relaisInvitation, boite: c.locale.boite, depot: c.locale.secrets.depot },
      { relais: `${base}/api/depot/v1`, boite: c.centrale.boite, depot: c.centrale.secrets.depot },
    ]);
    // La boîte « chez la box » vit chez la box ; celle de secours au central.
    expect(db.prepare('SELECT 1 FROM depot_boites WHERE boite = ?').get(c.locale.boite)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM depot_boites WHERE boite = ?').get(c.centrale.boite)).toBeTruthy();
    expect((await canal.requete('relais:etat', {})).invitations[0].boites).toBe(1);

    // Une seconde fois : les mêmes boîtes, rien de neuf.
    const r2 = await invite.boitesPour(carnet, 'marc@comet.mail', { central: base, creerAuCentral: () => { throw new Error('ne doit pas être appelé'); } });
    expect(r2.descripteur).toEqual(r.descripteur);

    descripteur = await signerDescripteur({ identite: identiteSophie, ...r.descripteur });
    expect(await verifierDescripteur(descripteur, { identitePublique: identiteSophie.publicKey, moi: 'marc@comet.mail' })).toEqual({ ok: true });
  });

  it('central qui refuse la boîte de secours : celle chez la box est refermée, rien à moitié', async () => {
    const avant = (await canal.requete('relais:etat', {})).invitations[0].boites;
    await expect(invite.boitesPour(carnet, 'paul@comet.mail', { central: base, creerAuCentral: async () => { throw new Error('refus'); } })).rejects.toThrow('refus');
    expect((await canal.requete('relais:etat', {})).invitations[0].boites).toBe(avant);
    expect(carnet.correspondants['paul@comet.mail']).toBeUndefined();
  });

  it('Marc dépose ; Sophie relève une fois, garde, puis vide la box ET le secours', async () => {
    const dep = await deposerPour({ descripteur, enveloppe: enveloppe('comet:un@comet.mail') });
    expect(dep.ok).toBe(true);
    expect(dep.resultats.map((x) => x.statut)).toEqual([200, 200]);
    expect(objetsAuCentral()).toBe(1);

    // Ranger échoue (stockage plein…) : la relève s'arrête et n'efface rien.
    await expect(invite.relever(carnet, { central: base, garder: async () => { throw new Error('disque plein'); } })).rejects.toThrow('disque plein');
    expect(objetsAuCentral()).toBe(1);

    const r = await invite.relever(carnet, { central: base, garder });
    expect(r).toEqual({ nouveaux: 1, ecartes: 0, erreurs: [] });
    const m = gardes.get('comet:un@comet.mail');
    expect(m).toMatchObject({
      de: { adresse: 'marc@comet.mail', nom: 'Marc Dubois' }, a: ['sophie@comet.mail'], cc: [],
      chiffre: { ciphertext: 'Y2hpZmZyw6k=', iv: 'aXY=' }, cleMessage: 'Y2zDqQ==',
    });
    expect(m.recuLe).toBeTruthy();
    expect(objetsAuCentral()).toBe(0);
    expect(await invite.relever(carnet, { central: base, garder })).toEqual({ nouveaux: 0, ecartes: 0, erreurs: [] });
  });

  it('le serveur ne garde pas de seconde copie tant que l’appareil de Sophie se signale (7 jours)', async () => {
    const marc = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
    const sophie = db.prepare("SELECT * FROM users WHERE email = 'sophie@comet.mail'").get();
    const envoi = () => request(app).post('/api/mail').set(auth(signToken(marc))).send({
      encrypted: true, to: ['sophie@comet.mail'], cc: [], ciphertext: 'Q0lQSEVS', iv: 'SVY=',
      keys: { 'sophie@comet.mail': 'CLE', 'marc@comet.mail': 'CLE' }, deposes: ['sophie@comet.mail'],
    });
    const copie = (r) => !!db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(r.body.message.id, sophie.id);

    // Pas encore signalé : rien ne dit au serveur que quelqu'un relèvera ; il garde sa copie.
    expect(copie(await envoi())).toBe(true);
    expect((await request(app).post('/api/depot/v1/invite').set(auth(sophieToken)).send({ actif: true })).body).toEqual({ actif: true });
    const r = await envoi();
    expect(copie(r)).toBe(false);
    expect(db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(r.body.message.id, sophie.id)).toBeUndefined();
    // Muet depuis plus de 7 jours : le serveur recommence à garder une copie.
    db.prepare("UPDATE depot_invites SET vu_a = datetime('now', '-8 days') WHERE user_id = ?").run(sophie.id);
    expect(copie(await envoi())).toBe(true);
    // Parti : de même.
    await request(app).post('/api/depot/v1/invite').set(auth(sophieToken)).send({ actif: true });
    await request(app).post('/api/depot/v1/invite').set(auth(sophieToken)).send({ actif: false });
    expect(copie(await envoi())).toBe(true);
    expect((await request(app).post('/api/depot/v1/invite').send({ actif: true })).status).toBe(401);
  });

  it('une enveloppe qui se dit d’un autre que le titulaire du droit est écartée, et effacée', async () => {
    await deposerPour({ descripteur, enveloppe: enveloppe('comet:menteur@comet.mail', 'lea@comet.mail') });
    const r = await invite.relever(carnet, { central: base, garder });
    expect(r).toEqual({ nouveaux: 0, ecartes: 2, erreurs: [] });
    expect(gardes.has('comet:menteur@comet.mail')).toBe(false);
    expect(objetsAuCentral()).toBe(0);
  });

  it('box éteinte : Marc dépose quand même au secours, Sophie y relève et sait que la box ne répond pas', async () => {
    const fini = new Promise((r) => box.once('exit', r));
    box.kill();
    await fini;
    await jusqua(async () => !(await etat())?.connectee);

    const dep = await deposerPour({ descripteur, enveloppe: enveloppe('comet:deux@comet.mail') });
    expect(dep.resultats.map((x) => x.statut)).toEqual([503, 200]);
    expect(dep.ok).toBe(true);

    const r = await invite.relever(carnet, { central: base, garder });
    expect(r.nouveaux).toBe(1);
    expect(r.erreurs).toEqual([{ adresse: 'marc@comet.mail', ou: 'box', statut: 503 }]);
    expect(gardes.has('comet:deux@comet.mail')).toBe(true);
  });

  it('partir : les boîtes sont fermées ; un dépôt de Marc échoue partout et repartira par le serveur', async () => {
    const r = await invite.fermerTout(carnet, { central: base });
    expect(r.fermees).toBe(1); // la box est éteinte : seul le secours a pu être fermé
    expect(db.prepare('SELECT revoquee FROM depot_boites WHERE boite = ?').get(carnet.correspondants['marc@comet.mail'].centrale.boite).revoquee).toBe(1);
    const dep = await deposerPour({ descripteur, enveloppe: enveloppe('comet:trois@comet.mail') });
    expect(dep.ok).toBe(false);
  });
});
