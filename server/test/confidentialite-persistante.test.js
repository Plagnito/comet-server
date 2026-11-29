// Phase 2 (docs/confidentialite-persistante.md) : effacement du courrier chiffré à
// échéance, choisi par chaque compte, et certificat de la clé de chiffrement.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID, generateKeyPairSync, randomBytes, createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import * as S from '../src/services/signature-auteur.js';
import * as C from '../src/services/conservation.js';

const V = JSON.parse(readFileSync(new URL('../../docs/vecteur-signature-v1.json', import.meta.url), 'utf8'));

function compte(prefixe, { conservation } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const pk = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key) VALUES (?, ?, ?, ?, 'env')")
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!'), pk).lastInsertRowid);
  if (conservation !== undefined) {
    db.prepare('UPDATE users SET conservation_mois = ?, conservation_depuis = ? WHERE id = ?').run(conservation, conservation === null ? null : '2024-01-01 00:00:00', id);
  }
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, pk, privateKey, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });

/** Un message, et une copie dans la boîte de chaque lecteur, arrivée le `le`. */
function message(expediteur, lecteurs, { le, chiffre = true, dossier = 'inbox', enReponseA = null } = {}) {
  const mid = Number(db.prepare(`INSERT INTO messages (thread_id, sender_id, is_encrypted, ciphertext, iv, in_reply_to, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), expediteur.id, chiffre ? 1 : 0, chiffre ? 'Y2hpZmZyZQ==' : null, chiffre ? 'aXY=' : null, enReponseA, le).lastInsertRowid);
  const items = {};
  for (const l of lecteurs) {
    items[l.id] = Number(db.prepare('INSERT INTO mail_items (user_id, message_id, folder, created_at) VALUES (?, ?, ?, ?)')
      .run(l.id, mid, l.id === expediteur.id ? 'sent' : dossier, le).lastInsertRowid);
    if (chiffre) db.prepare("INSERT INTO message_keys (message_id, user_id, enc_key) VALUES (?, ?, 'k')").run(mid, l.id);
  }
  return { mid, items };
}
const existe = (table, id) => !!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id);
const cle = (mid, uid) => !!db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(mid, uid);

describe('réglage de conservation', () => {
  it('un compte neuf reçoit 12 mois ; une boîte partagée et un compte système, rien', () => {
    const lea = compte('lea');
    const r = db.prepare('SELECT conservation_mois, conservation_depuis FROM users WHERE id = ?').get(lea.id);
    expect(r.conservation_mois).toBe(12);
    expect(r.conservation_depuis).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const boite = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, is_box) VALUES (?, 'b', '!', 1)").run(`b-${randomUUID().slice(0, 8)}@comet.mail`).lastInsertRowid);
    const sys = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, is_system) VALUES (?, 's', '!', 1)").run(`s-${randomUUID().slice(0, 8)}@comet.mail`).lastInsertRowid);
    expect(db.prepare('SELECT conservation_mois FROM users WHERE id = ?').get(boite).conservation_mois).toBeNull();
    expect(db.prepare('SELECT conservation_mois FROM users WHERE id = ?').get(sys).conservation_mois).toBeNull();
  });

  it('GET puis PUT : choix proposés, valeur refusée hors liste', async () => {
    const lea = compte('lea', { conservation: null });
    const g = await request(app).get('/api/conservation').set(auth(lea));
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ mois: null, choisi: false, choix: [0, 6, 12, 24], preavisJours: 30, applicable: true });
    expect((await request(app).put('/api/conservation').set(auth(lea)).send({ mois: 3 })).status).toBe(400);
    expect((await request(app).put('/api/conservation').set(auth(lea)).send({ mois: '12' })).status).toBe(400);
    const p = await request(app).put('/api/conservation').set(auth(lea)).send({ mois: 6 });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ mois: 6, choisi: true });
    expect(p.body.actifLe).toBeTruthy();
  });

  it('raccourcir relance le préavis ; allonger ou conserver ne le relance pas', () => {
    const lea = compte('lea', { conservation: 24 });
    C.definir(lea.id, 12, { now: '2025-06-01 00:00:00' });
    expect(db.prepare('SELECT conservation_depuis AS d FROM users WHERE id = ?').get(lea.id).d).toBe('2025-06-01 00:00:00');
    C.definir(lea.id, 24, { now: '2025-08-01 00:00:00' });
    expect(db.prepare('SELECT conservation_depuis AS d FROM users WHERE id = ?').get(lea.id).d).toBe('2025-06-01 00:00:00');
    C.definir(lea.id, 0, { now: '2025-09-01 00:00:00' });
    C.definir(lea.id, 12, { now: '2025-10-01 00:00:00' }); // de « conserver » à 12 mois : nouveau préavis
    expect(db.prepare('SELECT conservation_depuis AS d FROM users WHERE id = ?').get(lea.id).d).toBe('2025-10-01 00:00:00');
  });

  it('une boîte partagée ne peut pas choisir', () => {
    const lea = compte('lea');
    db.prepare('UPDATE users SET is_box = 1 WHERE id = ?').run(lea.id);
    expect(() => C.definir(lea.id, 12)).toThrow();
  });
});

describe('effacement à échéance', () => {
  const MAINTENANT = '2026-06-01 00:00:00';

  it('efface le courrier chiffré trop ancien de CE compte, et rien d’autre', () => {
    const lea = compte('lea', { conservation: 12 });
    const marc = compte('marc', { conservation: 0 });
    const vieux = message(marc, [marc, lea], { le: '2025-01-15 10:00:00' });
    const recent = message(marc, [marc, lea], { le: '2026-03-01 10:00:00' });
    const clair = message(marc, [lea], { le: '2024-01-01 10:00:00', chiffre: false });
    const brouillon = message(lea, [lea], { le: '2024-01-01 10:00:00', dossier: 'drafts' });
    db.prepare("UPDATE mail_items SET folder = 'drafts' WHERE id = ?").run(brouillon.items[lea.id]);
    const programme = message(lea, [lea], { le: '2024-01-01 10:00:00' });
    db.prepare("UPDATE mail_items SET folder = 'scheduled' WHERE id = ?").run(programme.items[lea.id]);

    expect(C.purger({ userId: lea.id, now: MAINTENANT })).toBe(1);
    expect(existe('mail_items', vieux.items[lea.id])).toBe(false);
    expect(cle(vieux.mid, lea.id)).toBe(false);
    // La copie de Marc (qui conserve) reste, et donc le chiffré aussi.
    expect(existe('mail_items', vieux.items[marc.id])).toBe(true);
    expect(cle(vieux.mid, marc.id)).toBe(true);
    expect(existe('messages', vieux.mid)).toBe(true);
    for (const m of [recent, clair, brouillon, programme]) expect(existe('mail_items', m.items[lea.id])).toBe(true);
    // Le journal de synchronisation annonce l'effacement aux appareils.
    expect(db.prepare("SELECT 1 FROM mail_changes WHERE item_id = ? AND kind = 'delete'").get(vieux.items[lea.id])).toBeTruthy();
  });

  it('efface le chiffré quand plus aucune boîte n’y renvoie, même s’il a des réponses', () => {
    const lea = compte('lea', { conservation: 6 });
    const marc = compte('marc', { conservation: 6 });
    const origine = message(marc, [marc, lea], { le: '2025-01-01 10:00:00' });
    const reponse = message(lea, [lea], { le: '2026-05-20 10:00:00', enReponseA: origine.mid });
    C.purger({ userId: lea.id, now: MAINTENANT });
    expect(existe('messages', origine.mid)).toBe(true); // Marc a encore sa copie
    C.purger({ userId: marc.id, now: MAINTENANT });
    expect(existe('messages', origine.mid)).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM message_keys WHERE message_id = ?').get(origine.mid).n).toBe(0);
    expect(db.prepare('SELECT in_reply_to FROM messages WHERE id = ?').get(reponse.mid).in_reply_to).toBeNull();
  });

  it('ne touche à rien pendant le préavis, ni pour un compte qui n’a pas choisi', () => {
    const lea = compte('lea', { conservation: 12 });
    db.prepare("UPDATE users SET conservation_depuis = '2026-05-20 00:00:00' WHERE id = ?").run(lea.id);
    const ancien = compte('ancien', { conservation: null });
    const a = message(lea, [lea], { le: '2023-01-01 10:00:00' });
    const b = message(ancien, [ancien], { le: '2020-01-01 10:00:00' });
    expect(C.purger({ userId: lea.id, now: MAINTENANT })).toBe(0);
    expect(C.purger({ userId: ancien.id, now: MAINTENANT })).toBe(0);
    expect(existe('mail_items', a.items[lea.id]) && existe('mail_items', b.items[ancien.id])).toBe(true);
    // Le préavis écoulé, l'effacement a lieu.
    expect(C.purger({ userId: lea.id, now: '2026-06-20 00:00:00' })).toBe(1);
  });

  it('annonce ce qui sera effacé sous 30 jours, et le liste pour l’export', async () => {
    const lea = compte('lea', { conservation: 12 });
    const deja = message(lea, [lea], { le: '2025-05-01 10:00:00' });     // échu
    const bientot = message(lea, [lea], { le: '2025-06-20 10:00:00' });  // échoit sous 30 jours
    message(lea, [lea], { le: '2025-09-01 10:00:00' });                  // pas encore
    const e = C.etat(lea.id, { now: MAINTENANT });
    expect(e.echeance.nombre).toBe(2);
    expect(e.echeance.premiere).toBe('2026-05-01 10:00:00');
    expect(C.aEffacer(lea.id, { now: MAINTENANT })).toEqual([deja.items[lea.id], bientot.items[lea.id]]);
    expect(C.exporter(lea.id, { now: MAINTENANT }).items.map((x) => x.itemId)).toEqual([deja.items[lea.id], bientot.items[lea.id]]);
    const r = await request(app).get('/api/conservation/export?jours=3660').set(auth(lea));
    expect(r.body.items).toHaveLength(3);
  });

  it('l’export rend le chiffré par pages, sans marquer lu ni détruire', async () => {
    const lea = compte('lea', { conservation: 0 });
    const marc = compte('marc');
    const lus = [];
    for (let i = 0; i < 5; i++) lus.push(message(marc, [marc, lea], { le: `2025-0${i + 1}-01 10:00:00` }));
    db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'to')").run(lus[0].mid, lea.id);
    db.prepare("INSERT INTO recipients (message_id, user_id, kind) VALUES (?, ?, 'bcc')").run(lus[0].mid, marc.id);
    db.prepare('UPDATE messages SET burn_after_read = 1 WHERE id = ?').run(lus[0].mid);
    const p1 = await request(app).get('/api/conservation/export?tout=1&limite=3').set(auth(lea));
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.items[0]).toMatchObject({ ciphertext: 'Y2hpZmZyZQ==', iv: 'aXY=', encKey: 'k', from: { email: marc.email } });
    expect(p1.body.items[0].to).toEqual([{ email: lea.email, displayName: 'lea' }]); // pas la copie cachée
    const p2 = await request(app).get(`/api/conservation/export?tout=1&limite=3&apres=${p1.body.suite}`).set(auth(lea));
    expect(p2.body.items).toHaveLength(2);
    expect(p2.body.suite).toBeNull();
    expect(db.prepare('SELECT is_read FROM mail_items WHERE id = ?').get(lus[0].items[lea.id]).is_read).toBe(0);
    expect(existe('mail_items', lus[0].items[lea.id])).toBe(true);
    // Sans durée choisie, l'export « à échéance » est vide ; celui de tout ne l'est pas.
    expect((await request(app).get('/api/conservation/export').set(auth(lea))).body.items).toHaveLength(0);
  });
});

describe('certificat de la clé de chiffrement', () => {
  function identite(u) {
    const graine = randomBytes(32);
    return { graine, publicKey: S.paireDepuisGraine(graine).publique, enveloppe: S.scellerGraine(graine, S.materielPrive(u.privateKey)) };
  }

  it('retrouve le certificat du vecteur commun', () => {
    const rsa = createPrivateKey({ key: Buffer.from(V.rsaPkcs8, 'base64'), format: 'der', type: 'pkcs8' });
    const cleRsa = createPublicKey(rsa).export({ format: 'der', type: 'spki' }).toString('base64');
    expect(cleRsa).toBe(V.cleRsaPublique);
    expect(S.texteCertificat(cleRsa)).toBe(V.texteCertificat);
    expect(S.certifierCle(cleRsa, Buffer.from(V.graine, 'base64'))).toBe(V.certificatCle);
    expect(S.verifierCertificat(V.clePublique, cleRsa, V.certificatCle)).toBe(true);
  });

  it('publié avec l’identité, vérifié, distribué aux expéditeurs', async () => {
    const lea = compte('lea');
    const marc = compte('marc');
    const id = identite(lea);
    const faux = S.certifierCle(marc.pk, id.graine); // signe une AUTRE clé
    expect((await request(app).post('/api/users/cle-signature').set(auth(lea)).send({ ...id, certificat: faux })).status).toBe(400);
    const certificat = S.certifierCle(lea.pk, id.graine);
    expect((await request(app).post('/api/users/cle-signature').set(auth(lea)).send({ publicKey: id.publicKey, enveloppe: id.enveloppe, certificat })).status).toBe(201);
    const me = await request(app).get('/api/auth/me').set(auth(lea));
    expect(me.body.certificatCle).toBe(certificat);
    const r = await request(app).get(`/api/users/recipients?emails=${lea.email}`).set(auth(marc));
    expect(r.body.recipients[0]).toMatchObject({ email: lea.email, publicKey: lea.pk, signPublicKey: id.publicKey, certificat });
    const k = await request(app).get(`/api/users/keys?emails=${lea.email}&signature=1`).set(auth(marc));
    expect(k.body.certificats[lea.email]).toBe(certificat);
  });

  it('se pose après coup, et tombe quand une des deux clés change', async () => {
    const lea = compte('lea');
    const id = identite(lea);
    await request(app).post('/api/users/cle-signature').set(auth(lea)).send({ publicKey: id.publicKey, enveloppe: id.enveloppe });
    expect((await request(app).put('/api/users/certificat-cle').set(auth(lea)).send({ certificat: 'AAAA' })).status).toBe(400);
    const certificat = S.certifierCle(lea.pk, id.graine);
    expect((await request(app).put('/api/users/certificat-cle').set(auth(lea)).send({ certificat })).status).toBe(200);
    expect(db.prepare('SELECT cert_cle_chiffrement AS c FROM users WHERE id = ?').get(lea.id).c).toBe(certificat);
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), lea.id);
    expect(db.prepare('SELECT cert_cle_chiffrement AS c, sign_public_key AS s FROM users WHERE id = ?').get(lea.id)).toEqual({ c: null, s: null });
  });

  it('un compte sans identité ne pose pas de certificat', async () => {
    const lea = compte('lea');
    const r = await request(app).put('/api/users/certificat-cle').set(auth(lea)).send({ certificat: S.certifierCle(lea.pk, randomBytes(32)) });
    expect(r.status).toBe(409);
  });
});
