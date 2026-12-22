// Agenda et tâches chiffrés de bout en bout : le serveur range l'enveloppe et ne rend à chacun
// que sa clé. Le chiffrement est le VRAI (client/src/crypto.js, exécuté dans Node).
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import * as cc from '../../client/src/crypto.js';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { runReminderTick } from '../src/services/reminders.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const SECRET = 'Rendez-vous chez le notaire — dossier Martin';
const comptes = {};

async function preparer(email) {
  const kp = await cc.generateKeyPair();
  const pub = await cc.exportPublicKey(kp);
  db.prepare('UPDATE users SET public_key = ? WHERE email = ?').run(pub, email);
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  return { id: u.id, email, pub, privee: kp.privateKey, jeton: signToken(u) };
}

// Ce que fait client/src/agenda-chiffre.js : une clé par élément, enveloppée par lecteur.
async function sceller(contenu, lecteurs) {
  const cle = cc.randomChannelKey();
  const { ciphertext, iv } = await cc.encryptWithKeyB64(contenu, cle);
  const cles = {};
  for (const l of lecteurs) cles[l.email] = await cc.wrapKeyFor(cle, l.pub);
  return { v: 1, ct: ciphertext, iv, cles };
}
const ouvrir = async (c, privee) => cc.decryptWithKeyB64(c.ct, c.iv, await cc.unwrapKey(c.cle, privee));

beforeAll(async () => {
  comptes.lea = await preparer('lea@comet.mail');
  comptes.marc = await preparer('marc@comet.mail');
  comptes.sophie = await preparer('sophie@comet.mail');
});

