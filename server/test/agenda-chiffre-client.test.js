// Le module de l'appareil (client/src/agenda-chiffre.js) contre le VRAI serveur : sceller,
// ouvrir, et chiffrer une fois ce qui était encore en clair, sans toucher aux réponses des invités.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import * as cc from '../../client/src/crypto.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';

// L'appareil parle au serveur par client/src/api.js : ici, il parle au serveur de test.
let jeton = null;
vi.mock('../../client/src/api.js', () => {
  const appel = (m) => async (chemin, corps) => {
    const r = await request(app)[m](`/api${chemin}`).set('Authorization', `Bearer ${jeton}`).send(corps);
    if (r.status >= 400) throw Object.assign(new Error(r.body?.error || String(r.status)), { status: r.status });
    return r.body;
  };
  return { api: { get: appel('get'), post: appel('post'), patch: appel('patch'), del: appel('delete') } };
});
const { sceller, dechiffrerTout, chiffrerAncien, CHAMPS_EVENEMENT, CHAMPS_TACHE } = await import('../../client/src/agenda-chiffre.js');

const comptes = {};
async function preparer(email) {
  const kp = await cc.generateKeyPair();
  const pub = await cc.exportPublicKey(kp);
  db.prepare('UPDATE users SET public_key = ? WHERE email = ?').run(pub, email);
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  return { id: u.id, email, publicKey: pub, privee: kp.privateKey, jeton: signToken(u) };
}

beforeAll(async () => {
  comptes.sophie = await preparer('sophie@comet.mail');
  comptes.marc = await preparer('marc@comet.mail');
});
afterAll(() => { jeton = null; });

describe("le module de l'appareil", () => {
  it('scelle pour soi et un invité ; une adresse sans compte est signalée', async () => {
    jeton = comptes.sophie.jeton;
    const moi = { email: comptes.sophie.email, publicKey: comptes.sophie.publicKey };
    const { chiffre, sansCle } = await sceller({ title: 'Déjeuner fournisseur', description: '', location: '' },
      { moi, autres: ['marc@comet.mail', 'inconnu@comet.mail'] });
    expect(sansCle).toEqual(['inconnu@comet.mail']);
    const r = await request(app).post('/api/calendar').set('Authorization', `Bearer ${jeton}`)
      .send({ chiffre, startsAt: '2032-01-10T12:00', endsAt: '2032-01-10T13:00', invitees: ['marc@comet.mail'] });
    expect(r.status).toBe(201);
    jeton = comptes.marc.jeton;
    const vus = await request(app).get('/api/calendar?from=2032-01-01&to=2032-01-31').set('Authorization', `Bearer ${jeton}`);
    const [ev] = await dechiffrerTout(vus.body.events, comptes.marc.privee, CHAMPS_EVENEMENT);
    expect(ev).toMatchObject({ title: 'Déjeuner fournisseur', e2ee: true });
  });

  it('chiffre une fois les anciens événements et tâches, réponses des invités intactes', async () => {
    jeton = comptes.sophie.jeton;
    const ev = Number(db.prepare("INSERT INTO events (owner_id, title, description, location, starts_at, ends_at) VALUES (?, 'Ancien rendez-vous', 'détails', 'Paris', '2032-02-01T09:00', '2032-02-01T10:00')")
      .run(comptes.sophie.id).lastInsertRowid);
    db.prepare("INSERT INTO event_invites (event_id, user_id, status) VALUES (?, ?, 'accepted')").run(ev, comptes.marc.id);
    const t = Number(db.prepare("INSERT INTO tasks (owner_id, title, notes) VALUES (?, 'Ancienne tâche', 'à faire')").run(comptes.sophie.id).lastInsertRowid);

    const evenements = (await request(app).get('/api/calendar?from=2032-02-01&to=2032-02-28').set('Authorization', `Bearer ${jeton}`)).body.events;
    const taches = (await request(app).get('/api/tasks').set('Authorization', `Bearer ${jeton}`)).body.tasks;
    const moi = { email: comptes.sophie.email, publicKey: comptes.sophie.publicKey };
    expect(await chiffrerAncien({ evenements, taches }, moi)).toBeGreaterThanOrEqual(2);

    expect(db.prepare('SELECT title, description, location FROM events WHERE id = ?').get(ev)).toEqual({ title: '', description: '', location: '' });
    expect(db.prepare('SELECT title FROM tasks WHERE id = ?').get(t).title).toBe('');
    expect(db.prepare('SELECT status FROM event_invites WHERE event_id = ? AND user_id = ?').get(ev, comptes.marc.id).status).toBe('accepted');

    const apres = (await request(app).get('/api/calendar?from=2032-02-01&to=2032-02-28').set('Authorization', `Bearer ${jeton}`)).body.events;
    const [ouvert] = await dechiffrerTout(apres.filter((e) => e.id === ev), comptes.sophie.privee, CHAMPS_EVENEMENT);
    expect(ouvert).toMatchObject({ title: 'Ancien rendez-vous', description: 'détails', location: 'Paris' });
    // L'invité aussi peut le lire.
    jeton = comptes.marc.jeton;
    const deMarc = (await request(app).get('/api/calendar?from=2032-02-01&to=2032-02-28').set('Authorization', `Bearer ${jeton}`)).body.events;
    expect((await dechiffrerTout(deMarc.filter((e) => e.id === ev), comptes.marc.privee, CHAMPS_EVENEMENT))[0].title).toBe('Ancien rendez-vous');
    jeton = comptes.sophie.jeton;
    const t2 = (await request(app).get('/api/tasks').set('Authorization', `Bearer ${jeton}`)).body.tasks;
    expect((await dechiffrerTout(t2.filter((x) => x.id === t), comptes.sophie.privee, CHAMPS_TACHE))[0].title).toBe('Ancienne tâche');
  });

  it('sans clé, un élément chiffré se montre « Contenu chiffré » au lieu de casser la liste', async () => {
    const [x] = await dechiffrerTout([{ id: 1, title: '', chiffre: { v: 1, ct: 'AA', iv: 'AA', cle: null } }], comptes.sophie.privee, CHAMPS_TACHE);
    expect(x).toMatchObject({ title: 'Contenu chiffré', illisible: true });
  });
});
