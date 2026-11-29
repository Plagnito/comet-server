// Régression de sécurité : un compte ne peut pas capter l'adresse d'alias
// d'un autre compte en créant une boîte partagée ayant la même adresse.
// Tests isolés : aucune instance de production, aucun vrai courrier.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { adresseReservee } from '../src/services/address-reservation.js';

let proprietaire;
let intrus;
let jeton;
const aliases = [];
const groupes = [];
const createdUsers = [];

const unique = (prefix) => prefix + '-' + randomUUID().replaceAll('-', '').slice(0, 16) + '@comet.mail';
const creerBoite = (address) => request(app)
  .post('/api/shared')
  .set('Authorization', 'Bearer ' + jeton)
  .send({
    name: 'Boîte détournée', address,
    publicKey: 'cle-publique-factice',
    wrappedPrivateKey: 'cle-privee-factice',
    members: { [intrus.email]: 'enveloppe-factice' },
  });

beforeAll(() => {
  proprietaire = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  intrus = db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get();
  expect(proprietaire && intrus).toBeTruthy();
  jeton = signToken(intrus);
});
afterAll(() => {
  for (const id of createdUsers) db.prepare('DELETE FROM users WHERE id = ?').run(id);
  for (const id of aliases) db.prepare('DELETE FROM aliases WHERE id = ?').run(id);
  for (const id of groupes) db.prepare('DELETE FROM groups WHERE id = ?').run(id);
});

describe('nommage des boîtes partagées : aucune capture d’adresse existante', () => {
  it.each([true, false])('refuse de masquer un alias existant (actif=%s)', async (active) => {
    const address = unique('alias-protege');
    const info = db.prepare('INSERT INTO aliases (owner_id, alias_email, label, active) VALUES (?, ?, ?, ?)')
      .run(proprietaire.id, address, 'Alias appartenant à Léa', active ? 1 : 0);
    aliases.push(info.lastInsertRowid);

    const reponse = await creerBoite(address);
    expect(reponse.status).toBe(409);
    expect(db.prepare('SELECT id FROM users WHERE email = ?').get(address)).toBeUndefined();

    // L'adresse active doit toujours se résoudre sur la clé de la propriétaire.
    if (active) {
      const r = await request(app).get('/api/users/keys')
        .query({ emails: address }).set('Authorization', 'Bearer ' + jeton);
      expect(r.status).toBe(200);
      expect(r.body.keys[address]).toBe(proprietaire.public_key);
    }
  });

  it('refuse de reprendre le nom d’une liste de diffusion', async () => {
    const address = unique('liste-protegee');
    const info = db.prepare('INSERT INTO groups (owner_id, name, group_email) VALUES (?, ?, ?)')
      .run(proprietaire.id, 'Liste privée', address);
    groupes.push(info.lastInsertRowid);
    const reponse = await creerBoite(address);
    expect(reponse.status).toBe(409);
    expect(db.prepare('SELECT id FROM users WHERE email = ?').get(address)).toBeUndefined();
  });

});
