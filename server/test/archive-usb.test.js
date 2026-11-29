// Archivage sur clé USB (docs/archive-usb.md) : le serveur donne le courrier ancien, puis
// oublie la copie du compte quand l'appareil le lui demande, après avoir vérifié la sienne.
//
// Ce que ces tests protègent :
//   • un oubli qui viderait la boîte RÉCENTE (client fautif, délai trafiqué) ;
//   • un oubli qui toucherait la copie d'un AUTRE compte, ou un brouillon, un envoi programmé ;
//   • une page qui marquerait lu ou déclencherait « détruire après lecture » ;
//   • un message encore référencé par un correspondant, effacé de la base.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';

function compte(prefixe, extra = '') {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare(`INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key${extra ? ', is_box' : ''}) VALUES (?, ?, ?, 'pk', 'env'${extra ? ', 1' : ''})`)
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const ilYa = (jours) => db.prepare("SELECT datetime('now', ?) AS d").get(`-${jours} days`).d;

function message(expediteur, lecteurs, { jours, chiffre = true, dossier = 'inbox', burn = 0 } = {}) {
  const le = ilYa(jours);
  const mid = Number(db.prepare(`INSERT INTO messages (thread_id, sender_id, subject, body, is_encrypted, ciphertext, iv, burn_after_read, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), expediteur.id, chiffre ? '' : 'Facture', chiffre ? '' : 'Bonjour',
    chiffre ? 1 : 0, chiffre ? 'Y2hpZmZyZQ==' : null, chiffre ? 'aXY=' : null, burn, le).lastInsertRowid);
  const items = {};
  for (const l of lecteurs) {
    items[l.id] = Number(db.prepare('INSERT INTO mail_items (user_id, message_id, folder, created_at) VALUES (?, ?, ?, ?)')
      .run(l.id, mid, l.id === expediteur.id ? 'sent' : dossier, le).lastInsertRowid);
    if (chiffre) db.prepare("INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)").run(mid, l.id, `cle-de-${l.id}`);
  }
  return { mid, items };
}
const existe = (table, id) => !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);

describe('archivage sur clé USB : ce qui part', () => {
  it('donne le courrier plus ancien que le délai, chiffré tel quel, sans toucher au récent', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    const vieux = message(bob, [bob, lea], { jours: 40 });
    const recent = message(bob, [bob, lea], { jours: 5 });
    const r = await request(app).get('/api/archive/page?jours=30').set(auth(lea));
    expect(r.status).toBe(200);
    const ids = r.body.items.map((x) => x.itemId);
    expect(ids).toContain(vieux.items[lea.id]);
    expect(ids).not.toContain(recent.items[lea.id]);
    const it = r.body.items.find((x) => x.itemId === vieux.items[lea.id]);
    expect(it).toMatchObject({ chiffre: true, ciphertext: 'Y2hpZmZyZQ==', iv: 'aXY=', encKey: `cle-de-${lea.id}`, folder: 'inbox' });
    expect(it.subject).toBeUndefined(); // rien en clair pour un message chiffré
  });

  it('le courrier venu du dehors part en clair (l’appareil le chiffre avant d’écrire)', async () => {
    const lea = compte('lea'); const ext = compte('ext');
    const m = message(ext, [lea], { jours: 60, chiffre: false });
    const r = await request(app).get('/api/archive/page?jours=30').set(auth(lea));
    expect(r.body.items.find((x) => x.itemId === m.items[lea.id])).toMatchObject({ chiffre: false, subject: 'Facture', body: 'Bonjour', pieces: [] });
  });

  it('ni brouillon, ni envoi programmé, ni élément en attente de rappel', async () => {
    const lea = compte('lea');
    const b = message(lea, [lea], { jours: 90, dossier: 'drafts' });
    db.prepare("UPDATE mail_items SET folder = 'drafts' WHERE id = ?").run(b.items[lea.id]);
    const p = message(lea, [lea], { jours: 90 });
    db.prepare("UPDATE mail_items SET folder = 'scheduled' WHERE id = ?").run(p.items[lea.id]);
    const s = message(lea, [lea], { jours: 90 });
    db.prepare("UPDATE mail_items SET snoozed_until = datetime('now', '+1 day') WHERE id = ?").run(s.items[lea.id]);
    const r = await request(app).get('/api/archive/page?jours=30').set(auth(lea));
    expect(r.body.items).toEqual([]);
  });

  it('lire une page ne marque rien lu et ne détruit rien', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    const m = message(bob, [lea], { jours: 40, burn: 1 });
    await request(app).get('/api/archive/page?jours=30').set(auth(lea));
    expect(db.prepare('SELECT is_read FROM mail_items WHERE id = ?').get(m.items[lea.id]).is_read).toBe(0);
    expect(existe('mail_items', m.items[lea.id])).toBe(true);
  });

  it('pagination par identifiant croissant, et résumé du volume', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    for (let i = 0; i < 5; i++) message(bob, [lea], { jours: 40 + i });
    const p1 = await request(app).get('/api/archive/page?jours=30&limite=3').set(auth(lea));
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.suite).toBe(p1.body.items[2].itemId);
    const p2 = await request(app).get(`/api/archive/page?jours=30&limite=3&apres=${p1.body.suite}`).set(auth(lea));
    expect(p2.body.items).toHaveLength(2);
    expect(p2.body.suite).toBeNull();
    const res = await request(app).get('/api/archive?jours=30').set(auth(lea));
    expect(res.body).toMatchObject({ jours: 30, nombre: 5 });
    expect(res.body.octets).toBeGreaterThan(0);
  });
});

describe('archivage sur clé USB : l’oubli', () => {
  it('efface la copie du compte, pas celle du correspondant ; le message reste tant qu’il est référencé', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    const m = message(bob, [bob, lea], { jours: 40 });
    const r = await request(app).post('/api/archive/oublier').set(auth(lea)).send({ itemIds: [m.items[lea.id]], jours: 30 });
    expect(r.body).toEqual({ oublies: 1, refuses: 0 });
    expect(existe('mail_items', m.items[lea.id])).toBe(false);
    expect(db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(m.mid, lea.id)).toBeUndefined();
    expect(existe('mail_items', m.items[bob.id])).toBe(true);
    expect(existe('messages', m.mid)).toBe(true);
  });

  it('dernier lecteur : le message lui-même disparaît', async () => {
    const lea = compte('lea'); const ext = compte('ext');
    const m = message(ext, [lea], { jours: 40, chiffre: false });
    await request(app).post('/api/archive/oublier').set(auth(lea)).send({ itemIds: [m.items[lea.id]], jours: 30 });
    expect(existe('messages', m.mid)).toBe(false);
  });

  it('refuse le récent, le courrier d’un autre compte ; un délai sous le minimum vaut un jour', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    const recent = message(bob, [lea], { jours: 5 });
    const autre = message(lea, [bob], { jours: 40 });
    const aujourdhui = message(bob, [lea], { jours: 0 });
    const r = await request(app).post('/api/archive/oublier').set(auth(lea))
      .send({ itemIds: [recent.items[lea.id], autre.items[bob.id], aujourdhui.items[lea.id], 'x', -1], jours: 30 });
    expect(r.body).toEqual({ oublies: 0, refuses: 3 });
    // Un délai sous le minimum est ramené à un jour : le courrier du jour reste en ligne.
    const z = await request(app).post('/api/archive/oublier').set(auth(lea)).send({ itemIds: [aujourdhui.items[lea.id]], jours: 0 });
    expect(z.body).toEqual({ oublies: 0, refuses: 1 });
    expect(existe('mail_items', recent.items[lea.id])).toBe(true);
    expect(existe('mail_items', autre.items[bob.id])).toBe(true);
    expect(existe('mail_items', aujourdhui.items[lea.id])).toBe(true);
  });

  it('une boîte partagée ou un compte système n’archive pas ; sans session, rien', async () => {
    const boite = compte('boite', 'box');
    expect((await request(app).get('/api/archive').set(auth(boite))).status).toBe(409);
    expect((await request(app).get('/api/archive')).status).toBe(401);
  });
});
