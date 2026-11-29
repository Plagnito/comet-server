// Le dépôt opaque est DÉSACTIVÉ par défaut (en attente de contre-expertise, recherche
// ECLIPSE-16) : sans COMET_DEPOT_OPAQUE=1, ses adresses n'existent pas en production.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { creerBox } from '../src/services/box.js';

describe('dépôt opaque désactivé', () => {
  it('sans le drapeau, aucune route de dépôt ne répond', async () => {
    expect(process.env.COMET_DEPOT_OPAQUE).not.toBe('1');
    const b = 'a'.repeat(64);
    for (const [m, c] of [['get', '/api/depot/v1/etat'], ['post', '/api/depot/v1/boites'], ['get', `/api/depot/v1/boites/${b}/objets`], ['post', `/api/depot/v1/boites/${b}/objets`]]) {
      const r = await request(app)[m](c).send({});
      expect(r.status, `${m} ${c}`).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain('Introuvable.'); // pas la réponse du service : la route n'existe pas
    }
  });

  it('sans le drapeau, `deposes` est ignoré : la remise se fait comme avant', async () => {
    const lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
    const marc = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
    creerBox(lea.id, 'Box'); // même avec une box : le drapeau décide
    const r = await request(app).post('/api/mail').set('Authorization', `Bearer ${signToken(marc)}`).send({
      encrypted: true, to: ['lea@comet.mail'], cc: [], ciphertext: 'Q0lQSEVS', iv: 'SVY=',
      keys: { 'lea@comet.mail': 'CLE', 'marc@comet.mail': 'CLE' }, deposes: ['lea@comet.mail'],
    });
    expect(r.status).toBe(201);
    expect(db.prepare('SELECT 1 FROM mail_items WHERE message_id = ? AND user_id = ?').get(r.body.message.id, lea.id)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM message_keys WHERE message_id = ? AND user_id = ?').get(r.body.message.id, lea.id)).toBeTruthy();
  });
});
