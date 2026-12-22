// QUOTA PAR ORGANISATION : un plafond commun aux fichiers et pièces jointes des membres.
//
// Ce que ce fichier doit trancher :
//   • sans réglage, RIEN ne change (un serveur existant ne découvre pas un plafond en se
//     mettant à jour) ;
//   • le plafond se compte sur l'organisation entière, pas compte par compte : deux membres
//     ne peuvent pas le dépasser à eux deux ;
//   • il suit l'appartenance actuelle : un membre qui part emporte sa place ;
//   • « 0 » pour une organisation veut dire « aucun plafond », même si le serveur en a un par
//     défaut, et une valeur absente ou vide n'est PAS lue comme 0 ;
//   • chaque réglage laisse une trace au journal d'administration.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { reserveTransfer, releaseTransfer, UPLOAD_LIMITS, limiteOrganisation, usageOrganisation, reglerLimiteCompte } from '../src/services/attachment-storage.js';

const ORG = 1_500_000_000 + Math.floor(Math.random() * 1_000_000);
const AUTRE_ORG = ORG + 1;
const reserves = [];
const defautInitial = UPLOAD_LIMITS.org;

function compte(orgId = null, extra = {}) {
  const email = `quota-org-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, org_id, org_name, is_admin) VALUES (?, ?, ?, ?, ?, ?)')
    .run(email, 'Membre', 'x', orgId, orgId ? 'Atelier Quota' : null, extra.admin ? 1 : 0).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, jeton: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const reserver = (userId, taille) => {
  const id = `qorg_${randomUUID().replace(/-/g, '')}`;
  reserveTransfer(id, userId, taille);
  reserves.push(id);
  return id;
};
const refus = (userId, taille) => {
  try { reserver(userId, taille); return null; } catch (e) { return e; }
};
const auth = (c) => ({ Authorization: `Bearer ${c.jeton}` });

let admin;
beforeAll(() => { admin = compte(null, { admin: true }); });
afterEach(() => {
  for (const id of reserves.splice(0)) releaseTransfer(id);
  db.prepare('DELETE FROM org_quota WHERE org_id IN (?, ?)').run(ORG, AUTRE_ORG);
  UPLOAD_LIMITS.org = defautInitial;
});
afterAll(() => { db.prepare('UPDATE users SET org_id = NULL WHERE org_id IN (?, ?)').run(ORG, AUTRE_ORG); });

describe('le plafond commun', () => {
  it('sans réglage, il n’y en a pas', () => {
    expect(defautInitial).toBe(0);
    const a = compte(ORG);
    expect(limiteOrganisation(ORG)).toEqual({ octets: 0, parDefaut: true });
    expect(refus(a.id, 5000)).toBeNull();
  });

  it('se partage entre les membres : à deux, on ne le dépasse pas', () => {
    const a = compte(ORG); const b = compte(ORG); const dehors = compte(AUTRE_ORG);
    db.prepare('INSERT INTO org_quota (org_id, octets) VALUES (?, 1000)').run(ORG);
    reserver(a.id, 600);
    const e = refus(b.id, 500);
    expect(e?.status).toBe(413);
    expect(e?.code).toBe('quota_organisation');
    expect(refus(b.id, 400)).toBeNull();
    expect(usageOrganisation(ORG)).toBe(1000);
    // Une autre organisation n'est pas concernée.
    expect(refus(dehors.id, 5000)).toBeNull();
  });

  it('suit l’appartenance : un membre qui part emporte sa place', () => {
    const a = compte(ORG); const b = compte(ORG);
    db.prepare('INSERT INTO org_quota (org_id, octets) VALUES (?, 1000)').run(ORG);
    reserver(a.id, 900);
    expect(refus(b.id, 500)?.code).toBe('quota_organisation');
    db.prepare('UPDATE users SET org_id = NULL WHERE id = ?').run(a.id);
    expect(refus(b.id, 500)).toBeNull();
  });

  it('le défaut du serveur s’applique, et 0 pour une organisation le lève', () => {
    UPLOAD_LIMITS.org = 1000;
    const a = compte(ORG);
    expect(refus(a.id, 1500)?.code).toBe('quota_organisation');
    db.prepare('INSERT INTO org_quota (org_id, octets) VALUES (?, 0)').run(ORG);
    expect(limiteOrganisation(ORG)).toEqual({ octets: 0, parDefaut: false });
    expect(refus(a.id, 1500)).toBeNull();
  });

  it('le quota de chaque compte reste en vigueur sous le plafond commun', () => {
    const a = compte(ORG);
    reglerLimiteCompte(4000);
    try {
      db.prepare('INSERT INTO org_quota (org_id, octets) VALUES (?, ?)').run(ORG, 4000 * 4);
      expect(refus(a.id, 4001)?.status).toBe(413);
    } finally { reglerLimiteCompte(null); }
  });
});

describe('le réglage par l’administration', () => {
  const regler = (c, orgId, corps) => request(app).put(`/api/admin/organisations/${orgId}/quota`).set(auth(c)).send(corps);

  it('liste les organisations avec leur place et leur plafond', async () => {
    const a = compte(ORG);
    reserver(a.id, 700);
    const r = await request(app).get('/api/admin/organisations').set(auth(admin));
    expect(r.status).toBe(200);
    const org = r.body.organisations.find((o) => o.id === ORG);
    expect(org).toMatchObject({ nom: 'Atelier Quota', origine: 'externe', utilise: 700, limite: 0, parDefaut: true });
    expect(org.membres).toBeGreaterThanOrEqual(1);
  });

  it('règle, puis rend au défaut, et le note au journal', async () => {
    compte(ORG);
    const r = await regler(admin, ORG, { octets: 50 * 1024 ** 3 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ limite: 50 * 1024 ** 3, parDefaut: false });
    const r2 = await regler(admin, ORG, { octets: null });
    expect(r2.body).toMatchObject({ limite: 0, parDefaut: true });
    const journal = db.prepare("SELECT detail FROM admin_journal WHERE action = 'organisation:quota' ORDER BY id DESC LIMIT 2").all().map((e) => e.detail);
    expect(journal[0]).toMatch(/Atelier Quota : défaut du serveur/);
    expect(journal[1]).toMatch(/Atelier Quota : 50\.0 Go/);
  });

  it('une valeur vide ou illisible n’est pas lue comme « aucun plafond »', async () => {
    compte(ORG);
    await regler(admin, ORG, { octets: 1000 });
    for (const corps of [{ octets: '' }, { octets: '0' }, {}, { octets: -1 }, { octets: 1.5 }]) {
      expect((await regler(admin, ORG, corps)).status).toBe(400);
    }
    expect(limiteOrganisation(ORG).octets).toBe(1000);
  });

  it('refuse une organisation inconnue et un compte qui n’est pas administrateur', async () => {
    expect((await regler(admin, 987_654_321, { octets: 1000 })).status).toBe(404);
    const membre = compte(ORG);
    expect((await regler(membre, ORG, { octets: 1000 })).status).toBe(403);
  });
});

describe('ce que voit un membre', () => {
  it('l’état de ses fichiers montre le plafond commun quand il y en a un', async () => {
    const a = compte(ORG);
    expect((await request(app).get('/api/fichiers/quota').set(auth(a))).body.organisation).toBeUndefined();
    db.prepare('INSERT INTO org_quota (org_id, octets) VALUES (?, 1000)').run(ORG);
    reserver(a.id, 300);
    const q = (await request(app).get('/api/fichiers/quota').set(auth(a))).body;
    expect(q.organisation).toEqual({ nom: 'Atelier Quota', utilise: 300, limite: 1000 });
  });
});
