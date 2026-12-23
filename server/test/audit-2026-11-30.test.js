// Audit de sécurité du 30/11/2026 : chaque test rejoue l'attaque constatée sur le code livré
// depuis le 20/11 et vérifie qu'elle échoue désormais.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { reconstruire } from '../src/services/demenagement.js';
import { correspondant } from '../src/federation/service.js';
import { monEntreprise, BASE_ENTREPRISES } from '../src/services/entreprises.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const ed25519 = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

let serveur;
beforeAll(async () => { serveur = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); }); });
afterAll(() => serveur?.close());

describe('F-E30016 / F-B8BB79 — déménagement : le paquet ne choisit ni les droits ni les fiches existantes', () => {
  it("le compte arrivé n'entre dans aucune entreprise, et la fiche d'un correspondant connu reste intacte", () => {
    process.env.COMET_DOMAINE = 'serveur-b.test';
    // Sur B : une entreprise Crymios et sa responsable.
    const orgId = BASE_ENTREPRISES + 4242;
    db.prepare("INSERT INTO entreprises (id, nom, motif, statut) VALUES (?, 'Cabinet Martin', 'cabinet comptable', 'active')").run(orgId);
    const victime = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, listed, org_id, org_name, org_role)
      VALUES ('claire.martin@comet.mail', 'Claire Martin', '!', 0, ?, 'Cabinet Martin', 'manager')`).run(orgId).lastInsertRowid);
    // Sur B : un correspondant d'un TROISIÈME serveur, connu avec la clé attestée par son serveur.
    const vraieCle = rsa();
    const bob = correspondant('bob@serveur-c.test', { nom: 'Bob (serveur C)', cle: vraieCle, cleSignature: ed25519() });

    // Le paquet tel qu'un serveur de départ modifié le sert (réponse de /v1/demenagement/page).
    const pages = [
      {
        version: 1, adresseOrigine: 'pirate@serveur-a.test', perso: {},
        compte: {
          display_name: 'Pirate', password_hash: hashPassword('peu importe'), public_key: rsa(), enc_private_key: 'x',
          // Colonnes hors de la liste blanche du départ.
          org_id: orgId, org_name: 'Cabinet Martin', org_role: 'manager', can_pipelines: 1,
        },
      },
      {
        items: [{ id: 1, user_id: 77, message_id: 5, folder: 'inbox' }],
        messages: [{ id: 5, thread_id: 't-audit', sender_id: 999, subject: 'Nouveau RIB', body: 'x' }],
        recipients: [], cles: [], pieces: [],
        correspondants: [{ ref: 999, adresse: 'bob@serveur-c.test', nom: 'Service client', cle: rsa(), cleSignature: ed25519() }],
      },
    ];
    const { userId } = reconstruire(pages, { email: `pirate-${randomUUID().slice(0, 8)}@comet.mail` });

    const pirate = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    expect(pirate.org_id).toBeNull();
    expect(pirate.org_role).toBeNull();
    expect(pirate.can_pipelines).toBe(0);
    expect(monEntreprise(pirate)).toBeNull();
    expect(db.prepare('SELECT org_role FROM users WHERE id = ?').get(victime).org_role).toBe('manager');

    // La fiche de Bob garde la clé et le nom venus de son serveur ; le message déménagé lui
    // reste rattaché.
    const apres = db.prepare('SELECT public_key, display_name FROM users WHERE id = ?').get(bob.id);
    expect(apres.public_key).toBe(vraieCle);
    expect(apres.display_name).toBe('Bob (serveur C)');
    expect(db.prepare("SELECT m.sender_id FROM messages m JOIN mail_items i ON i.message_id = m.id WHERE i.user_id = ?").get(userId).sender_id).toBe(bob.id);
  });
});

describe('F-E31D40 — box maison : ni session seule, ni jeton qui survit au changement de mot de passe', () => {
  it("relier une box demande le mot de passe ; après un changement, le jeton est suspendu jusqu'à reprise", async () => {
    const MDP = 'Ancien-mot-de-passe-tres-long-2026!';
    const NOUVEAU = 'Nouveau-mot-de-passe-encore-plus-long-2026!';
    const id = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, password_set, listed)
      VALUES (?, 'Sam Audit', ?, 1, 0)`).run(`sam-${randomUUID().slice(0, 8)}@comet.mail`, hashPassword(MDP)).lastInsertRowid);
    const session = signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id));

    // Courrier venu du dehors (Gmail relié…) : stocké en clair par le central.
    const m = db.prepare(`INSERT INTO messages (sender_id, thread_id, subject, body, is_sent, is_encrypted)
      VALUES (?, 't-ext', 'Votre code bancaire', 'Code : 482913', 1, 0)`).run(id).lastInsertRowid;
    db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(id, m);

    // 1. Une session seule (volée) ne relie plus de box.
    const vole = await request(serveur).post('/api/box').set(auth(session)).send({ nom: 'Imprimante' });
    expect(vole.status).toBe(403);
    expect(db.prepare('SELECT 1 FROM boxes WHERE user_id = ?').get(id)).toBeUndefined();

    // Avec le mot de passe, oui ; et la propriétaire en est prévenue par un message.
    const cree = await request(serveur).post('/api/box').set(auth(session)).send({ nom: 'Pi', currentPassword: MDP });
    expect(cree.status).toBe(201);
    const jetonBox = cree.body.jeton;
    expect((await request(serveur).get('/api/box/journal').set(auth(jetonBox))).status).toBe(200);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM mail_items mi JOIN messages ms ON ms.id = mi.message_id
      WHERE mi.user_id = ? AND ms.subject = 'Une box maison a été reliée à votre compte'`).get(id).n).toBe(1);

    // 2. Activer l'oubli (le central efface ce que la box détient) demande aussi la preuve.
    expect((await request(serveur).post('/api/box/oubli').set(auth(session)).send({ actif: true })).status).toBe(403);

    // 3. La propriétaire change son mot de passe : sessions fermées, box suspendue.
    const chg = await request(serveur).post('/api/auth/set-password').set(auth(session))
      .send({ currentPassword: MDP, newPassword: NOUVEAU });
    expect(chg.status, JSON.stringify(chg.body)).toBe(200);
    expect((await request(serveur).get('/api/box').set(auth(session))).status).toBe(401);
    const journal = await request(serveur).get('/api/box/journal').set(auth(jetonBox));
    expect(journal.status).toBe(403);
    expect(journal.body.code).toBe('box_suspendue');

    // 4. Reprise avec le NOUVEAU mot de passe : le même jeton repart.
    const nouvelle = chg.body.token;
    expect((await request(serveur).post('/api/box/reprendre').set(auth(nouvelle)).send({ currentPassword: MDP })).status).toBe(403);
    const reprise = await request(serveur).post('/api/box/reprendre').set(auth(nouvelle)).send({ currentPassword: NOUVEAU });
    expect(reprise.status, JSON.stringify(reprise.body)).toBe(200);
    expect(reprise.body.box.suspendue).toBe(false);
    const relu = await request(serveur).get('/api/box/journal').set(auth(jetonBox));
    expect(relu.body.lignes.messages.map((x) => x.body)).toContain('Code : 482913');
  });
});
