// Domaine pro sur DEMANDE : le responsable demande, un administrateur du serveur décide.
// Et un domaine qui a servi à une organisation ne passe jamais à une autre.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';

const ORG_A = 9201;
const ORG_B = 9202;
let server;
const jeton = (email) => signToken(db.prepare('SELECT * FROM users WHERE email = ?').get(email));
const idDe = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
const sujets = (email) => db.prepare('SELECT m.subject FROM mail_items i JOIN messages m ON m.id = i.message_id WHERE i.user_id = ?').all(idDe(email)).map((r) => r.subject);
const en = (email) => ({
  get: (p) => request(server).get(`/api/org-mail${p}`).set('Authorization', `Bearer ${jeton(email)}`),
  post: (p, b) => request(server).post(`/api/org-mail${p}`).set('Authorization', `Bearer ${jeton(email)}`).send(b || {}),
  del: (p) => request(server).delete(`/api/org-mail${p}`).set('Authorization', `Bearer ${jeton(email)}`),
});
const MOTIF = 'Le nom de notre entreprise de menuiserie.';

beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  db.prepare("UPDATE users SET org_id = ?, org_role = 'manager', org_name = 'Acme' WHERE email = 'marc@comet.mail'").run(ORG_A);
  db.prepare("UPDATE users SET org_id = ?, org_role = 'manager', org_name = 'Autre' WHERE email = 'sophie@comet.mail'").run(ORG_B);
  db.prepare("UPDATE users SET is_admin = 1, org_id = NULL, org_role = NULL WHERE email = 'lea@comet.mail'").run();
  db.prepare("UPDATE users SET is_admin = 0 WHERE email IN ('marc@comet.mail', 'sophie@comet.mail')").run();
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

describe('Demande de domaine pro', () => {
  let demandeId;

  it('demande sans rien activer, et prévient les administrateurs', async () => {
    const sansMotif = await en('marc@comet.mail').post('/', { domain: 'acme' });
    expect(sansMotif.status).toBe(400); expect(sansMotif.body.code).toBe('motif_requis');
    const r = await en('marc@comet.mail').post('/', { domain: 'acme', motif: MOTIF });
    expect(r.status).toBe(202);
    expect(r.body.demande).toMatchObject({ domain: 'acme.mail', statut: 'en_attente', motif: MOTIF });
    demandeId = r.body.demande.id;
    const etat = (await en('marc@comet.mail').get('/')).body;
    expect(etat).toMatchObject({ enabled: false, domain: null, demande: { id: demandeId, statut: 'en_attente' } });
    expect(db.prepare('SELECT COUNT(*) AS n FROM aliases WHERE org_id = ?').get(ORG_A).n).toBe(0);
    expect(sujets('lea@comet.mail')).toContain('Demande de domaine : acme.mail');
  });

  it('réserve la décision aux administrateurs, et un nom demandé à une seule organisation', async () => {
    expect((await en('marc@comet.mail').get('/admin/demandes')).status).toBe(403);
    expect((await en('marc@comet.mail').post(`/admin/demandes/${demandeId}/accepter`)).status).toBe(403);
    const concurrent = await en('sophie@comet.mail').post('/', { domain: 'acme', motif: MOTIF });
    expect(concurrent.status).toBe(409);
    const liste = (await en('lea@comet.mail').get('/admin/demandes')).body.demandes;
    expect(liste[0]).toMatchObject({ id: demandeId, orgName: 'Acme', demandeur: { email: 'marc@comet.mail' } });
  });

  it('refuse avec une raison, transmise au demandeur', async () => {
    expect((await en('lea@comet.mail').post(`/admin/demandes/${demandeId}/refuser`, {})).status).toBe(400);
    const r = await en('lea@comet.mail').post(`/admin/demandes/${demandeId}/refuser`, { reponse: 'Nom trop générique.' });
    expect(r.status).toBe(200); expect(r.body.demande.statut).toBe('refusee');
    expect(sujets('marc@comet.mail')).toContain('Domaine refusé : acme.mail');
    expect((await en('lea@comet.mail').post(`/admin/demandes/${demandeId}/accepter`)).status).toBe(409); // déjà traitée
    expect((await en('marc@comet.mail').get('/')).body.demande).toMatchObject({ statut: 'refusee', reponse: 'Nom trop générique.' });
  });

  it('accepte : le domaine est activé et les adresses créées', async () => {
    const { body } = await en('marc@comet.mail').post('/', { domain: 'acme', motif: MOTIF });
    const r = await en('lea@comet.mail').post(`/admin/demandes/${body.demande.id}/accepter`);
    expect(r.status).toBe(200);
    const etat = (await en('marc@comet.mail').get('/')).body;
    expect(etat).toMatchObject({ enabled: true, domain: 'acme.mail', proEmail: 'marc@acme.mail' });
    expect(sujets('marc@comet.mail')).toContain('Domaine accepté : acme.mail');
  });

  it('un domaine rendu ne passe jamais à une autre organisation', async () => {
    // Changement de domaine : « acme.mail » quitte la table des domaines actifs…
    const { body } = await en('marc@comet.mail').post('/', { domain: 'acme-bois', motif: MOTIF });
    expect((await en('lea@comet.mail').post(`/admin/demandes/${body.demande.id}/accepter`)).status).toBe(200);
    expect((await en('marc@comet.mail').get('/')).body.domain).toBe('acme-bois.mail');
    // …mais reste attaché à l'organisation qui l'a eu.
    const autre = await en('sophie@comet.mail').post('/', { domain: 'acme', motif: MOTIF });
    expect(autre.status).toBe(409); expect(autre.body.error).toMatch(/déjà servi/);
    // Désactivé : pas davantage repris.
    expect((await en('marc@comet.mail').del('/')).status).toBe(200);
    expect((await en('sophie@comet.mail').post('/', { domain: 'acme-bois', motif: MOTIF })).status).toBe(409);
    // L'organisation d'origine peut le redemander.
    expect((await en('marc@comet.mail').post('/', { domain: 'acme', motif: MOTIF })).status).toBe(202);
    expect((await en('marc@comet.mail').del('/demande')).status).toBe(200);
    // L'annulée ne s'affiche plus : reste la dernière décidée (acme-bois, acceptée).
    expect((await en('marc@comet.mail').get('/')).body.demande).toMatchObject({ domain: 'acme-bois.mail', statut: 'acceptee' });
  });
});
