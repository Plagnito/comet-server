// Box maison : la purge automatique des plus vieux messages quand la place réservée est pleine.
// Base en mémoire, mêmes tables que la box : on vérifie QUOI est effacé, pas seulement combien.
import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { occupationBase, purgerPlusVieux } from '../box/stockage.js';

function base() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, sent_at TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE mail_items (id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL, folder TEXT NOT NULL, is_starred INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE box_autorite (item_id INTEGER PRIMARY KEY);
  `);
  const corps = 'x'.repeat(20_000);
  // 200 messages, du plus vieux (1) au plus récent (200).
  for (let i = 1; i <= 200; i++) {
    const date = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString();
    db.prepare('INSERT INTO messages (id, sent_at, body) VALUES (?, ?, ?)').run(i, date, corps);
    const dossier = i % 10 === 0 ? 'archive' : i % 15 === 0 ? 'drafts' : 'inbox';
    db.prepare('INSERT INTO mail_items (id, message_id, folder, is_starred) VALUES (?, ?, ?, ?)').run(i, i, dossier, i % 7 === 0 ? 1 : 0);
    // Les 20 premiers sont encore gardés par le central : la box n'en est pas seule détentrice.
    if (i > 20) db.prepare('INSERT INTO box_autorite (item_id) VALUES (?)').run(i);
  }
  return db;
}
const restants = (db) => new Set(db.prepare('SELECT id FROM mail_items').all().map((r) => r.id));

describe('Limite de place de la box : purge des plus vieux', () => {
  it('efface les plus vieux jusqu’à repasser sous la limite, et rien d’autre', () => {
    const db = base();
    const avant = occupationBase(db);
    const limite = Math.floor(avant * 0.75);
    const n = purgerPlusVieux(db, limite);
    expect(n).toBeGreaterThan(0);
    expect(occupationBase(db)).toBeLessThanOrEqual(limite * 0.95);
    const reste = restants(db);
    // Jamais effacés : archives, brouillons, suivis, et ceux que le central garde encore.
    for (let i = 1; i <= 200; i++) {
      if (i % 10 === 0 || i % 15 === 0 || i % 7 === 0 || i <= 20) expect(reste.has(i), `message ${i}`).toBe(true);
    }
    // Les plus récents restent ; les effacés sont les plus vieux des effaçables.
    expect(reste.has(199)).toBe(true);
    const effaces = [...Array(200).keys()].map((k) => k + 1).filter((i) => !reste.has(i));
    const plusVieuxGarde = Math.min(...[...reste].filter((i) => i > 20 && i % 10 && i % 15 && i % 7));
    expect(Math.max(...effaces)).toBeLessThan(plusVieuxGarde);
    // Le message lui-même part avec sa dernière copie.
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n).toBe(reste.size);
  });

  it('ne touche à rien sous la limite, et s’arrête quand plus rien n’est effaçable', () => {
    const db = base();
    expect(purgerPlusVieux(db, occupationBase(db) * 2)).toBe(0);
    expect(restants(db).size).toBe(200);
    purgerPlusVieux(db, 1); // limite impossible : tout l'effaçable part, le protégé reste
    const reste = restants(db);
    for (const i of reste) expect(i <= 20 || i % 10 === 0 || i % 15 === 0 || i % 7 === 0).toBe(true);
  });
});
