// F-?????? : énumération des listes de diffusion par /users/recipients.
//
// L'adresse d'une liste se « développe » en adresses de ses membres pour quiconque la
// connaît. Elle valait `<nom>-<3 caractères Math.random>@comet.mail` : 46 656 essais
// par nom, et /users/recipients acceptait des centaines d'adresses par requête sans
// aucune limite → un compte récoltait les membres des listes d'autres personnes, en
// contournant l'annuaire limité à l'organisation.
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { reinitialiserSondage, BUDGET_INCONNUES } from '../src/services/sondage-annuaire.js';
import { suffixeListe } from '../src/routes/groups.js';

function compte(prefixe) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, ?, ?, 'cle')")
    .run(email, prefixe, hashPassword('Comet-Annuaire-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}

beforeEach(() => reinitialiserSondage());

describe('sondage de l’annuaire', () => {
  it('un balayage d’adresses de listes inconnues est arrêté', async () => {
    const espion = compte('espion');
    const essais = Array.from({ length: BUDGET_INCONNUES + 50 }, (_, i) => `equipe-${i.toString(36)}@comet.mail`);
    const r = await request(app).get(`/api/users/recipients?emails=${encodeURIComponent(essais.join(','))}`)
      .set('Authorization', `Bearer ${espion.token}`);
    expect(r.status).toBe(429);
    expect(r.body.code).toBe('annuaire_sondage');
    expect(r.body.recipients).toBeUndefined();
  });

  it('le budget se cumule d’une requête à l’autre, et vaut aussi pour /users/keys', async () => {
    const espion = compte('espion');
    const lot = (k) => Array.from({ length: 50 }, (_, i) => `x${k}-${i}@comet.mail`).join(',');
    for (let k = 0; k < BUDGET_INCONNUES / 50; k++) {
      const r = await request(app).get(`/api/users/keys?emails=${encodeURIComponent(lot(k))}`).set('Authorization', `Bearer ${espion.token}`);
      expect(r.status).toBe(200);
    }
    const r = await request(app).get(`/api/users/recipients?emails=${encodeURIComponent(lot(99))}`).set('Authorization', `Bearer ${espion.token}`);
    expect(r.status).toBe(429);
  });

  it('écrire à des comptes existants ou à l’extérieur ne consomme rien', async () => {
    const moi = compte('moi');
    const amis = Array.from({ length: 30 }, () => compte('ami').email);
    const externes = Array.from({ length: 30 }, (_, i) => `contact${i}@exemple.org`);
    for (let k = 0; k < 20; k++) {
      const r = await request(app).get(`/api/users/recipients?emails=${encodeURIComponent([...amis, ...externes].join(','))}`)
        .set('Authorization', `Bearer ${moi.token}`);
      expect(r.status).toBe(200);
      expect(r.body.recipients.length).toBe(30);
    }
  });

  it('le budget est par compte : l’espion ne bloque personne d’autre', async () => {
    const espion = compte('espion');
    const autre = compte('autre');
    const essais = Array.from({ length: BUDGET_INCONNUES + 1 }, (_, i) => `y-${i}@comet.mail`).join(',');
    expect((await request(app).get(`/api/users/keys?emails=${encodeURIComponent(essais)}`).set('Authorization', `Bearer ${espion.token}`)).status).toBe(429);
    expect((await request(app).get(`/api/users/keys?emails=${encodeURIComponent('z@comet.mail')}`).set('Authorization', `Bearer ${autre.token}`)).status).toBe(200);
  });

  it('une nouvelle liste a une adresse imprévisible', async () => {
    const moi = compte('moi');
    const r = await request(app).post('/api/groups').set('Authorization', `Bearer ${moi.token}`).send({ name: 'Équipe', members: [] });
    expect(r.status).toBe(201);
    expect(r.body.group.email).toMatch(/^equipe-[a-z2-9]{10}@crymios\.mail$/);
    const vus = new Set(Array.from({ length: 2000 }, suffixeListe));
    expect(vus.size).toBe(2000);
  });
});
