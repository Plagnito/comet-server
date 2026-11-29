// Domaines pro d'organisation (<org>.mail) : aucun ne peut usurper le domaine maison ni un
// nom réservé. Avant ce garde-fou, un responsable pouvait choisir « crymios » et créer
// securite@crymios.mail pour un membre.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { domaineInterdit, rattraperDomainesInterdits } from '../src/services/orgmail.js';

const ORG = 9101;
let server;
let jeton;
beforeAll(async () => {
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  db.prepare("UPDATE users SET org_id = ?, org_role = 'manager', org_name = 'Acme' WHERE email = 'marc@comet.mail'").run(ORG);
  jeton = signToken(db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get());
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

const choisir = (domain) => request(server).post('/api/org-mail').set('Authorization', `Bearer ${jeton}`).send({ domain, motif: 'Le nom de notre entreprise.' });

describe('Domaines pro réservés', () => {
  it('refuse le domaine maison, ses sosies et les noms qui le contiennent', async () => {
    for (const d of ['crymios', 'crymios.mail', 'comet', 'c0met', 'crym1os', 'crymios-support', 'equipe-plagnito', 'support', 'securite', 'impots', 'g00gle', 'no-reply']) {
      const r = await choisir(d);
      expect(r.status, d).toBe(400);
      expect(r.body.error, d).toMatch(/réservé/);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM org_mail_domains WHERE org_id = ?').get(ORG).n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE org_id = ? AND alias_email LIKE '%@crymios.mail'").get(ORG).n).toBe(0);
  });

  it('accepte un nom ordinaire', async () => {
    expect(domaineInterdit('acme')).toBeNull();
    expect(domaineInterdit('cometa')).toBeNull(); // contenir « comet » n'est pas usurper le service
    const r = await choisir('acme'); // depuis le 29/11 : une DEMANDE, décidée par un administrateur
    expect(r.status).toBe(202);
    expect(r.body.demande.domain).toBe('acme.mail');
  });

  it('désactive au démarrage un domaine qui usurpait déjà le service, et seulement celui-là', () => {
    db.prepare("INSERT INTO org_mail_domains (org_id, domain, enabled) VALUES (9102, 'crymios.mail', 1), (9103, 'support.mail', 1)").run();
    const marc = db.prepare("SELECT id FROM users WHERE email = 'marc@comet.mail'").get();
    db.prepare("INSERT INTO aliases (owner_id, alias_email, label, org_id) VALUES (?, 'securite@crymios.mail', 'Adresse pro', 9102)").run(marc.id);
    expect(rattraperDomainesInterdits()).toEqual(['crymios.mail']);
    expect(db.prepare('SELECT enabled FROM org_mail_domains WHERE org_id = 9102').get().enabled).toBe(0);
    expect(db.prepare("SELECT 1 FROM aliases WHERE alias_email = 'securite@crymios.mail'").get()).toBeUndefined();
    // Nom réservé mais pas le service : laissé en place (signalé dans le journal).
    expect(db.prepare('SELECT enabled FROM org_mail_domains WHERE org_id = 9103').get().enabled).toBe(1);

  });
});
