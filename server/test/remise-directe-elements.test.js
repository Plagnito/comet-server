// REMISE DIRECTE, côté route : ce que l'appareil reçoit pour le garder chez lui.
//
// Ce que ces tests protègent :
//   • une relève en arrière-plan qui marquerait le message LU sur tous les appareils, ou
//     déclencherait « détruire après lecture » sans que personne n'ait rien ouvert ;
//   • un appareil qui recevrait les éléments d'un AUTRE compte, ou ceux d'un autre appareil ;
//   • un élément laissé en attente (pièce en route) qui bloquerait à jamais la page suivante ;
//   • un élément disparu entre-temps dont le suivi resterait ouvert pour toujours ;
//   • l'effacement réel, de bout en bout, une fois l'accusé envoyé.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { suivreLivraison } from '../src/services/remisedirecte.js';

function compte(prefixe) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, remise_directe) VALUES (?, ?, ?, 'pk', 'env', 1)")
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });

/** Un message livré à `lecteur` et suivi pour ses appareils, comme à la vraie livraison. */
function livrer(expediteur, lecteur, { burn = 0, chiffre = true } = {}) {
  const mid = Number(db.prepare(`INSERT INTO messages (thread_id, sender_id, subject, body, is_encrypted, ciphertext, iv, burn_after_read)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), expediteur.id, chiffre ? '' : 'Facture', chiffre ? '' : 'Bonjour',
    chiffre ? 1 : 0, chiffre ? 'Y2hpZmZyZQ==' : null, chiffre ? 'aXY=' : null, burn).lastInsertRowid);
  db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(mid, lecteur.id);
  const itemId = Number(db.prepare("INSERT INTO mail_items (user_id, message_id, folder, is_read) VALUES (?, ?, 'inbox', 0)").run(lecteur.id, mid).lastInsertRowid);
  if (chiffre) db.prepare('INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, ?)').run(mid, lecteur.id, `cle-de-${lecteur.id}`);
  suivreLivraison(lecteur.id, itemId);
  return { mid, itemId };
}
const presenter = (u, cle) => request(app).post('/api/appareils').set(auth(u)).send({ cle, nom: 'App de bureau', plateforme: 'bureau' });

describe('remise directe : les éléments à garder', () => {
  it('donne l\'élément complet sans le marquer lu ni le détruire', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    await presenter(lea, 'pc-lea');
    const normal = livrer(bob, lea);
    const ephemere = livrer(bob, lea, { burn: 1 });

    const r = await request(app).get('/api/appareils/elements?cle=pc-lea').set(auth(lea));
    expect(r.status).toBe(200);
    const parId = new Map(r.body.items.map((i) => [i.itemId, i]));
    const n = parId.get(normal.itemId);
    expect(n.isEncrypted).toBe(true);
    expect(n.ciphertext).toBe('Y2hpZmZyZQ==');
    expect(n.encKey).toBe(`cle-de-${lea.id}`);           // SA clé, pas celle d'un autre lecteur
    expect(n.from.email).toBe(bob.email);
    expect(n.to.map((p) => p.email)).toEqual([lea.email]);
    expect(n.isRead).toBe(false);
    expect(parId.get(ephemere.itemId).burnAfterRead).toBe(true);

    // Rien n'a bougé côté boîte : toujours non lu, l'éphémère toujours là.
    expect(db.prepare('SELECT is_read FROM mail_items WHERE id = ?').get(normal.itemId).is_read).toBe(0);
    expect(db.prepare('SELECT 1 AS x FROM mail_items WHERE id = ?').get(ephemere.itemId)).toBeTruthy();
  });

  it('ne donne que ce qui attend CET appareil de CE compte', async () => {
    const lea = compte('lea'); const marc = compte('marc'); const bob = compte('bob');
    await presenter(lea, 'pc-commun');
    await presenter(marc, 'pc-commun');                  // même identifiant, autre compte
    const pourLea = livrer(bob, lea);
    const pourMarc = livrer(bob, marc);

    const rl = await request(app).get('/api/appareils/elements?cle=pc-commun').set(auth(lea));
    expect(rl.body.items.map((i) => i.itemId)).toEqual([pourLea.itemId]);
    const rm = await request(app).get('/api/appareils/elements?cle=pc-commun').set(auth(marc));
    expect(rm.body.items.map((i) => i.itemId)).toEqual([pourMarc.itemId]);

    // Un appareil inconnu du compte n'a rien à garder.
    const ri = await request(app).get('/api/appareils/elements?cle=invente').set(auth(lea));
    expect(ri.body.items).toEqual([]);
    expect((await request(app).get('/api/appareils/elements').set(auth(lea))).status).toBe(400);
  });

  it('pagine avec un curseur, pour qu\'un élément laissé en attente ne bloque pas la suite', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    await presenter(lea, 'pc-lea');
    const ids = [livrer(bob, lea), livrer(bob, lea), livrer(bob, lea)].map((x) => x.itemId);

    const p1 = await request(app).get('/api/appareils/elements?cle=pc-lea&limite=2').set(auth(lea));
    expect(p1.body.items.map((i) => i.itemId)).toEqual(ids.slice(0, 2));
    expect(p1.body.reste).toBe(1);
    const p2 = await request(app).get(`/api/appareils/elements?cle=pc-lea&limite=2&apres=${ids[1]}`).set(auth(lea));
    expect(p2.body.items.map((i) => i.itemId)).toEqual([ids[2]]);
    expect(p2.body.reste).toBe(0);
  });

  it('un élément supprimé ailleurs n\'attend plus personne', async () => {
    // La suppression emporte le suivi (clé étrangère en cascade) : l'appareil ne doit
    // ni le recevoir, ni rester bloqué à l'attendre.
    const lea = compte('lea'); const bob = compte('bob');
    await presenter(lea, 'pc-lea');
    const m = livrer(bob, lea);
    db.prepare('DELETE FROM mail_items WHERE id = ?').run(m.itemId);

    const r = await request(app).get('/api/appareils/elements?cle=pc-lea').set(auth(lea));
    expect(r.body).toMatchObject({ items: [], disparus: [], reste: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM remises WHERE item_id = ?').get(m.itemId).n).toBe(0);
  });

  it('de bout en bout : après l\'accusé, le serveur n\'a plus ni l\'élément, ni le chiffré, ni la clé', async () => {
    const lea = compte('lea'); const bob = compte('bob');
    await presenter(lea, 'pc-lea');
    const m = livrer(bob, lea);
    const r = await request(app).get('/api/appareils/elements?cle=pc-lea').set(auth(lea));
    const recu = await request(app).post('/api/appareils/recu').set(auth(lea)).send({ cle: 'pc-lea', items: r.body.items.map((i) => i.itemId) });
    expect(recu.body).toMatchObject({ ok: true, accuses: 1, purges: 1 });
    expect(db.prepare('SELECT 1 AS x FROM mail_items WHERE id = ?').get(m.itemId)).toBeUndefined();
    expect(db.prepare('SELECT 1 AS x FROM messages WHERE id = ?').get(m.mid)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM message_keys WHERE message_id = ?').get(m.mid).n).toBe(0);
    // Et il n'y a plus rien à garder.
    expect((await request(app).get('/api/appareils/elements?cle=pc-lea').set(auth(lea))).body.items).toEqual([]);
  });
});
