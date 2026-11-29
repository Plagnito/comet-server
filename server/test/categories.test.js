// Catégories de courrier : tri automatique par règle + conservation (suppression ou
// déplacement après N jours).
//
// Ce que ces tests protègent :
//   • une règle qui vise une catégorie range bien le message à l'arrivée, y compris le
//     courrier EXTERNE (dont le compte expéditeur est le « facteur » technique) ;
//   • une règle « objet » ne lit JAMAIS un message chiffré (loi E2EE-COMPUTE) ;
//   • l'âge se compte depuis l'entrée dans la catégorie, pas depuis l'envoi ;
//   • les messages étoilés échappent à la conservation quand on le demande ;
//   • on ne peut ni lister ni viser la catégorie d'un autre ;
//   • supprimer une catégorie ne perd aucun message.
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { applyRules } from '../src/services/rules.js';
import { runRetention } from '../src/services/categories.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const userByEmail = (e) => db.prepare('SELECT * FROM users WHERE email = ?').get(e);

let lea, marc, leaToken, marcToken;

// Dépose un message dans la boîte de `dest` et applique les règles comme la livraison réelle.
function livrer(dest, { sender, subject = 'Bonjour', fromEmail = null, encrypted = false }) {
  const m = db.prepare(`
    INSERT INTO messages (sender_id, thread_id, subject, body, is_sent, is_encrypted, from_email, sent_at)
    VALUES (?, ?, ?, 'corps', 1, ?, ?, datetime('now'))
  `).run(sender.id, randomUUID(), encrypted ? '' : subject, encrypted ? 1 : 0, fromEmail);
  const it = db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(dest.id, m.lastInsertRowid);
  const itemId = Number(it.lastInsertRowid);
  applyRules(dest.id, sender.id, itemId);
  return itemId;
}
const item = (id) => db.prepare('SELECT * FROM mail_items WHERE id = ?').get(id);
// Recule l'entrée dans le dossier de `jours` jours (simule le temps qui passe).
const vieillir = (id, jours) =>
  db.prepare(`UPDATE mail_items SET folder_at = datetime('now', ?) WHERE id = ?`).run(`-${jours} days`, id);

beforeAll(() => {
  lea = userByEmail('lea@comet.mail');
  marc = userByEmail('marc@comet.mail');
  expect(lea && marc).toBeTruthy();
  leaToken = signToken(lea);
  marcToken = signToken(marc);
});

