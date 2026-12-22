// Box maison, étape 3, livraison 3 : le dépôt opaque dans l'APPLICATION (client/src/depot-app.js).
//
// Une vraie box contre un vrai central, le vrai code de l'application, et le vrai chiffrement
// de bout en bout (crypto.js) : Léa a une box, Marc non.
//   1. Léa écrit à Marc : son appareil glisse, DANS le contenu chiffré et signé, le droit de
//      déposer chez sa box ;
//   2. l'appareil de Marc le retient — seulement si le message est confirmé de Léa ;
//   3. Marc écrit à Léa : le message est déposé chez la box, le serveur n'en garde pas de
//      copie pour Léa, et Léa le déchiffre en le lisant chez sa box.
//
// Seul l'accès au canal de l'application (boxcanal-app.js, qui a besoin d'un navigateur) est
// remplacé, par un VRAI canal Noise ouvert ici vers la vraie box.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const pont = vi.hoisted(() => {
  process.env.COMET_DEPOT_OPAQUE = '1';
  const memoire = new Map();
  globalThis.localStorage = {
    getItem: (k) => (memoire.has(k) ? memoire.get(k) : null),
    setItem: (k, v) => { memoire.set(k, String(v)); },
    removeItem: (k) => { memoire.delete(k); },
    clear: () => memoire.clear(),
  };
  return { canal: null, cleCanal: null, demandes: 0, panne: null };
});
vi.mock('../../client/src/boxcanal-app.js', () => ({
  etatCanalBox: () => ({ mode: 'relais', box: { cleCanal: pont.cleCanal } }),
  requeteBox: async (op, params) => {
    if (!pont.canal) throw new Error('canal fermé');
    pont.demandes++;
    return pont.canal.requete(op, params);
  },
}));

const request = (await import('supertest')).default;
const { app } = await import('../src/server.js');
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const { attachWebSocket } = await import('../src/ws.js');
const { b64 } = await import('../../client/src/noise.js');
const { ouvrirCanalBox } = await import('../../client/src/canalbox.js');
const crypto_ = await import('../../client/src/crypto.js');
const app_ = await import('../../client/src/depot-app.js');

const ICI = dirname(fileURLToPath(import.meta.url));
const subtle = globalThis.crypto.subtle;
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

let serveur, wss, base, jetonBox, dossierBox, box, sortie = '';
const comptes = {};

async function jusqua(condition, ms = 15_000) {
  const fin = Date.now() + ms;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > fin) throw new Error(`délai dépassé. Sortie de la box :\n${sortie}`);
    await attendre(100);
  }
}

/** Un appareil déverrouillé : clé RSA et identité Ed25519, publiées sur le compte. */
async function appareil(email) {
  let u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const rsa = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
  const pub = b64(new Uint8Array(await subtle.exportKey('spki', rsa.publicKey)));
  const ed = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const identite = { privee: ed.privateKey, publicKey: b64(new Uint8Array(await subtle.exportKey('spki', ed.publicKey))) };
  // Deux écritures : changer la clé RSA efface l'identité de signature (déclencheur).
  db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(pub, u.id);
  db.prepare('UPDATE users SET sign_public_key = ? WHERE id = ?').run(identite.publicKey, u.id);
  u = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
  return { u, email, rsa, pub, identite, jeton: signToken(u) };
}

/** Ce que fait Compose : contenu signé, chiffré pour chaque lecteur. */
async function rediger(de, vers, { sujet, depot = null }) {
  const lecteurs = { [de.email]: de.pub, [vers.email]: vers.pub };
  const objet = depot ? { subject: sujet, body: `Corps de « ${sujet} »`, attachments: [], depot } : { subject: sujet, body: `Corps de « ${sujet} »`, attachments: [] };
  const contenu = await crypto_.signerContenu(objet, { lecteurs: Object.keys(lecteurs), identite: de.identite });
  const enc = await crypto_.encryptMessage(contenu, lecteurs);
  return { encrypted: true, to: [vers.email], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys };
}

