// Le message de bienvenue suit la langue de l'interface du nouveau compte.
// Avant : toujours en français, même pour quelqu'un qui s'inscrivait en anglais.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { db, SYSTEM_EMAIL } from '../src/db.js';
import { langueBienvenue, messageBienvenue } from '../src/services/bienvenue.js';

describe('langueBienvenue', () => {
  it('prend la langue envoyée par le client', () => {
    expect(langueBienvenue('en')).toBe('en');
    expect(langueBienvenue('fr', 'en-GB,en')).toBe('fr');
  });
  it('retombe sur Accept-Language, dans son ordre', () => {
    expect(langueBienvenue(undefined, 'en-GB,en;q=0.9,fr;q=0.8')).toBe('en');
    expect(langueBienvenue('', 'de-DE,de;q=0.9,fr;q=0.5,en;q=0.4')).toBe('fr');
  });
  it('français pour tout le reste', () => {
    expect(langueBienvenue('de', 'de-DE')).toBe('fr');
    expect(langueBienvenue(undefined, undefined)).toBe('fr');
    expect(langueBienvenue({ piege: 1 }, 42)).toBe('fr');
  });
  it('le message anglais ne contient plus de français', () => {
    const m = messageBienvenue({ langue: 'en', displayName: 'Ada', email: 'ada@comet.mail' });
    expect(m.subject).toBe('Welcome to Crymios');
    expect(m.body).toContain('Hello Ada');
    expect(m.body).toContain('ada@comet.mail');
    expect(m.body).not.toMatch(/Bonjour|Bienvenue|chiffr|équipe/);
  });
});

describe('inscription réelle', () => {
  const password = 'Lune-Verte!42xQ-Orbite';
  let app; let server;
  beforeAll(async () => {
    process.env.COMET_INSCRIPTION = 'ouverte';
    ({ app } = await import('../src/server.js'));
    server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
    // Installation déjà faite : sinon le premier inscrit exigerait le code d'installation.
    db.prepare("INSERT INTO settings (k, v) VALUES ('bootstrap_complete', '1') ON CONFLICT(k) DO UPDATE SET v = '1'").run();
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

  const sujetRecu = (userId) => {
    const systeme = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
    const ligne = db.prepare(`
      SELECT m.subject FROM messages m
      JOIN recipients r ON r.message_id = m.id AND r.user_id = ?
      WHERE m.sender_id = ? ORDER BY m.id DESC LIMIT 1`).get(userId, systeme.id);
    return ligne?.subject;
  };
  const inscrire = (corps, entetes = {}) => request(server).post('/api/auth/register').set(entetes)
    .send({ email: `bienvenue-${randomUUID()}@comet.mail`, displayName: 'Ada Lovelace', password, ...corps });

  it('en anglais quand l’interface est en anglais', async () => {
    const r = await inscrire({ langue: 'en' }, { 'Accept-Language': 'fr-FR' });
    expect(r.status).toBe(201);
    expect(sujetRecu(r.body.user.id)).toBe('Welcome to Crymios');
  });
  it('en français quand l’interface est en français', async () => {
    const r = await inscrire({ langue: 'fr' }, { 'Accept-Language': 'en-GB' });
    expect(sujetRecu(r.body.user.id)).toBe('Bienvenue sur Crymios');
  });
  it('un ancien client sans `langue` suit le navigateur', async () => {
    const r = await inscrire({}, { 'Accept-Language': 'en-US,en;q=0.9' });
    expect(sujetRecu(r.body.user.id)).toBe('Welcome to Crymios');
  });
});
