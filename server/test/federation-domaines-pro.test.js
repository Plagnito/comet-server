// Fédération active + adresses pro hébergées ICI (alias ou liste en « @entreprise.mail ») :
// elles doivent se résoudre localement, jamais partir chercher un serveur « entreprise.mail »
// qui n'existe pas. Régression trouvée le 29/11/2026 en activant la fédération en prod :
// tout domaine hors des domaines maison passait pour un AUTRE serveur, sauf s'il désignait
// exactement un compte ; un alias ou une liste pro n'était donc plus joignable (la rédaction
// refuse d'envoyer quand la fédération signale une erreur, pour ne jamais partir en clair).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { generateKeyPairSync } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';

const login = async (email) => (await request(app).post('/api/auth/login').send({ email, password: 'comet1234' })).body.token;
const cle = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

let leaToken, marc, sophie;
const avant = process.env.COMET_DOMAINE;

beforeAll(async () => {
  leaToken = await login('lea@comet.mail');
  marc = db.prepare("SELECT id FROM users WHERE email = 'marc@comet.mail'").get();
  sophie = db.prepare("SELECT id FROM users WHERE email = 'sophie@comet.mail'").get();
  for (const u of [marc, sophie]) db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(cle(), u.id);
  db.prepare("INSERT INTO aliases (owner_id, alias_email, label) VALUES (?, 'support@entreprise.mail', 'Adresse pro')").run(marc.id);
  const g = db.prepare("INSERT INTO groups (owner_id, name, group_email) VALUES (?, 'Équipe', 'equipe@entreprise.mail')").run(marc.id);
  for (const u of [marc, sophie]) db.prepare('INSERT INTO group_members (group_id, member_id) VALUES (?, ?)').run(g.lastInsertRowid, u.id);
  db.prepare("INSERT INTO org_mail_domains (org_id, domain) VALUES (987654, 'entreprise.mail')").run();
  process.env.COMET_DOMAINE = 'serveur-ici.test';
});
afterAll(() => { if (avant === undefined) delete process.env.COMET_DOMAINE; else process.env.COMET_DOMAINE = avant; });

const destinataires = (emails) => request(app).get(`/api/users/recipients?emails=${encodeURIComponent(emails)}`).set('Authorization', `Bearer ${leaToken}`);

describe('Fédération active : adresses pro hébergées ici', () => {
  it('un alias pro se résout vers son propriétaire, sans fédération', async () => {
    const r = await destinataires('support@entreprise.mail');
    expect(r.status).toBe(200);
    expect(r.body.federationErrors).toEqual([]);
    expect(r.body.recipients.map((x) => x.email)).toEqual(['support@entreprise.mail']);
  });

  it('une liste pro se résout vers ses membres, sans fédération', async () => {
    const r = await destinataires('equipe@entreprise.mail');
    expect(r.status).toBe(200);
    expect(r.body.federationErrors).toEqual([]);
    expect(r.body.recipients.map((x) => x.email).sort()).toEqual(['marc@comet.mail', 'sophie@comet.mail']);
  });

  it('une faute de frappe sur un domaine pro d\'ici reste « inconnue », sans fédération', async () => {
    const r = await destinataires('suport@entreprise.mail');
    expect(r.status).toBe(200);
    expect(r.body.federationErrors).toEqual([]);
    expect(r.body.unknown).toEqual(['suport@entreprise.mail']);
  });

  it('une adresse d\'un domaine inconnu ici reste traitée comme distante', async () => {
    const r = await destinataires('quelquun@autre-serveur.test');
    expect(r.status).toBe(200);
    expect(r.body.recipients).toEqual([]);
    // Pas de serveur à cette adresse : erreur de fédération ou adresse inconnue, jamais une clé.
    expect(r.body.federationErrors.length + r.body.unknown.length).toBe(1);
  });
});
