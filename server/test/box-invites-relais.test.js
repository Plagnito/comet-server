// Box maison, étape 4 : le relais « mes invités » sur le VRAI trajet.
//
// Une vraie box (box/index.js, son processus, sa base) derrière un vrai central. Léa a la box ;
// Sam n'a qu'un téléphone. Léa l'invite par le canal chiffré ; Sam ouvre ses boîtes chez la box
// de Léa en passant par le central (`/api/box/relais/<n>/depot/v1`), un correspondant y dépose,
// Sam relève et vide. Le central fait passer, ne garde rien et ne tranche rien.
import { randomBytes } from 'node:crypto';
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
const { nouvelleBoite, nouvelObjet } = await import('../../client/src/depot.js');

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, lea, leaToken, jeton, dossierBox, box, sortie = '';
let identite, cleCanal, canal, invitation, idInvitation, boiteSam;

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortie}`);
    await attendre(100);
  }
}
const etat = async () => (await request(app).get('/api/box').set(auth(leaToken))).body.box;

/** Ce que fait le téléphone de Sam (ou d'un correspondant) : du HTTP vers le relais, rien d'autre. */
async function http(methode, url, { autorisation, corps } = {}) {
  const r = await fetch(url, {
    method: methode,
    headers: { 'Content-Type': 'application/json', ...(autorisation ? { Authorization: autorisation } : {}) },
    body: corps ? JSON.stringify(corps) : undefined,
  });
  return { statut: r.status, corps: await r.json().catch(() => null) };
}
const creerChezLaBox = (b, code) => http('POST', `${invitation.relais}/boites`, {
  autorisation: `Invitation ${code}`, corps: { boite: b.boite, empreintes: b.empreintes },
});

beforeAll(async () => {
  lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  const k = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  identite = { privee: k.privateKey, publicKey: b64(new Uint8Array(await subtle.exportKey('spki', k.publicKey))) };
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identite.publicKey, lea.id);
  lea = db.prepare('SELECT * FROM users WHERE id = ?').get(lea.id);
  leaToken = signToken(lea);

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box4-'));

  jeton = (await request(app).post('/api/box').set(auth(leaToken)).send({ currentPassword: 'comet1234',  nom: 'Box de Léa' })).body.jeton;
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jeton, COMET_BOX_DATA: dossierBox,
      COMET_BOX_RELEVE_MS: '500', COMET_BOX_PORT_LOCAL: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
  await jusqua(async () => (await etat())?.connectee && (await etat())?.cleCanal);
  cleCanal = (await etat()).cleCanal;
  await jusqua(() => sortie.includes('code de vérification'));
  canal = await ouvrirCanalBox({
    cleBoxAttendue: cleCanal, identite,
    transport: { url: `${base.replace(/^http/, 'ws')}/api/box/canal`, token: leaToken },
  });
});

afterAll(async () => {
  if (process.env.SORTIE_BOX) console.log(sortie);
  try { canal?.fermer(); } catch { /* */ }
  // Tuée par signal (dernier test), une box a `exitCode` null mais `signalCode` posé : ne pas l'attendre.
  if (box && box.exitCode === null && box.signalCode === null) {
    const fini = new Promise((r) => box.once('exit', r));
    box.kill();
    await fini;
  }
  wss?.close();
  serveur.closeAllConnections?.(); // les connexions gardées ouvertes par fetch
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('box maison, étape 4 — inviter un proche sur sa box', () => {
  it('par défaut le relais est ouvert à « moi seul » : un code ne suffit pas', async () => {
    const e = await canal.requete('relais:etat', {});
    expect(e.ok).toBe(true);
    expect(e.ouvertA).toBe('moi');
    expect(e.invitations).toEqual([]);

    const r = await canal.requete('invitation:creer', { nom: 'Sam', quota: 5 * 1024 * 1024, boitesMax: 3 });
    expect(r.ok).toBe(true);
    invitation = r.invitation;
    idInvitation = r.reference;
    expect(invitation.relais).toMatch(new RegExp(`^${base}/api/box/relais/[0-9a-f]{32}/depot/v1$`));
    expect(invitation.code).toMatch(/^[0-9a-f]{64}$/);

    boiteSam = await nouvelleBoite();
    expect(await creerChezLaBox(boiteSam, invitation.code)).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
  });

  it('ouvert à « mes invités » : Sam ouvre sa boîte, un correspondant y dépose, Sam relève et vide', async () => {
    expect((await canal.requete('relais:ouvrir', { ouvertA: 'invites' })).ouvertA).toBe('invites');
    expect(await creerChezLaBox(boiteSam, randomBytes(32).toString('hex'))).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
    const cree = await creerChezLaBox(boiteSam, invitation.code);
    expect(cree.statut).toBe(200);
    // La boîte vit chez la box, pas au central.
    expect(db.prepare('SELECT 1 FROM depot_boites WHERE boite = ?').get(boiteSam.boite)).toBeUndefined();

    const objet = nouvelObjet();
    const chiffre = randomBytes(300).toString('base64');
    const dep = await http('POST', `${invitation.relais}/boites/${boiteSam.boite}/objets`, {
      autorisation: `Depot ${boiteSam.secrets.depot}`, corps: { objet, chiffre },
    });
    expect(dep).toEqual({ statut: 200, corps: { objet, deja: false } });
    expect(db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE objet = ?').get(objet).n).toBe(0); // rien au central

    const lu = await http('GET', `${invitation.relais}/boites/${boiteSam.boite}/objets?limite=50`, { autorisation: `Lecture ${boiteSam.secrets.lecture}` });
    expect(lu.statut).toBe(200);
    expect(lu.corps.objets).toEqual([expect.objectContaining({ objet, chiffre, taille: 300 })]);

    // Le droit de dépôt ne lit pas, le droit de lecture n'efface pas.
    expect((await http('GET', `${invitation.relais}/boites/${boiteSam.boite}/objets`, { autorisation: `Lecture ${boiteSam.secrets.depot}` })).statut).toBe(404);
    expect((await http('DELETE', `${invitation.relais}/boites/${boiteSam.boite}/objets/${objet}`, { autorisation: `Suppression ${boiteSam.secrets.lecture}` })).statut).toBe(404);
    expect(await http('DELETE', `${invitation.relais}/boites/${boiteSam.boite}/objets/${objet}`, { autorisation: `Suppression ${boiteSam.secrets.suppression}` }))
      .toEqual({ statut: 200, corps: { supprime: true } });
    const vide = await http('GET', `${invitation.relais}/boites/${boiteSam.boite}/objets?apres=${lu.corps.curseur}`, { autorisation: `Lecture ${boiteSam.secrets.lecture}` });
    expect(vide.corps.objets).toEqual([]);
  });

  it('Léa voit l’invitation, son espace et ses boîtes, jamais le code', async () => {
    await http('POST', `${invitation.relais}/boites/${boiteSam.boite}/objets`, {
      autorisation: `Depot ${boiteSam.secrets.depot}`, corps: { objet: nouvelObjet(), chiffre: randomBytes(100).toString('base64') },
    });
    const e = await canal.requete('relais:etat', {});
    expect(e.ouvertA).toBe('invites');
    expect(e.invitations).toEqual([expect.objectContaining({ reference: idInvitation, nom: 'Sam', quota: 5 * 1024 * 1024, utilise: 100, boites: 1, boitesMax: 3 })]);
    expect(JSON.stringify(e)).not.toContain(invitation.code);
  });

  it('les boîtes de Léa elle-même ne se lisent pas par le relais', async () => {
    const r = await canal.requete('depot:preparer', { pour: 'marc@comet.mail' });
    expect(r.ok).toBe(true);
    const chezLaBox = r.depots[0];
    expect(chezLaBox.relais).toBe(invitation.relais);
    const lu = await http('GET', `${chezLaBox.relais}/boites/${chezLaBox.boite}/objets`, { autorisation: `Lecture ${chezLaBox.depot}` });
    expect(lu).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
  });

  it('un relais qui ne mène à aucune box : 410, pour toutes les opérations', async () => {
    const faux = `${base}/api/box/relais/${randomBytes(16).toString('hex')}/depot/v1`;
    expect((await http('GET', `${faux}/boites/${boiteSam.boite}/objets`, { autorisation: 'Lecture x' })).statut).toBe(410);
    expect((await http('POST', `${faux}/boites`, { autorisation: `Invitation ${invitation.code}`, corps: {} })).statut).toBe(410);
  });

  it('retirer l’invitation : la boîte de Sam est fermée et vidée, le code ne vaut plus', async () => {
    const r = await canal.requete('invitation:retirer', { reference: idInvitation });
    expect(r).toMatchObject({ ok: true, retiree: true, boitesFermees: 1 });
    expect((await http('GET', `${invitation.relais}/boites/${boiteSam.boite}/objets`, { autorisation: `Lecture ${boiteSam.secrets.lecture}` })).statut).toBe(404);
    expect((await creerChezLaBox(await nouvelleBoite(), invitation.code)).statut).toBe(404);
    expect((await canal.requete('relais:etat', {})).invitations).toEqual([]);
  });

  it('box éteinte : le relais répond 503, l’invité sait qu’il faut réessayer', async () => {
    const fini = new Promise((r) => box.once('exit', r));
    box.kill();
    await fini;
    await jusqua(async () => !(await etat())?.connectee);
    expect((await http('GET', `${invitation.relais}/boites/${boiteSam.boite}/objets`, { autorisation: `Lecture ${boiteSam.secrets.lecture}` })).statut).toBe(503);
  });
});
