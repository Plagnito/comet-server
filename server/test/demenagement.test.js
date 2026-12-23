// Déménagement d'un compte (docs/demenagement.md) : emballer sur l'ancien serveur, reconstruire
// sur le nouveau. Le chiffrement est le VRAI (client/src/crypto.js, en Node) : le test prouve
// qu'un message déménagé se déchiffre encore avec le même mot de passe, pas seulement que des
// octets ont été recopiés.
//
// Les deux « serveurs » partagent ici une base : on change COMET_DOMAINE entre l'emballage et la
// reconstruction, ce qui suffit pour que les correspondants deviennent des comptes distants.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import * as cc from '../../client/src/crypto.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { paquetComplet, pageDuPaquet, reconstruire } from '../src/services/demenagement.js';

const MOT_DE_PASSE = 'une phrase assez longue pour le test 42';
let server;
let nora; let kdf; let cles; let pages;
const ids = {};

async function creerNora() {
  kdf = cc.nouveauKdf();
  cles = await cc.deriverCles(MOT_DE_PASSE, kdf);
  const kp = await cc.generateKeyPair();
  const publique = await cc.exportPublicKey(kp);
  const enveloppe = await cc.envelopperClePriveeV2(kp.privateKey, cles.wrapKey);
  const id = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, kdf, listed, totp_enabled, totp_secret)
    VALUES ('nora@comet.mail', 'Nora Ancien', ?, ?, ?, ?, 0, 1, 'JBSWY3DPEHPK3PXP')`).run(hashPassword(cles.authKey), publique, enveloppe, JSON.stringify(kdf)).lastInsertRowid);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

async function ecrire({ de, a, sujet, corps, dossier = 'inbox', proprietaire, enReponseA = null }) {
  const lecteur = db.prepare('SELECT * FROM users WHERE id = ?').get(proprietaire);
  const c = await cc.encryptMessage({ subject: sujet, body: corps }, { [lecteur.email]: lecteur.public_key });
  const mid = Number(db.prepare("INSERT INTO messages (thread_id, sender_id, subject, body, is_encrypted, ciphertext, iv, in_reply_to) VALUES ('fil-1', ?, '', '', 1, ?, ?, ?)")
    .run(de, c.ciphertext, c.iv, enReponseA).lastInsertRowid);
  db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(mid, a);
  db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)').run(mid, proprietaire, c.keys[lecteur.email]);
  db.prepare('INSERT INTO mail_items (user_id, message_id, folder, is_starred) VALUES (?, ?, ?, ?)').run(proprietaire, mid, dossier, dossier === 'sent' ? 0 : 1);
  return mid;
}

beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  process.env.COMET_DOMAINE = 'ancien.test';
  nora = await creerNora();
  const lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  // Léa a besoin d'une clé publique pour être un correspondant complet.
  if (!lea.public_key) db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(await cc.exportPublicKey(await cc.generateKeyPair()), lea.id);
  ids.lea = lea.id;
  // Une catégorie, une règle qui y range, un message dedans, et la réponse de Nora.
  ids.cat = Number(db.prepare("INSERT INTO mail_categories (user_id, name) VALUES (?, 'Clients')").run(nora.id).lastInsertRowid);
  db.prepare("INSERT INTO mail_rules (user_id, match_from, action_folder) VALUES (?, 'lea@comet.mail', ?)").run(nora.id, `cat:${ids.cat}`);
  ids.recu = await ecrire({ de: lea.id, a: nora.id, sujet: 'Devis cuisine', corps: 'Voici le devis signé.', dossier: `cat:${ids.cat}`, proprietaire: nora.id });
  ids.envoye = await ecrire({ de: nora.id, a: lea.id, sujet: 'Re: Devis cuisine', corps: 'Merci, bien reçu.', dossier: 'sent', proprietaire: nora.id, enReponseA: ids.recu });
  // Assez de courrier pour plusieurs pages.
  for (let i = 0; i < 230; i++) {
    const mid = Number(db.prepare("INSERT INTO messages (thread_id, sender_id, subject, body) VALUES (?, ?, ?, 'petit')").run(`fil-${i}`, lea.id, `Message ${i}`).lastInsertRowid);
    db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'archive')").run(nora.id, mid);
  }
  // Le personnel.
  db.prepare("INSERT INTO contacts (owner_id, name, email) VALUES (?, 'Martin', 'martin@exemple.fr')").run(nora.id);
  db.prepare("INSERT INTO notes (owner_id, title, body) VALUES (?, 'Mesures', '2,40 m')").run(nora.id);
  db.prepare("INSERT INTO vault_entries (owner_id, ciphertext, iv, enc_key) VALUES (?, 'chiffre', 'iv', 'cle')").run(nora.id);
  const evt = Number(db.prepare("INSERT INTO events (owner_id, title, starts_at, ends_at, recurrence) VALUES (?, 'Pose', '2026-12-01T08:00', '2026-12-01T12:00', 'weekly')").run(nora.id).lastInsertRowid);
  db.prepare("INSERT INTO event_exceptions (event_id, occ_date, cancelled) VALUES (?, '2026-12-08', 1)").run(evt);
  const parent = Number(db.prepare("INSERT INTO tasks (owner_id, title) VALUES (?, 'Chantier Martin')").run(nora.id).lastInsertRowid);
  db.prepare("INSERT INTO tasks (owner_id, title, parent_id) VALUES (?, 'Commander le bois', ?)").run(nora.id, parent);

  pages = paquetComplet(nora.id);
  process.env.COMET_DOMAINE = 'nouveau.test';
});
afterAll(async () => {
  delete process.env.COMET_DOMAINE;
  await new Promise((resolve) => server.close(resolve));
});

describe('Déménagement d’un compte', () => {
  let arrivee;

  it('emballe le compte en pages bornées, sans clé d’autrui', () => {
    expect(pages.length).toBeGreaterThanOrEqual(3); // en-tête + au moins deux pages de courrier
    expect(pages[0].adresseOrigine).toBe('nora@ancien.test');
    expect(pages[0].compte).toMatchObject({ display_name: 'Nora Ancien', public_key: nora.public_key, enc_private_key: nora.enc_private_key });
    expect(pages[0].compte.email).toBeUndefined(); // l'adresse se choisit à l'arrivée
    const toutesCles = pages.slice(1).flatMap((p) => p.cles || []);
    expect(toutesCles.every((k) => k.user_id === nora.id)).toBe(true);
    expect(pageDuPaquet(nora.id, pages.length > 2 ? 999_999_999 : 0).suivant).toBeNull();
  });

  // « nora-ici » : les deux serveurs partagent ici une base, où « nora » (@comet.mail = @crymios.mail) est pris.
  it('reconstruit sous la nouvelle adresse, d’un bloc', () => {
    arrivee = reconstruire(pages, { email: 'nora-ici@crymios.mail' });
    expect(arrivee.elements).toBe(232);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(arrivee.userId);
    expect(u).toMatchObject({ email: 'nora-ici@crymios.mail', public_key: nora.public_key, enc_private_key: nora.enc_private_key, kdf: nora.kdf, totp_enabled: 1, is_admin: 0 });
  });

  it('se connecte avec le même mot de passe, et le courrier se déchiffre toujours', async () => {
    const login = await request(server).post('/api/auth/login').send({ email: 'nora-ici@crymios.mail', password: cles.authKey, protocole: 2 });
    expect(login.status).toBe(200);
    expect(login.body.twoFactorRequired).toBe(true); // la double authentification a suivi
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(arrivee.userId);
    const cle = await cc.deballerClePriveeV2(u.enc_private_key, (await cc.deriverCles(MOT_DE_PASSE, JSON.parse(u.kdf))).wrapKey);
    const it = db.prepare(`SELECT m.ciphertext, m.iv, k.enc_key, i.folder FROM mail_items i JOIN messages m ON m.id = i.message_id
      JOIN message_keys k ON k.message_id = m.id AND k.user_id = i.user_id WHERE i.user_id = ? AND i.folder LIKE 'cat:%'`).get(arrivee.userId);
    expect(await cc.decryptMessage(it.ciphertext, it.iv, it.enc_key, cle)).toEqual({ subject: 'Devis cuisine', body: 'Voici le devis signé.' });
  });

  it('renumérote en suivant les liens', () => {
    const cat = db.prepare('SELECT id FROM mail_categories WHERE user_id = ?').get(arrivee.userId);
    expect(cat.id).not.toBe(ids.cat);
    expect(db.prepare("SELECT COUNT(*) AS n FROM mail_items WHERE user_id = ? AND folder = ?").get(arrivee.userId, `cat:${cat.id}`).n).toBe(1);
    expect(db.prepare('SELECT action_folder FROM mail_rules WHERE user_id = ?').get(arrivee.userId).action_folder).toBe(`cat:${cat.id}`);
    // La réponse pointe vers le NOUVEAU message reçu.
    const envoye = db.prepare("SELECT m.in_reply_to, m.sender_id FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ? AND i.folder = 'sent'").get(arrivee.userId);
    const recu = db.prepare("SELECT m.id FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ? AND i.folder LIKE 'cat:%'").get(arrivee.userId);
    expect(envoye).toMatchObject({ in_reply_to: recu.id, sender_id: arrivee.userId });
    const sousTache = db.prepare("SELECT parent_id FROM tasks WHERE owner_id = ? AND title = 'Commander le bois'").get(arrivee.userId);
    expect(db.prepare('SELECT title FROM tasks WHERE id = ?').get(sousTache.parent_id).title).toBe('Chantier Martin');
    const evt = db.prepare('SELECT id FROM events WHERE owner_id = ?').get(arrivee.userId);
    expect(db.prepare('SELECT cancelled FROM event_exceptions WHERE event_id = ?').get(evt.id).cancelled).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE owner_id = ?').get(arrivee.userId).n).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vault_entries WHERE owner_id = ?').get(arrivee.userId).n).toBe(1);
  });

  it('les correspondants de l’ancien serveur deviennent des comptes distants, avec leurs clés', () => {
    const recu = db.prepare("SELECT u.email, u.distant_domaine, u.public_key FROM mail_items i JOIN messages m ON m.id = i.message_id JOIN users u ON u.id = m.sender_id WHERE i.user_id = ? AND i.folder LIKE 'cat:%'").get(arrivee.userId);
    const lea = db.prepare('SELECT public_key FROM users WHERE id = ?').get(ids.lea);
    expect(recu).toEqual({ email: 'lea@ancien.test', distant_domaine: 'ancien.test', public_key: lea.public_key });
  });

  it('ne laisse rien derrière lui en cas d’échec', () => {
    const avant = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    expect(() => reconstruire(pages, { email: 'nora-ici@crymios.mail' })).toThrow(/déjà prise/);
    // Une note sans corps (colonne obligatoire) : l'erreur survient APRÈS la création du compte.
    const pagesCassees = [{ ...pages[0], perso: { ...pages[0].perso, notes: [{ title: 'cassée', body: null }] } }, ...pages.slice(1)];
    expect(() => reconstruire(pagesCassees, { email: 'autre-nora-ici@crymios.mail' })).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get().n).toBe(avant);
    expect(db.prepare("SELECT 1 FROM users WHERE email = 'autre-nora-ici@crymios.mail'").get()).toBeUndefined();
  });
});