/** Ce que fait Mail.jsx en lisant : déchiffre, vérifie l'auteur, retient le descripteur. */
async function lire(lecteur, item, expediteur) {
  const brut = await crypto_.decryptMessage(item.ciphertext, item.iv, item.encKey, lecteur.rsa.privateKey);
  const v = await crypto_.verifierContenu(brut);
  const etat = crypto_.etatSignature(v, { cleAnnuaire: expediteur.identite.publicKey, mesAdresses: [lecteur.email] });
  const retenu = v.objet?.depot
    ? await app_.retenirDescripteur({ de: expediteur.email, descripteur: v.objet.depot, niveau: etat.niveau, cleAuteur: v.cle, mesAdresses: [lecteur.email] })
    : false;
  return { objet: v.objet, niveau: etat.niveau, retenu };
}

const etatBox = async () => (await request(app).get('/api/box').set(auth(comptes.lea.jeton))).body.box;
const boiteDeLeaParLaBox = async () => {
  const r = await pont.canal.http('GET', '/?folder=inbox');
  return r.donnees.items || r.donnees;
};

beforeAll(async () => {
  comptes.lea = await appareil('lea@comet.mail');
  comptes.marc = await appareil('marc@comet.mail');
  comptes.sophie = await appareil('sophie@comet.mail');

  serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  // Pannes du central, à la demande d'un test : 'avant' = injoignable (503, rien n'est fait) ;
  // 'apres' = la requête est TRAITÉE, mais la réponse se perd (502, comme un mandataire qui
  // n'a pas attendu l'origine).
  serveur.removeAllListeners('request');
  serveur.on('request', (req, res) => {
    const mode = pont.panne?.(req);
    if (mode === 'avant') { res.statusCode = 503; res.end('Injoignable'); return; }
    if (mode === 'apres') {
      const fin = res.end.bind(res);
      res.end = () => { res.statusCode = 502; res.removeHeader('Content-Length'); res.removeHeader('ETag'); return fin('Mauvaise passerelle'); };
    }
    app(req, res);
  });
  wss = attachWebSocket(serveur);
  base = `http://127.0.0.1:${serveur.address().port}`;
  dossierBox = mkdtempSync(join(tmpdir(), 'comet-box3app-'));
  jetonBox = (await request(app).post('/api/box').set(auth(comptes.lea.jeton)).send({ currentPassword: 'comet1234',  nom: 'Box de Léa' })).body.jeton;
  box = spawn(process.execPath, [join(ICI, '..', 'box', 'index.js')], {
    env: { ...process.env, COMET_CENTRAL: base, COMET_BOX_JETON: jetonBox, COMET_BOX_DATA: dossierBox, COMET_BOX_RELEVE_MS: '500', COMET_BOX_PORT_LOCAL: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.stdout.on('data', (d) => { sortie += d; });
  box.stderr.on('data', (d) => { sortie += d; });
  await jusqua(async () => (await etatBox())?.connectee && (await etatBox())?.cleCanal);
  pont.cleCanal = (await etatBox()).cleCanal;
  await jusqua(() => sortie.includes('code de vérification'));
  pont.canal = await ouvrirCanalBox({
    cleBoxAttendue: pont.cleCanal, identite: comptes.lea.identite,
    transport: { url: `${base.replace(/^http/, 'ws')}/api/box/canal`, token: comptes.lea.jeton },
  });
});

afterAll(async () => {
  if (process.env.SORTIE_BOX) console.log(sortie);
  try { pont.canal?.fermer(); } catch { /* */ }
  if (box && box.exitCode === null) { const f = new Promise((r) => box.once('exit', r)); box.kill(); await f; }
  wss?.close();
  await new Promise((r) => serveur.close(r));
  try { rmSync(dossierBox, { recursive: true, force: true }); } catch { /* Windows */ }
});

describe('étape 3 (L3) — le droit de dépôt voyage dans le message chiffré', () => {
  let premier;

  it('Léa émet un descripteur pour Marc (une fois, puis le même)', async () => {
    const d = await app_.descripteurAEmettre({ pour: 'marc@comet.mail', identite: comptes.lea.identite });
    expect(d?.pour).toBe('marc@comet.mail');
    expect(d.cle).toBe(pont.cleCanal);
    const avant = pont.demandes;
    expect(await app_.descripteurAEmettre({ pour: 'marc@comet.mail', identite: comptes.lea.identite })).toEqual(d);
    expect(pont.demandes).toBe(avant); // resservi, sans redemander à la box
  });

  it('Marc le retient en lisant un message CONFIRMÉ de Léa — le serveur ne l\'a jamais vu', async () => {
    const d = await app_.descripteurAEmettre({ pour: 'marc@comet.mail', identite: comptes.lea.identite });
    const payload = await rediger(comptes.lea, comptes.marc, { sujet: 'Bonjour Marc', depot: d });
    const r = await request(app).post('/api/mail').set(auth(comptes.lea.jeton)).send(payload);
    expect(r.status).toBe(201);
    premier = r.body.message.id;
    // Ce que le serveur a stocké : aucun droit de dépôt lisible.
    const stocke = JSON.stringify(db.prepare('SELECT * FROM messages WHERE id = ?').get(premier));
    expect(stocke).not.toContain(d.depots[0].depot);
    expect(stocke).not.toContain(d.depots[0].boite);

    const liste = (await request(app).get('/api/mail?folder=inbox').set(auth(comptes.marc.jeton))).body.items;
    const it_ = liste.find((i) => i.messageId === premier);
    const lu = await lire(comptes.marc, it_, comptes.lea);
    expect(lu.niveau).toBe('signe');
    expect(lu.retenu).toBe(true);
    expect(app_.descripteurRecu('lea@comet.mail', 'marc@comet.mail')).toEqual(d);
  });

  it('un descripteur n\'est PAS retenu d\'un message non confirmé, d\'une autre identité, ou pour un autre', async () => {
    const d = await app_.descripteurAEmettre({ pour: 'sophie@comet.mail', identite: comptes.lea.identite });
    const commun = { de: 'lea@comet.mail', descripteur: d, cleAuteur: comptes.lea.identite.publicKey, mesAdresses: ['sophie@comet.mail'] };
    expect(await app_.retenirDescripteur({ ...commun, niveau: 'non-confirme' })).toBe(false);
    expect(await app_.retenirDescripteur({ ...commun, niveau: 'cle-changee' })).toBe(false);
    expect(await app_.retenirDescripteur({ ...commun, niveau: 'signe', cleAuteur: comptes.marc.identite.publicKey })).toBe(false);
    expect(await app_.retenirDescripteur({ ...commun, niveau: 'signe', mesAdresses: ['marc@comet.mail'] })).toBe(false);
    expect(app_.descripteurRecu('lea@comet.mail', 'sophie@comet.mail')).toBeNull();
  });

  it('Marc répond : déposé chez la box, aucune copie au serveur pour Léa, déchiffré par Léa, dans le même fil', async () => {
    const payload = await rediger(comptes.marc, comptes.lea, { sujet: 'Réponse par la box' });
    payload.inReplyTo = premier;
    payload.depot = app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub, cleSignature: comptes.marc.identite.publicKey,
      destinataires: [{ email: 'lea@comet.mail', publicKey: comptes.lea.pub }], a: ['lea@comet.mail'], cc: [], simple: true, parent: premier,
    });
    expect(payload.depot.pour).toEqual(['lea@comet.mail']);

    const charge = await app_.appliquerDepots(payload);
    expect(charge.deposes).toEqual(['lea@comet.mail']);
    expect(charge.depot).toBeUndefined(); // le plan ne part pas au serveur
    const r = await request(app).post('/api/mail').set(auth(comptes.marc.jeton)).send(charge);
    expect(r.status).toBe(201);
    const mid = r.body.message.id;

    // Le serveur : la copie « envoyés » de Marc, rien pour Léa (ni boîte, ni clé de message).
    expect(db.prepare("SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ? AND folder = 'sent'").get(mid, comptes.marc.u.id)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(mid, comptes.lea.u.id)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(mid, comptes.lea.u.id)).toBeUndefined();

    // La box : le message, une fois ; Léa le déchiffre et l'auteur est confirmé.
    await jusqua(async () => (await boiteDeLeaParLaBox()).some((i) => i.ciphertext === payload.ciphertext));
    await jusqua(() => db.prepare('SELECT COUNT(*) AS n FROM depot_objets').get().n === 0);
    const recus = (await boiteDeLeaParLaBox()).filter((i) => i.ciphertext === payload.ciphertext);
    expect(recus).toHaveLength(1);
    const lu = await lire(comptes.lea, recus[0], comptes.marc);
    expect(lu.objet.subject).toBe('Réponse par la box');
    expect(lu.niveau).toBe('signe');

    // Le fil : la réponse rejoint le message d'origine, que la box a recopié du central.
    const detail = await pont.canal.http('GET', `/${recus[0].itemId}`);
    const origine = db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(premier).thread_id;
    expect(detail.donnees.item.threadId).toBe(origine);
  });

  it('une réponse ne se glisse pas dans un fil où Léa n\'est pas', async () => {
    // Un échange Marc → Sophie, que Léa n'a pas : son numéro ne doit rien ouvrir chez la box.
    const prive = await request(app).post('/api/mail').set(auth(comptes.marc.jeton)).send(await rediger(comptes.marc, comptes.sophie, { sujet: 'Entre nous' }));
    const etranger = prive.body.message.id;
    const payload = await rediger(comptes.marc, comptes.lea, { sujet: 'Fil détourné ?' });
    payload.depot = app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true, parent: etranger,
    });
    const charge = await app_.appliquerDepots(payload);
    expect(charge.deposes).toEqual(['lea@comet.mail']);
    await jusqua(async () => (await boiteDeLeaParLaBox()).some((i) => i.ciphertext === payload.ciphertext));
    const it_ = (await boiteDeLeaParLaBox()).find((i) => i.ciphertext === payload.ciphertext);
    const detail = await pont.canal.http('GET', `/${it_.itemId}`);
    expect(detail.donnees.item.threadId).not.toBe(db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(etranger).thread_id);
  });

  it('le serveur ignore `deposes` pour un compte sans box : la remise se fait comme avant', async () => {
    const payload = await rediger(comptes.marc, comptes.sophie, { sujet: 'Pour Sophie' });
    const r = await request(app).post('/api/mail').set(auth(comptes.marc.jeton)).send({ ...payload, deposes: ['sophie@comet.mail'] });
    expect(r.status).toBe(201);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(r.body.message.id, comptes.sophie.u.id)).toBeTruthy();
  });

  it('sans droit retenu, rien ne change : pas de plan', () => {
    expect(app_.planDepot({
      moi: 'sophie@comet.mail', nom: 'Sophie', cleRsa: comptes.sophie.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true,
    })).toBeNull();
    // Message non « simple » (pièce jointe, programmation…) : pas de dépôt non plus.
    expect(app_.planDepot({
      moi: 'marc@comet.mail', nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: false,
    })).toBeNull();
  });

  it('une règle de tri de Léa range aussi le courrier déposé (catégorie, étoile)', async () => {
    const cat = (await request(app).post('/api/categories').set(auth(comptes.lea.jeton)).send({ name: 'Marc par la box' })).body.category;
    const regle = await request(app).post('/api/rules').set(auth(comptes.lea.jeton))
      .send({ matchFrom: 'marc@comet.mail', actionFolder: cat.folder, actionStar: true });
    expect(regle.status).toBe(201);
    // La box apprend règles et catégories à sa relève (instantané du journal).
    await attendre(1500);
    const payload = await rediger(comptes.marc, comptes.lea, { sujet: 'Rangé par la box' });
    payload.depot = app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true,
    });
    expect((await app_.appliquerDepots(payload)).deposes).toEqual(['lea@comet.mail']);
    const dansCat = async () => {
      const r = await pont.canal.http('GET', `/?folder=${encodeURIComponent(cat.folder)}`);
      return (r.donnees.items || []).find((i) => i.ciphertext === payload.ciphertext);
    };
    await jusqua(async () => !!(await dansCat()));
    expect((await dansCat()).isStarred).toBeTruthy();
    expect((await boiteDeLeaParLaBox()).some((i) => i.ciphertext === payload.ciphertext)).toBe(false); // pas en boîte de réception
    // Le central n'a toujours rien pour Léa : la règle a été appliquée CHEZ la box.
    expect(db.prepare('SELECT COUNT(*) AS n FROM mail_items mi JOIN messages m ON m.id = mi.message_id WHERE mi.user_id = ? AND m.ciphertext = ?').get(comptes.lea.u.id, payload.ciphertext).n).toBe(0);
    await request(app).delete(`/api/rules/${regle.body.rule.id}`).set(auth(comptes.lea.jeton));
    await attendre(1500); // la box apprend la suppression à sa relève suivante
  });

  it('une pièce jointe d\'un message déposé se récupère au secours chiffré', async () => {
    // Ce que fait Compose : le fichier chiffré part au secours pour chaque destinataire servi
    // par dépôt (adressesParDepot), comme pour un destinataire hors ligne.
    expect(app_.adressesParDepot({ moi: 'marc@comet.mail', destinataires: [{ email: 'lea@comet.mail' }, { email: 'sophie@comet.mail' }, { email: 'marc@comet.mail' }] }))
      .toEqual(['lea@comet.mail']);
    const transferId = `t${randomUUID().replace(/-/g, '')}`;
    const octets = Buffer.from(`contenu chiffré ${randomUUID()}`);
    const depot = await request(app).post('/api/attachments').set(auth(comptes.marc.jeton))
      .set('Content-Type', 'application/octet-stream').set('X-Transfer-Id', transferId).set('X-IV', 'SVYtUEo=')
      .set('X-Filename', 'note.txt').set('X-Mimetype', 'text/plain').set('X-Size', String(octets.length)).set('X-To', 'lea@comet.mail')
      .send(octets);
    expect(depot.status).toBe(201);

    const lecteurs = { [comptes.marc.email]: comptes.marc.pub, [comptes.lea.email]: comptes.lea.pub };
    const objet = { subject: 'Avec pièce jointe', body: 'Voir le fichier', attachments: [{ transferId, filename: 'note.txt', size: octets.length, mimetype: 'text/plain', key: 'CLE-FICHIER' }] };
    const contenu = await crypto_.signerContenu(objet, { lecteurs: Object.keys(lecteurs), identite: comptes.marc.identite });
    const enc = await crypto_.encryptMessage(contenu, lecteurs);
    const payload = { encrypted: true, to: [comptes.lea.email], cc: [], ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys };
    payload.depot = app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true,
    });
    expect((await app_.appliquerDepots(payload)).deposes).toEqual(['lea@comet.mail']);

    // Léa lit le message chez sa box, y trouve la pièce, et la récupère au secours.
    await jusqua(async () => (await boiteDeLeaParLaBox()).some((i) => i.ciphertext === payload.ciphertext));
    const it_ = (await boiteDeLeaParLaBox()).find((i) => i.ciphertext === payload.ciphertext);
    const lu = await lire(comptes.lea, it_, comptes.marc);
    expect(lu.niveau).toBe('signe');
    const pj = lu.objet.attachments[0];
    expect(pj.transferId).toBe(transferId);
    const r = await request(app).get(`/api/attachments/${pj.transferId}`).set(auth(comptes.lea.jeton)).buffer(true)
      .parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
    expect(r.status).toBe(200);
    expect(r.headers['x-iv']).toBe('SVYtUEo=');
    expect(Buffer.compare(r.body, octets)).toBe(0);
    // Usage unique : une fois récupérée, la pièce quitte le serveur.
    expect((await request(app).get(`/api/attachments/${pj.transferId}`).set(auth(comptes.lea.jeton))).status).toBe(404);
  });

  it('renouveler : l\'ancien droit ne vaut plus, Marc l\'oublie et passe par le serveur ; le nouveau marche', async () => {
    const plan = () => app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true,
    });
    const avant = app_.descripteurRecu('lea@comet.mail', 'marc@comet.mail');
    expect(avant).toBeTruthy();
    expect((await app_.listeDepots()).map((c) => c.adresse)).toContain('marc@comet.mail');

    const neuf = await app_.renouvelerDepot({ pour: 'marc@comet.mail', identite: comptes.lea.identite });
    expect(neuf.depots.map((x) => x.boite)).toEqual(avant.depots.map((x) => x.boite)); // mêmes boîtes
    for (let i = 0; i < 2; i++) expect(neuf.depots[i].depot).not.toBe(avant.depots[i].depot); // droits neufs
    expect((await app_.listeDepots()).find((c) => c.adresse === 'marc@comet.mail').renouveleLe).toBeTruthy();
    // Le prochain message de Léa à Marc porte le NOUVEAU descripteur, sans redemander à la box.
    expect((await app_.descripteurAEmettre({ pour: 'marc@comet.mail', identite: comptes.lea.identite })).sig).toBe(neuf.sig);

    // Marc écrit avec l'ANCIEN droit : refusé aux deux relais, oublié, message par le serveur.
    const ancien = await rediger(comptes.marc, comptes.lea, { sujet: 'Avec un droit périmé' });
    ancien.depot = plan();
    const charge = await app_.appliquerDepots(ancien);
    expect(charge.deposes).toBeUndefined();
    expect(app_.descripteurRecu('lea@comet.mail', 'marc@comet.mail')).toBeNull();
    const r = await request(app).post('/api/mail').set(auth(comptes.marc.jeton)).send(charge);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(r.body.message.id, comptes.lea.u.id)).toBeTruthy();

    // Le nouveau droit, reçu dans un message confirmé de Léa : le dépôt repasse.
    expect(await app_.retenirDescripteur({ de: 'lea@comet.mail', descripteur: neuf, niveau: 'signe', cleAuteur: comptes.lea.identite.publicKey, mesAdresses: ['marc@comet.mail'] })).toBe(true);
    const suivant = await rediger(comptes.marc, comptes.lea, { sujet: 'Avec le droit neuf' });
    suivant.depot = plan();
    expect((await app_.appliquerDepots(suivant)).deposes).toEqual(['lea@comet.mail']);
    await jusqua(async () => (await boiteDeLeaParLaBox()).some((i) => i.ciphertext === suivant.ciphertext));

    // Et l'ancien droit, présenté tel quel aux deux relais : introuvable.
    for (const x of avant.depots) {
      const rr = await fetch(`${x.relais}/boites/${x.boite}/objets`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Depot ${x.depot}` },
        body: JSON.stringify({ objet: 'ab'.repeat(16), chiffre: 'AAAA' }),
      });
      expect(rr.status).toBe(404);
    }
  });

  it('renouveler : une coupure après l\'accord du central ne perd pas la boîte de secours', async () => {
    const renouveler = () => app_.renouvelerDepot({ pour: 'marc@comet.mail', identite: comptes.lea.identite });
    // Le central tourne la boîte de secours, mais sa réponse se perd ; puis il reste injoignable.
    pont.panne = (req) => (req.url.includes('/rotation') ? 'apres' : req.url.startsWith('/api/depot/v1/') ? 'avant' : null);
    try {
      await expect(renouveler()).rejects.toThrow(/502/);
      await attendre(1_500); // plusieurs relèves pendant la panne : rien ne doit être tranché
      // Un second renouvellement n'écrase pas les seuls secrets qui ouvrent peut-être la boîte.
      await expect(renouveler()).rejects.toThrow(/pas encore confirmé/);
    } finally { pont.panne = null; }

    // La panne passe : la relève constate que les secrets en attente ouvrent la boîte, et les adopte.
    await jusqua(() => sortie.includes('renouvellement interrompu pour marc@comet.mail : adopté'));
    // Preuve que la box gère de nouveau sa boîte de secours : un renouvellement complet passe…
    const neuf = await renouveler();
    // …et ce qu'on y dépose avec le droit neuf est relevé (lu, puis effacé) par la box.
    const secours = neuf.depots.find((x) => !x.relais.includes('/api/box/relais/'));
    const rr = await fetch(`${secours.relais}/boites/${secours.boite}/objets`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Depot ${secours.depot}` },
      body: JSON.stringify({ objet: 'cd'.repeat(16), chiffre: 'AAAA' }),
    });
    expect(rr.status).toBeLessThan(300);
    const restants = () => db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE boite = ?').get(secours.boite).n;
    expect(restants()).toBe(1);
    await jusqua(() => restants() === 0);
  });

  it('box retirée : le relais est fermé, le droit est oublié, et le message part par le serveur', async () => {
    pont.canal.fermer(); pont.canal = null;
    const fin = new Promise((r) => box.once('exit', r));
    expect((await request(app).delete('/api/box').set(auth(comptes.lea.jeton))).status).toBe(200);
    await fin; // jeton refusé : la box s'arrête

    const avant = db.prepare('SELECT COUNT(*) AS n FROM depot_objets').get().n;
    const payload = await rediger(comptes.marc, comptes.lea, { sujet: 'Après le retrait' });
    payload.depot = app_.planDepot({
      moi: comptes.marc.email, nom: 'Marc', cleRsa: comptes.marc.pub,
      destinataires: [{ email: 'lea@comet.mail' }], a: ['lea@comet.mail'], cc: [], simple: true,
    });
    const charge = await app_.appliquerDepots(payload);
    expect(charge.deposes).toBeUndefined();
    expect(app_.descripteurRecu('lea@comet.mail', 'marc@comet.mail')).toBeNull();
    // Rien n'a été laissé au secours : personne ne viendrait le chercher.
    expect(db.prepare('SELECT COUNT(*) AS n FROM depot_objets').get().n).toBe(avant);
    const r = await request(app).post('/api/mail').set(auth(comptes.marc.jeton)).send(charge);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(r.body.message.id, comptes.lea.u.id)).toBeTruthy();
  });
});
