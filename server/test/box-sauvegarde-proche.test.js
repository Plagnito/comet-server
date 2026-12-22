// Box maison, étape 4 : la SAUVEGARDE chez un proche (client/src/invite.js, « Sauvegarde »).
//
// Décision du 22/11 : qui n'a qu'un téléphone garde sa sauvegarde chez un proche, chiffrée pour
// lui seul. Une vraie box (celle de Léa) derrière un vrai central. Sophie reçoit chez Léa ; son
// appareil ouvre une boîte « à garder » chez la box, y dépose une copie chiffrée de ce qu'il
// relève, et confie au central son carnet SCELLÉ pour la clé de son compte. Puis Sophie perd son
// téléphone : un nouvel appareil, connecté au compte, rouvre le carnet, relit la sauvegarde et
// reprend la réception ; l'ancien, s'il revient, apprend qu'il a été remplacé.
//
// Ce que ces tests protègent :
//   • une sauvegarde qui expirerait comme le transit (30 jours), ou qu'une box ancienne aurait
//     ouverte comme une boîte ordinaire sans le dire ;
//   • une copie lisible par la box ou par le central ;
//   • un objet déplacé ou renuméroté par la box qui passerait pour un message ;
//   • deux appareils qui reçoivent en même temps sans le savoir (le courrier se partagerait) ;
//   • un départ qui laisserait la sauvegarde chez le proche.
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
const { signerDescripteur, deposerPour } = await import('../../client/src/depot.js');
const { encoderInvitation } = await import('../../client/src/invitation.js');
const { generateKeyPair, exportPublicKey } = await import('../../client/src/crypto.js');
const invite = await import('../../client/src/invite.js');

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, lea, leaToken, sophieToken, jeton, dossierBox, box, sortie = '';
let identiteLea, identiteSophie, canal, texteInvitation, reference, carnet, descripteur, rsaSophie, clePubliqueSophie;
const telephone = new Map(); // ce que l'ancien appareil de Sophie a gardé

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
async function creerAuCentral(corps) {
  const r = await fetch(`${base}/api/depot/v1/boites`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(sophieToken) }, body: JSON.stringify(corps) });
  if (!r.ok) throw new Error(`central : ${r.status}`);
}
const enveloppe = (id, texte = 'Y2hpZmZyw6k=') => ({
  v: 1, id, enReponseA: null, de: { adresse: 'marc@comet.mail', nom: 'Marc Dubois' }, a: ['sophie@comet.mail'], cc: [],
  envoyeLe: new Date().toISOString(), chiffre: { ciphertext: texte, iv: 'aXY=' }, cles: { 'sophie@comet.mail': 'Y2zDqQ==' },
});
const carnetCentral = (query = '') => request(app).get(`/api/depot/v1/invite/carnet${query}`).set(auth(sophieToken));
const ecrireCarnet = (corps) => request(app).put('/api/depot/v1/invite/carnet').set(auth(sophieToken)).send(corps);
/** Ce qu'une relecture de la sauvegarde rend, par le vrai relais. */
async function relire(c) {
  const vus = new Map();
  const r = await invite.restaurerSauvegarde(c, { garder: async (m) => { if (vus.has(m.id)) return false; vus.set(m.id, m); return true; } });
  return { ...r, vus };
}

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  identiteLea = await identite();
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identiteLea.publicKey, lea.id);
  lea = db.prepare('SELECT * FROM users WHERE id = ?').get(lea.id);
  leaToken = signToken(lea);
  sophieToken = signToken(db.prepare("SELECT * FROM users WHERE email = 'sophie@comet.mail'").get());
  identiteSophie = await identite();
  rsaSophie = await generateKeyPair();
  clePubliqueSophie = await exportPublicKey(rsaSophie);

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box4s-'));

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
  await canal.requete('relais:ouvrir', { ouvertA: 'invites' });
  const r = await canal.requete('invitation:creer', { nom: 'Sophie', quota: 5 * 1024 * 1024, boitesMax: 5 });
  texteInvitation = encoderInvitation(r.invitation);
  reference = r.reference;

  carnet = await invite.nouveauCarnet({ texte: texteInvitation, moi: 'sophie@comet.mail' });
  await invite.essayerInvitation(carnet);
  const b = await invite.boitesPour(carnet, 'marc@comet.mail', { central: base, creerAuCentral });
  carnet = b.carnet;
  descripteur = await signerDescripteur({ identite: identiteSophie, ...b.descripteur });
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