describe('catégories de courrier', () => {
  let newsletters, aLire;

  it('crée des catégories et refuse les doublons et les conservations invalides', async () => {
    let r = await request(app).post('/api/categories').set(auth(leaToken)).send({ name: 'À lire', color: '#22aa66' });
    expect(r.status).toBe(201);
    aLire = r.body.category;
    expect(aLire.folder).toBe(`cat:${aLire.id}`);
    expect(aLire.retentionDays).toBeNull();

    r = await request(app).post('/api/categories').set(auth(leaToken))
      .send({ name: 'Newsletters', retentionDays: 30, retentionAction: 'trash' });
    expect(r.status).toBe(201);
    newsletters = r.body.category;
    expect(newsletters.retentionAction).toBe('trash');
    expect(newsletters.keepStarred).toBe(true);

    r = await request(app).post('/api/categories').set(auth(leaToken)).send({ name: 'newsletters' });
    expect(r.status).toBe(409);
    r = await request(app).post('/api/categories').set(auth(leaToken)).send({ name: 'X', retentionDays: -3, retentionAction: 'trash' });
    expect(r.status).toBe(400);
    r = await request(app).post('/api/categories').set(auth(leaToken)).send({ name: 'Y', retentionDays: 5, retentionAction: 'move', retentionTarget: 'cat:999999' });
    expect(r.status).toBe(400);
    r = await request(app).patch(`/api/categories/${aLire.id}`).set(auth(leaToken)).send({ retentionDays: 3, retentionAction: 'move', retentionTarget: aLire.folder });
    expect(r.status).toBe(400); // vers elle-même
  });

  it('une règle range le courrier entrant dans une catégorie, externe compris', async () => {
    let r = await request(app).post('/api/rules').set(auth(leaToken)).send({ matchFrom: '@lettres.example', actionFolder: newsletters.folder });
    expect(r.status).toBe(201);
    expect(r.body.rule.actionFolder).toBe(newsletters.folder);

    // Courrier externe : le compte expéditeur est un autre (ici marc joue le facteur),
    // seule l'adresse affichée dit qui écrit vraiment.
    const ext = livrer(lea, { sender: marc, fromEmail: 'infos@lettres.example' });
    expect(item(ext).folder).toBe(newsletters.folder);
    // Un autre expéditeur reste en boîte de réception.
    const autre = livrer(lea, { sender: marc, fromEmail: 'ami@ailleurs.example' });
    expect(item(autre).folder).toBe('inbox');

    const liste = await request(app).get(`/api/mail?folder=${newsletters.folder}`).set(auth(leaToken));
    expect(liste.body.folder).toBe(newsletters.folder);
    expect(liste.body.items.map((i) => i.itemId)).toContain(ext);
    const counts = await request(app).get('/api/mail/counts').set(auth(leaToken));
    expect(counts.body.counts[newsletters.folder].total).toBeGreaterThanOrEqual(1);
  });

  it('une règle « objet » ne touche jamais un message chiffré', async () => {
    const r = await request(app).post('/api/rules').set(auth(leaToken)).send({ matchSubject: 'Facture', actionFolder: aLire.folder });
    expect(r.status).toBe(201);
    const clair = livrer(lea, { sender: marc, subject: 'Votre facture de novembre' });
    expect(item(clair).folder).toBe(aLire.folder);
    const chiffre = livrer(lea, { sender: marc, subject: 'Facture', encrypted: true });
    expect(item(chiffre).folder).toBe('inbox');
  });

  it("la conservation compte depuis l'entrée dans la catégorie et épargne les étoilés", () => {
    const jeune = livrer(lea, { sender: marc, fromEmail: 'a@lettres.example' });
    const vieux = livrer(lea, { sender: marc, fromEmail: 'b@lettres.example' });
    const vieuxEtoile = livrer(lea, { sender: marc, fromEmail: 'c@lettres.example' });
    db.prepare('UPDATE mail_items SET is_starred = 1 WHERE id = ?').run(vieuxEtoile);
    // Le message a été ENVOYÉ il y a longtemps, mais vient d'entrer dans la catégorie :
    // il doit rester. (sent_at et created_at anciens, folder_at récent.)
    db.prepare("UPDATE mail_items SET created_at = datetime('now', '-90 days') WHERE id = ?").run(jeune);
    vieillir(vieux, 31);
    vieillir(vieuxEtoile, 31);
    db.prepare("UPDATE mail_items SET folder_at = datetime('now', '-1 days') WHERE id = ?").run(jeune);

    expect(runRetention({ userId: lea.id })).toBeGreaterThanOrEqual(1);
    expect(item(vieux).folder).toBe('trash');
    expect(item(vieuxEtoile).folder).toBe(newsletters.folder);
    expect(item(jeune).folder).toBe(newsletters.folder);
  });

  it('la conservation peut déplacer vers une autre catégorie, et l’âge repart de zéro', async () => {
    const r = await request(app).patch(`/api/categories/${aLire.id}`).set(auth(leaToken))
      .send({ retentionDays: 7, retentionAction: 'move', retentionTarget: newsletters.folder });
    expect(r.status).toBe(200);
    expect(r.body.category.retentionTarget).toBe(newsletters.folder);

    const m = livrer(lea, { sender: marc, subject: 'Facture ancienne' });
    expect(item(m).folder).toBe(aLire.folder);
    vieillir(m, 8);
    runRetention({ userId: lea.id });
    const apres = item(m);
    expect(apres.folder).toBe(newsletters.folder);
    // Le trigger a remis la date d'entrée à maintenant : la corbeille à 30 jours de
    // « Newsletters » ne doit PAS l'emporter dans le même passage.
    runRetention({ userId: lea.id });
    expect(item(m).folder).toBe(newsletters.folder);
  });

  it("on ne peut ni lister, ni viser, ni modifier la catégorie d'un autre", async () => {
    let r = await request(app).get(`/api/mail?folder=${newsletters.folder}`).set(auth(marcToken));
    expect(r.body.folder).toBe('inbox');
    r = await request(app).post('/api/rules').set(auth(marcToken)).send({ matchFrom: 'x@y.z', actionFolder: newsletters.folder });
    expect(r.status).toBe(400);
    r = await request(app).patch(`/api/categories/${newsletters.id}`).set(auth(marcToken)).send({ name: 'Pirate' });
    expect(r.status).toBe(404);
    const marcItem = livrer(marc, { sender: lea, subject: 'Salut' });
    r = await request(app).patch(`/api/mail/${marcItem}`).set(auth(marcToken)).send({ folder: newsletters.folder });
    expect(r.status).toBe(400);
    expect(item(marcItem).folder).toBe('inbox');
  });

  it('le déplacement manuel vers sa catégorie fonctionne', async () => {
    const m = livrer(lea, { sender: marc, subject: 'À ranger' });
    const r = await request(app).patch(`/api/mail/${m}`).set(auth(leaToken)).send({ folder: aLire.folder });
    expect(r.status).toBe(200);
    expect(item(m).folder).toBe(aLire.folder);
    expect(item(m).folder_at).toBeTruthy();
  });

  it('« appliquer aux messages existants » range la boîte de réception actuelle', async () => {
    const r1 = await request(app).post('/api/rules').set(auth(leaToken)).send({ matchFrom: 'ancien@vieux.example' });
    const rule = r1.body.rule;
    const m = livrer(lea, { sender: marc, fromEmail: 'ancien@vieux.example' });
    expect(item(m).folder).toBe('inbox');
    await request(app).patch(`/api/rules/${rule.id}`).set(auth(leaToken)).send({ actionFolder: aLire.folder });
    const r = await request(app).post(`/api/rules/${rule.id}/apply`).set(auth(leaToken));
    expect(r.status).toBe(200);
    expect(r.body.moved).toBe(1);
    expect(item(m).folder).toBe(aLire.folder);
  });

  it('supprimer une catégorie renvoie ses messages en boîte de réception et désarme ce qui la visait', async () => {
    const dedans = db.prepare('SELECT id FROM mail_items WHERE user_id = ? AND folder = ?').all(lea.id, newsletters.folder).map((x) => x.id);
    expect(dedans.length).toBeGreaterThan(0);
    const r = await request(app).delete(`/api/categories/${newsletters.id}`).set(auth(leaToken));
    expect(r.status).toBe(200);
    expect(r.body.returnedToInbox).toBe(dedans.length);
    for (const id of dedans) expect(item(id).folder).toBe('inbox');
    const regle = db.prepare("SELECT * FROM mail_rules WHERE user_id = ? AND match_from = '@lettres.example'").get(lea.id);
    expect(regle.action_folder).toBeNull();
    const cat = db.prepare('SELECT * FROM mail_categories WHERE id = ?').get(aLire.id);
    expect(cat.retention_action).toBeNull();
  });
});
