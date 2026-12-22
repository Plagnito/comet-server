// L6 — le vieux courrier sur un disque lent (docs/stockage-et-fichiers.md). Le contenu des
// messages anciens part dans une base d'archive posée sur un volume lent ; la ligne reste dans
// la base principale. Ce qui est vérifié ici, c'est surtout ce qui ne doit JAMAIS arriver :
// perdre un message parce que la copie a été interrompue ou que le disque est débranché,
// recopier un contenu vide là où l'on copie puis efface, ou retirer un disque qui porte encore
// du courrier.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, existsSync, rmSync, renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db, archiveDisponible } from '../src/db.js';
import { signToken } from '../src/auth.js';

const racine = mkdtempSync(join(tmpdir(), 'comet-courrier-lent-'));
const principal = join(racine, 'attachments');
const hdd = join(racine, 'hdd');
mkdirSync(principal); mkdirSync(hdd);
Object.assign(process.env, {
  COMET_ATTACHMENTS_DIR: principal, COMET_VOLUMES_FILE: join(racine, 'volumes.json'), COMET_UPLOAD_MIN_FREE_BYTES: '0',
});
delete process.env.COMET_VOLUMES;

let app; let lent; let deliverMessage; let octetsUtilises;
let admin; let alice; let bob;
function compte(isAdmin = 0) {
  const email = `lent-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, is_admin) VALUES (?, 'Lent', 'x', ?)").run(email, isAdmin).lastInsertRowid);
  const u = { id, email }; u.token = signToken(u); return u;
}
const regler = (corps) => request(app).put('/api/admin/volumes').set('Authorization', `Bearer ${admin.token}`).send(corps);
const lireItem = (itemId, qui = bob) => request(app).get(`/api/mail/${itemId}`).set('Authorization', `Bearer ${qui.token}`);
const liste = (q = '', qui = bob) => request(app).get(`/api/mail?folder=inbox${q ? `&q=${encodeURIComponent(q)}` : ''}`).set('Authorization', `Bearer ${qui.token}`);
const vieillir = (messageId, jours = 90) => db.prepare("UPDATE messages SET sent_at = datetime('now', ?) WHERE id = ?").run(`-${jours} days`, messageId);
const itemDe = (messageId, userId) => db.prepare('SELECT id FROM mail_items WHERE message_id = ? AND user_id = ?').get(messageId, userId).id;
const ligne = (id) => db.prepare('SELECT body, body_html, ciphertext, archive_volume, archive_octets FROM messages WHERE id = ?').get(id);
const archive = () => new DatabaseSync(join(hdd, 'courrier-archive.sqlite'));
const debrancher = () => renameSync(join(hdd, '.crymios-volume'), join(hdd, '.crymios-volume.ote'));
const rebrancher = () => renameSync(join(hdd, '.crymios-volume.ote'), join(hdd, '.crymios-volume'));
function envoyer(sujet, corps, html = null) {
  const m = deliverMessage({ senderId: alice.id, to: [bob.id], subject: sujet, body: corps, bodyHtml: html });
  vieillir(m.id);
  return m.id;
}
function envoyerChiffre(chiffre) {
  const id = Number(db.prepare(`INSERT INTO messages (thread_id, sender_id, subject, body, is_sent, is_encrypted, ciphertext, iv)
    VALUES (?, ?, '', '', 1, 1, ?, 'iv-lent')`).run(randomUUID(), alice.id, chiffre).lastInsertRowid);
  db.prepare("INSERT INTO mail_items (user_id, message_id, folder) VALUES (?, ?, 'inbox')").run(bob.id, id);
  vieillir(id);
  return id;
}

beforeAll(async () => {
  ({ app } = await import('../src/server.js'));
  ({ courrierLent: lent } = await import('../src/services/attachment-storage.js'));
  ({ deliverMessage } = await import('../src/services/mail.js'));
  ({ octetsUtilises } = await import('../src/services/quota.js'));
  admin = compte(1); alice = compte(); bob = compte();
});
afterAll(() => {
  // La base de test est partagée avec les autres fichiers : rien ne doit rester pointé vers
  // un disque qu'on va effacer.
  try { if (existsSync(join(hdd, '.crymios-volume.ote'))) rebrancher(); } catch {}
  for (let i = 0; i < 20 && lent.rapatrier('hdd').rapatries > 0; i++);
  lent.fermer();
  rmSync(racine, { recursive: true, force: true });
});

describe.runIf(archiveDisponible)('courrier sur disque lent (L6)', () => {
  let clair; let html; let chiffre; let recent; let quotaAvant;

  it('désactivé par défaut : rien ne bouge tant que courrierApresJours vaut 0', async () => {
    clair = envoyer('Facture de mars', 'Le montant est de 42 euros, mot rarissime : zygomorphe.');
    const r = lent.deplacer();
    expect(r.deplaces).toBe(0);
    expect(r.raison).toMatch(/désactivé/);
    expect(ligne(clair).archive_volume).toBeNull();
  });

  it('réglage : un volume lent et un âge, refus d\'une valeur hors bornes', async () => {
    expect((await regler({ volumes: [{ id: 'hdd', chemin: hdd, type: 'lent' }], courrierApresJours: -1 })).status).toBe(400);
    const r = await regler({ volumes: [{ id: 'hdd', chemin: hdd, type: 'lent' }], courrierApresJours: 30 });
    expect(r.status).toBe(200);
    expect(r.body.courrierApresJours).toBe(30);
    expect(r.body.courrier).toMatchObject({ possible: true, apresJours: 30 });
  });

  it('déplace le contenu des vieux messages, garde les récents, les brouillons et l\'éphémère', async () => {
    html = envoyer('Lettre mise en forme', 'Version texte', '<p>Version <b>riche</b></p>');
    chiffre = envoyerChiffre('Q0hJRkZSRS1MRU5U'.repeat(50));
    recent = deliverMessage({ senderId: alice.id, to: [bob.id], subject: 'Tout frais', body: 'Reçu ce matin' }).id;
    const brouillon = Number(db.prepare(`INSERT INTO messages (thread_id, sender_id, subject, body, is_sent) VALUES (?, ?, 'brouillon', 'en cours', 0)`)
      .run(randomUUID(), bob.id).lastInsertRowid);
    vieillir(brouillon);
    const ephemere = envoyer('Éphémère', 'disparaîtra');
    db.prepare("UPDATE messages SET burn_after_read = 1 WHERE id = ?").run(ephemere);
    quotaAvant = octetsUtilises(bob.id);

    const r = lent.deplacer();
    expect(r.echecs).toEqual([]);
    expect(r.deplaces).toBeGreaterThanOrEqual(3);

    for (const id of [clair, html, chiffre]) {
      const l = ligne(id);
      expect(l.archive_volume).toBe('hdd');
      expect(l.body).toBe('');
      expect(l.body_html).toBeNull();
      expect(l.ciphertext).toBeNull();
      expect(l.archive_octets).toBeGreaterThan(0);
    }
    for (const id of [recent, brouillon, ephemere]) expect(ligne(id).archive_volume).toBeNull();
    const a = archive();
    try { expect(a.prepare('SELECT COUNT(*) AS n FROM contenus WHERE message_id IN (?, ?, ?)').get(clair, html, chiffre).n).toBe(3); } finally { a.close(); }
  });

  it('le quota ne change pas : le courrier archivé compte toujours', () => {
    expect(octetsUtilises(bob.id)).toBe(quotaAvant);
  });

  it('lecture : la liste, le message et la conversation relisent l\'archive', async () => {
    const l = await liste();
    expect(l.status).toBe(200);
    const vu = l.body.items.find((i) => i.messageId === clair);
    expect(vu.snippet).toMatch(/42 euros/);
    const c = l.body.items.find((i) => i.messageId === chiffre);
    expect(c.ciphertext).toBe('Q0hJRkZSRS1MRU5U'.repeat(50));

    const m = await lireItem(itemDe(html, bob.id));
    expect(m.status).toBe(200);
    expect(m.body.item.body).toBe('Version texte');
    expect(m.body.item.bodyHtml).toBe('<p>Version <b>riche</b></p>');
    expect(m.body.item.thread[0].body).toBe('Version texte');
  });

  it('recherche : l\'objet reste cherchable, le corps archivé ne l\'est plus (limite assumée)', async () => {
    const parObjet = await liste('Facture de mars');
    expect(parObjet.body.items.some((i) => i.messageId === clair)).toBe(true);
    const parCorps = await liste('zygomorphe');
    expect(parCorps.body.items.some((i) => i.messageId === clair)).toBe(false);
  });

  it('disque débranché : la liste s\'affiche, le message répond 503, rien n\'est perdu', async () => {
    debrancher();
    // Le cache de lecture (2 s) peut encore servir un contenu relu juste avant : juste, donc sans
    // danger, mais il masquerait ce qu'on veut voir ici.
    lent.fermer();
    try {
      const l = await liste();
      expect(l.status).toBe(200);
      expect(l.body.items.find((i) => i.messageId === clair).snippet || '').not.toMatch(/42 euros/);
      const m = await lireItem(itemDe(clair, bob.id));
      expect(m.status).toBe(503);
      expect(m.body.code).toBe('archive_indisponible');
      // Une passe de déplacement ne fait rien de travers non plus.
      const autre = envoyer('Pendant la panne', 'texte');
      const r = lent.deplacer();
      expect(r.deplaces).toBe(0);
      expect(ligne(autre).archive_volume).toBeNull();
      expect(ligne(autre).body).toBe('texte');
    } finally { rebrancher(); }
    const m = await lireItem(itemDe(clair, bob.id));
    expect(m.status).toBe(200);
    expect(m.body.item.body).toMatch(/42 euros/);
  });

  it('copie interrompue (coupure entre l\'archive et la base principale) : rien n\'est perdu, la passe suivante termine', () => {
    const id = envoyer('Coupure', 'contenu à protéger');
    // L'état exact d'une coupure : la ligne est dans l'archive, la base principale n'a pas bougé.
    const a = archive();
    try {
      a.prepare("INSERT OR REPLACE INTO contenus (message_id, body, body_html, ciphertext, empreinte) VALUES (?, 'contenu à protéger', NULL, NULL, 'ancienne')").run(id);
    } finally { a.close(); }
    // Le nettoyage voit une ligne orpheline (la base principale fait foi) et la retire…
    expect(lent.nettoyer().effaces).toBeGreaterThanOrEqual(1);
    expect(ligne(id).body).toBe('contenu à protéger');
    // …et la passe suivante recopie proprement.
    const r = lent.deplacer();
    expect(r.echecs).toEqual([]);
    expect(ligne(id).archive_volume).toBe('hdd');
    expect(lent.lire('hdd', id, 'body', true)).toBe('contenu à protéger');
  });

  it('un disque qui porte du courrier ne peut pas être retiré du réglage', async () => {
    const r = await regler({ volumes: [], courrierApresJours: 30 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('volume_occupe');
  });

  it('suppression d\'un message : sa ligne d\'archive part au nettoyage', () => {
    const id = envoyer('À supprimer', 'adieu');
    lent.deplacer();
    expect(ligne(id).archive_volume).toBe('hdd');
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    lent.nettoyer();
    const a = archive();
    try { expect(a.prepare('SELECT COUNT(*) AS n FROM contenus WHERE message_id = ?').get(id).n).toBe(0); } finally { a.close(); }
  });

  it('rapatrier : le courrier revient dans la base principale, puis le disque peut partir', async () => {
    const r = await request(app).post('/api/admin/volumes/hdd/rapatrier-courrier').set('Authorization', `Bearer ${admin.token}`);
    expect(r.status).toBe(200);
    expect(r.body.echecs).toEqual([]);
    expect(r.body.rapatries).toBeGreaterThanOrEqual(3);
    expect(ligne(html)).toMatchObject({ body: 'Version texte', body_html: '<p>Version <b>riche</b></p>', archive_volume: null, archive_octets: null });
    expect(ligne(chiffre).ciphertext).toBe('Q0hJRkZSRS1MRU5U'.repeat(50));
    expect(octetsUtilises(bob.id)).toBeGreaterThanOrEqual(quotaAvant);
    lent.nettoyer();
    expect((await regler({ volumes: [], courrierApresJours: 0 })).status).toBe(200);
  });
});