describe('box maison, étape 4 — la sauvegarde chez un proche', () => {
  it('une box qui ne connaît pas la sauvegarde : la boîte ouverte est refermée, et on le dit', async () => {
    // Une box ancienne ignore `garde` et répond comme pour une boîte de transit (sans `garde: true`).
    const ancienne = async (url, o) => {
      const r = await fetch(url, o);
      if (o?.method !== 'POST' || !url.endsWith('/boites')) return r;
      const corps = await r.json();
      delete corps.garde;
      return new Response(JSON.stringify(corps), { status: r.status, headers: { 'Content-Type': 'application/json' } });
    };
    const avant = (await canal.requete('relais:etat', {})).invitations[0].boites;
    const e = await invite.ouvrirSauvegarde(carnet, { fetchImpl: ancienne }).catch((x) => x);
    expect(e).toBeInstanceOf(invite.ErreurInvite);
    expect(e.message).toMatch(/mise à jour/);
    expect((await canal.requete('relais:etat', {})).invitations[0].boites).toBe(avant);
  });

  it('ouvrir la sauvegarde ; Marc écrit, Sophie relève puis sauvegarde ; le propriétaire en voit le poids, pas le contenu', async () => {
    carnet = await invite.ouvrirSauvegarde(carnet);
    expect(carnet.sauvegarde.cle).toMatch(/^[0-9a-f]{64}$/);
    expect(await invite.ouvrirSauvegarde(carnet)).toBe(carnet); // déjà ouverte : rien de neuf
    // Une seconde, pour la même invitation : refusée (409).
    const second = await invite.ouvrirSauvegarde({ ...carnet, sauvegarde: undefined }).catch((x) => x);
    expect(second.statut).toBe(409);

    for (const id of ['comet:un@comet.mail', 'comet:deux@comet.mail']) {
      expect((await deposerPour({ descripteur, enveloppe: enveloppe(id) })).ok).toBe(true);
    }
    // Chaque message arrive en deux copies (box et secours) : le rangement les reconnaît à leur id.
    const r = await invite.relever(carnet, { central: base, garder: async (m) => { if (telephone.has(m.id)) return false; telephone.set(m.id, { ...m, lu: true }); return true; } });
    expect(r.nouveaux).toBe(2);

    const s = await invite.sauvegarder(carnet, [...telephone.values()]);
    expect(s).toEqual({ sauves: ['comet:un@comet.mail', 'comet:deux@comet.mail'], tropGros: [], statut: null });
    // Un second passage ne double rien (même numéro, même contenu : dépôt idempotent).
    expect((await invite.sauvegarder(carnet, [...telephone.values()])).sauves).toHaveLength(2);

    const inv = (await canal.requete('relais:etat', {})).invitations.find((i) => i.reference === reference);
    expect(inv.sauvegarde).toBeGreaterThan(0);

    // Ce que la box garde : ni l'expéditeur, ni l'identifiant, ni le contenu chiffré tel que reçu.
    const brut = (await (await fetch(`${carnet.relais}/boites/${carnet.sauvegarde.boite}/objets?limite=10`, {
      headers: { Authorization: `Lecture ${carnet.sauvegarde.secrets.lecture}` },
    })).json()).objets;
    expect(brut).toHaveLength(2);
    const vu = Buffer.from(brut.map((o) => o.chiffre).join(''), 'base64').toString('latin1');
    for (const x of ['marc@comet.mail', 'comet:un', 'Y2hpZmZyw6k=', 'Marc Dubois']) expect(vu).not.toContain(x);
    // L'état « lu » de l'appareil n'y est pas.
    const relu = await relire(carnet);
    expect(relu.vus.get('comet:un@comet.mail').lu).toBeUndefined();
    expect(relu.vus.get('comet:un@comet.mail')).toEqual(invite.formeSauvegardee(telephone.get('comet:un@comet.mail')));
  });

  it('un objet que la box déplacerait ou renumérote ne passe pas pour un message', async () => {
    const s = carnet.sauvegarde;
    const vrai = await invite.scellerPourSauvegarde(s, telephone.get('comet:un@comet.mail'));
    expect(await invite.ouvrirDeSauvegarde(s, vrai)).toMatchObject({ id: 'comet:un@comet.mail' });
    expect(await invite.ouvrirDeSauvegarde(s, { ...vrai, objet: 'ab'.repeat(16) })).toBeNull();
    expect(await invite.ouvrirDeSauvegarde({ ...s, boite: 'cd'.repeat(32) }, vrai)).toBeNull();
    expect(await invite.ouvrirDeSauvegarde({ ...s, cle: 'ef'.repeat(32) }, vrai)).toBeNull();
    // Un objet valide, mais déposé sous le numéro d'un autre message : écarté aussi.
    const autre = await invite.scellerPourSauvegarde(s, { ...telephone.get('comet:un@comet.mail'), id: 'comet:faux@comet.mail' });
    expect(await invite.ouvrirDeSauvegarde(s, { ...autre, objet: vrai.objet })).toBeNull();
  });

  it('le carnet confié au central est scellé pour le compte : le serveur ne lit ni code, ni clé, ni droits', async () => {
    const appareil = 'a1'.repeat(16);
    const scelle = await invite.scellerCarnet(carnet, clePubliqueSophie);
    expect((await ecrireCarnet({ scelle, appareil })).status).toBe(200);
    const ligne = db.prepare('SELECT scelle FROM depot_invites_carnets').get().scelle;
    for (const x of [carnet.code, carnet.cle.secret, carnet.sauvegarde.cle, carnet.sauvegarde.secrets.lecture, 'marc@comet.mail', carnet.relais]) {
      expect(ligne).not.toContain(x);
    }
    expect((await carnetCentral('?entete=1')).body).toEqual({ appareil, majLe: expect.any(String) });
    // Une autre clé de compte ne l'ouvre pas ; un autre compte non plus.
    const autre = await generateKeyPair();
    await expect(invite.ouvrirCarnet(scelle, autre.privateKey, 'sophie@comet.mail')).rejects.toThrow();
    await expect(invite.ouvrirCarnet(scelle, rsaSophie.privateKey, 'lea@comet.mail')).rejects.toThrow('pas celui de ce compte');
    expect(await invite.ouvrirCarnet(scelle, rsaSophie.privateKey, 'Sophie@comet.mail')).toEqual(carnet);
    // Formes refusées, et sans session rien du tout.
    expect((await ecrireCarnet({ scelle, appareil: 'court' })).status).toBe(400);
    expect((await ecrireCarnet({ scelle: { ciphertext: 'x' }, appareil })).status).toBe(400);
    expect((await request(app).get('/api/depot/v1/invite/carnet')).status).toBe(401);
    expect((await request(app).get('/api/depot/v1/invite/carnet').set(auth(leaToken))).status).toBe(404);
  });

  it('téléphone perdu : un nouvel appareil rouvre le carnet, relit la sauvegarde, reprend ; l’ancien apprend qu’il est remplacé', async () => {
    const ancien = 'a1'.repeat(16);
    const nouveau = 'b2'.repeat(16);
    // Le nouvel appareil ne sait rien, sauf se connecter au compte.
    const r = await carnetCentral();
    expect(r.status).toBe(200);
    const repris = await invite.ouvrirCarnet(r.body.scelle, rsaSophie.privateKey, 'sophie@comet.mail');
    // Écrire sans dire « reprendre » : refusé, le carnet est à un autre appareil.
    expect((await ecrireCarnet({ scelle: r.body.scelle, appareil: nouveau })).status).toBe(409);
    expect((await ecrireCarnet({ scelle: r.body.scelle, appareil: nouveau, reprendre: true })).status).toBe(200);

    const relu = await relire(repris);
    expect(relu).toMatchObject({ restaures: 2, ecartes: 0, statut: null });
    expect([...relu.vus.keys()].sort()).toEqual(['comet:deux@comet.mail', 'comet:un@comet.mail']);

    // La réception continue sur le nouvel appareil : même clé, mêmes boîtes, Marc n'a rien à refaire.
    expect((await deposerPour({ descripteur, enveloppe: enveloppe('comet:trois@comet.mail') })).ok).toBe(true);
    const nouveaux = new Map();
    expect((await invite.relever(repris, { central: base, garder: async (m) => { if (nouveaux.has(m.id)) return false; nouveaux.set(m.id, m); return true; } })).nouveaux).toBe(1);
    expect(nouveaux.has('comet:trois@comet.mail')).toBe(true);

    // L'ancien appareil revient : sa prochaine écriture est refusée, il sait qu'il ne reçoit plus.
    const ent = (await carnetCentral('?entete=1')).body;
    expect(ent.appareil).toBe(nouveau);
    expect(ent.appareil).not.toBe(ancien);
    expect((await ecrireCarnet({ scelle: await invite.scellerCarnet(carnet, clePubliqueSophie), appareil: ancien })).status).toBe(409);
    expect((await request(app).post('/api/depot/v1/invite/carnet/oublier').set(auth(sophieToken)).send({ appareil: ancien })).status).toBe(409);
  });

  it('effacer un message sur l’appareil le retire de la sauvegarde', async () => {
    const e = await invite.effacerDeSauvegarde(carnet, ['comet:un@comet.mail']);
    expect(e).toEqual({ effaces: ['comet:un@comet.mail'], statut: null });
    expect([...(await relire(carnet)).vus.keys()]).toEqual(['comet:deux@comet.mail']);
  });

  it('un message trop gros pour un objet de dépôt n’est pas sauvegardé, et le passage continue', async () => {
    const gros = { ...telephone.get('comet:deux@comet.mail'), id: 'comet:gros@comet.mail', chiffre: { ciphertext: 'A'.repeat(1_100_000), iv: 'aXY=' } };
    const petit = { ...telephone.get('comet:deux@comet.mail'), id: 'comet:petit@comet.mail' };
    expect(await invite.sauvegarder(carnet, [gros, petit])).toEqual({ sauves: ['comet:petit@comet.mail'], tropGros: ['comet:gros@comet.mail'], statut: null });
  });

  it('partir : la sauvegarde est fermée avec le reste, rien ne reste chez le proche', async () => {
    const s = carnet.sauvegarde;
    await invite.fermerTout(carnet, { central: base });
    const lu = await fetch(`${carnet.relais}/boites/${s.boite}/objets`, { headers: { Authorization: `Lecture ${s.secrets.lecture}` } });
    expect(lu.status).toBe(404);
    const inv = (await canal.requete('relais:etat', {})).invitations.find((i) => i.reference === reference);
    expect(inv.sauvegarde).toBeNull();
    // Le carnet du central s'oublie par l'appareil qui le détient.
    expect((await request(app).post('/api/depot/v1/invite/carnet/oublier').set(auth(sophieToken)).send({ appareil: 'b2'.repeat(16) })).body).toEqual({ oublie: true });
    expect((await carnetCentral()).status).toBe(404);
  });
});
