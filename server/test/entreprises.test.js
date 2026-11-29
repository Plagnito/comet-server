// Entreprises créées dans Crymios, sans Atlas : demande, décision d'un administrateur,
// invitations acceptées localement, départ, et la synchro Atlas qui ne les écrase pas.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { BASE_ENTREPRISES } from '../src/services/entreprises.js';

let server;
const compte = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const jeton = (email) => signToken(compte(email));
const sujets = (email) => db.prepare('SELECT m.subject FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ?').all(compte(email).id).map((r) => r.subject);
const en = (email) => ({
  get: (p) => request(server).get(`/api${p}`).set('Authorization', `Bearer ${jeton(email)}`),
  post: (p, b) => request(server).post(`/api${p}`).set('Authorization', `Bearer ${jeton(email)}`).send(b || {}),
  del: (p) => request(server).delete(`/api${p}`).set('Authorization', `Bearer ${jeton(email)}`),
});
const MOTIF = 'Une menuiserie familiale de trois personnes.';

beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  db.prepare("UPDATE users SET is_admin = 1, org_id = NULL, org_role = NULL, org_name = NULL WHERE email = 'lea@comet.mail'").run();
  db.prepare("UPDATE users SET is_admin = 0, org_id = NULL, org_role = NULL, org_name = NULL WHERE email IN ('marc@comet.mail', 'sophie@comet.mail')").run();
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

describe('Entreprises Crymios', () => {
  let id;

  it('se demande, sans rien créer avant la décision', async () => {
    expect((await en('marc@comet.mail').post('/entreprises/demande', { nom: 'Menuiserie Acme' })).body.code).toBe('motif_requis');
    expect((await en('marc@comet.mail').post('/entreprises/demande', { nom: 'Crymios Pro', motif: MOTIF })).body.code).toBe('nom_reserve');
    const r = await en('marc@comet.mail').post('/entreprises/demande', { nom: 'Menuiserie Acme', motif: MOTIF });
    expect(r.status).toBe(202);
    id = r.body.demande.id;
    expect(id).toBeGreaterThanOrEqual(BASE_ENTREPRISES);
    expect(compte('marc@comet.mail').org_id).toBeNull();
    expect(sujets('lea@comet.mail')).toContain('Demande d’entreprise : Menuiserie Acme');
    // Même nom (casse et accents mis à part) : refusé tant que la première existe.
    expect((await en('sophie@comet.mail').post('/entreprises/demande', { nom: 'MENUISERIE acme', motif: MOTIF })).status).toBe(409);
  });

  it('seul un administrateur décide ; accepter fait du demandeur le responsable', async () => {
    expect((await en('marc@comet.mail').post(`/entreprises/admin/demandes/${id}/accepter`)).status).toBe(403);
    const r = await en('lea@comet.mail').post(`/entreprises/admin/demandes/${id}/accepter`);
    expect(r.status).toBe(200);
    expect(compte('marc@comet.mail')).toMatchObject({ org_id: id, org_name: 'Menuiserie Acme', org_role: 'manager' });
    expect(sujets('marc@comet.mail')).toContain('Entreprise créée : Menuiserie Acme');
    expect((await en('marc@comet.mail').get('/entreprises')).body.entreprise).toMatchObject({ id, nom: 'Menuiserie Acme', role: 'manager' });
  });

  it('invite sans compte extérieur, et l’invitation s’accepte localement', async () => {
    const inv = await en('marc@comet.mail').post('/invites', { email: 'sophie' });
    expect(inv.status).toBe(201);
    const acc = await en('sophie@comet.mail').post(`/invites/${inv.body.invite.id}/accept`);
    expect(acc.status).toBe(200);
    expect(compte('sophie@comet.mail')).toMatchObject({ org_id: id, org_role: 'member' });
    const membres = (await en('marc@comet.mail').get('/entreprises')).body.entreprise.membres.map((m) => m.email);
    expect(membres).toEqual(expect.arrayContaining(['marc@comet.mail', 'sophie@comet.mail']));
  });


  it('un domaine .mail se demande comme pour toute organisation', async () => {
    const r = await en('marc@comet.mail').post('/org-mail', { domain: 'menuiserie-acme', motif: MOTIF });
    expect(r.status).toBe(202);
  });

  it('le dernier responsable ne part pas en laissant des membres ; il peut retirer, nommer, partir', async () => {
    const r = await en('marc@comet.mail').post('/entreprises/quitter');
    expect(r.status).toBe(409); expect(r.body.code).toBe('dernier_responsable');
    expect((await en('sophie@comet.mail').post(`/entreprises/membres/${compte('marc@comet.mail').id}/retirer`)).status).toBe(403);
    expect((await en('marc@comet.mail').post(`/entreprises/membres/${compte('sophie@comet.mail').id}/responsable`)).status).toBe(200);
    expect((await en('marc@comet.mail').post('/entreprises/quitter')).status).toBe(200);
    expect(compte('marc@comet.mail').org_id).toBeNull();
    // Sophie, seule et responsable, part : l'entreprise est fermée.
    const fin = await en('sophie@comet.mail').post('/entreprises/quitter');
    expect(fin.body).toMatchObject({ ok: true, ferme: true });
    expect(db.prepare('SELECT statut FROM entreprises WHERE id = ?').get(id).statut).toBe('fermee');
  });

  it('refuse avec une raison transmise', async () => {
    const r = await en('sophie@comet.mail').post('/entreprises/demande', { nom: 'Atelier Sophie', motif: MOTIF });
    expect((await en('lea@comet.mail').post(`/entreprises/admin/demandes/${r.body.demande.id}/refuser`, {})).status).toBe(400);
    expect((await en('lea@comet.mail').post(`/entreprises/admin/demandes/${r.body.demande.id}/refuser`, { reponse: 'Doublon.' })).status).toBe(200);
    expect((await en('sophie@comet.mail').get('/entreprises')).body.demande).toMatchObject({ statut: 'refusee', reponse: 'Doublon.' });
    expect(sujets('sophie@comet.mail')).toContain('Entreprise refusée : Atelier Sophie');
  });
});