describe('agenda chiffré', () => {
  let evId;

  it('le serveur ne garde rien du titre ; chaque lecteur ouvre avec SA clé', async () => {
    const chiffre = await sceller({ title: SECRET, description: 'pièces à apporter', location: 'Lyon' }, [comptes.lea, comptes.marc]);
    const r = await request(app).post('/api/calendar').set(auth(comptes.lea.jeton)).send({
      chiffre, startsAt: '2031-05-04T10:00', endsAt: '2031-05-04T11:00', invitees: ['marc@comet.mail'],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    evId = r.body.event.id;
    const ligne = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
    expect(ligne.title).toBe('');
    expect(JSON.stringify(ligne)).not.toContain('notaire');

    for (const qui of [comptes.lea, comptes.marc]) {
      const l = await request(app).get('/api/calendar?from=2031-05-01&to=2031-05-31').set(auth(qui.jeton));
      const ev = l.body.events.find((e) => e.id === evId);
      expect(ev.chiffre.cle).toBeTruthy();
      expect((await ouvrir(ev.chiffre, qui.privee)).title).toBe(SECRET);
    }
  });

  it('refuse une enveloppe que son propriétaire ne pourrait pas ouvrir', async () => {
    const chiffre = await sceller({ title: 'x' }, [comptes.marc]);
    const r = await request(app).post('/api/calendar').set(auth(comptes.lea.jeton)).send({ chiffre, startsAt: '2031-05-05T10:00', endsAt: '2031-05-05T11:00' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('chiffre_sans_proprietaire');
  });

  it('un événement chiffré ne redevient pas lisible, et changer ses invités demande de le rechiffrer', async () => {
    const enClair = await request(app).patch(`/api/calendar/${evId}`).set(auth(comptes.lea.jeton)).send({ title: 'en clair' });
    expect(enClair.status).toBe(400);
    const invites = await request(app).patch(`/api/calendar/${evId}`).set(auth(comptes.lea.jeton)).send({ invitees: ['marc@comet.mail', 'sophie@comet.mail'] });
    expect(invites.status).toBe(409);
    // Rechiffré pour Sophie aussi : elle peut lire.
    const chiffre = await sceller({ title: SECRET }, [comptes.lea, comptes.marc, comptes.sophie]);
    const ok = await request(app).patch(`/api/calendar/${evId}`).set(auth(comptes.lea.jeton)).send({ chiffre, invitees: ['marc@comet.mail', 'sophie@comet.mail'] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const vu = await request(app).get('/api/calendar?from=2031-05-01&to=2031-05-31').set(auth(comptes.sophie.jeton));
    expect((await ouvrir(vu.body.events.find((e) => e.id === evId).chiffre, comptes.sophie.privee)).title).toBe(SECRET);
  });

  it('le rappel envoyé par le serveur ne contient pas le titre', async () => {
    const debut = new Date(Date.now() + 5 * 60_000);
    const p = (n) => String(n).padStart(2, '0');
    const local = `${debut.getFullYear()}-${p(debut.getMonth() + 1)}-${p(debut.getDate())}T${p(debut.getHours())}:${p(debut.getMinutes())}`;
    const fin = `${local.slice(0, 11)}${p((debut.getHours() + 1) % 24)}:${p(debut.getMinutes())}`;
    const chiffre = await sceller({ title: 'Rappel-secret-42' }, [comptes.lea]);
    const r = await request(app).post('/api/calendar').set(auth(comptes.lea.jeton)).send({ chiffre, startsAt: local, endsAt: fin, reminderMinutes: 10 });
    expect(r.status).toBe(201);
    expect(runReminderTick()).toBeGreaterThanOrEqual(1);
    const derniers = db.prepare(`SELECT m.subject, m.body FROM messages m JOIN mail_items mi ON mi.message_id = m.id
      WHERE mi.user_id = ? ORDER BY m.id DESC LIMIT 3`).all(comptes.lea.id);
    expect(derniers.some((m) => m.subject.startsWith('Rappel'))).toBe(true);
    expect(JSON.stringify(derniers)).not.toContain('Rappel-secret-42');
  });

  it('une salle réservée par un événement chiffré ne montre pas son titre', async () => {
    const salle = Number(db.prepare("INSERT INTO rooms (name) VALUES ('Salle audit')").run().lastInsertRowid);
    const chiffre = await sceller({ title: 'Comité secret' }, [comptes.lea]);
    expect((await request(app).post('/api/calendar').set(auth(comptes.lea.jeton))
      .send({ chiffre, startsAt: '2031-06-01T10:00', endsAt: '2031-06-01T11:00', roomId: salle })).status).toBe(201);
    const conflit = await request(app).post('/api/calendar').set(auth(comptes.lea.jeton))
      .send({ title: 'autre', startsAt: '2031-06-01T10:30', endsAt: '2031-06-01T11:30', roomId: salle });
    expect(conflit.status).toBe(409);
    expect(conflit.body.conflict.title).toBe('Événement chiffré');
    const resa = await request(app).get(`/api/rooms/${salle}/bookings?from=2031-06-01&to=2031-06-02`).set(auth(comptes.lea.jeton));
    expect(JSON.stringify(resa.body)).not.toContain('Comité secret');
  });
});

describe('tâches chiffrées', () => {
  it('titre et notes chiffrés pour soi et la personne qui reçoit la tâche ; la récurrence garde le chiffré', async () => {
    const chiffre = await sceller({ title: 'Payer la caution', notes: 'IBAN dans le coffre' }, [comptes.lea, comptes.marc]);
    const r = await request(app).post('/api/tasks').set(auth(comptes.lea.jeton))
      .send({ chiffre, assigneeEmail: 'marc@comet.mail', recurrence: 'weekly', dueAt: '2031-05-04' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.task.id;
    expect(db.prepare('SELECT title, notes FROM tasks WHERE id = ?').get(id)).toEqual({ title: '', notes: '' });
    expect(r.body.task.assignee.email).toBe('marc@comet.mail');

    const deMarc = (await request(app).get('/api/tasks').set(auth(comptes.marc.jeton))).body.tasks.find((t) => t.id === id);
    expect((await ouvrir(deMarc.chiffre, comptes.marc.privee)).title).toBe('Payer la caution');

    expect((await request(app).patch(`/api/tasks/${id}`).set(auth(comptes.lea.jeton)).send({ title: 'en clair' })).status).toBe(400);
    expect((await request(app).patch(`/api/tasks/${id}`).set(auth(comptes.lea.jeton)).send({ assigneeEmail: 'sophie@comet.mail' })).status).toBe(409);

    const coche = await request(app).patch(`/api/tasks/${id}`).set(auth(comptes.lea.jeton)).send({ completed: true });
    expect(coche.status).toBe(200);
    expect(coche.body.spawned.chiffre.cle).toBeTruthy();
    expect((await ouvrir(coche.body.spawned.chiffre, comptes.lea.privee)).title).toBe('Payer la caution');
  });
});
