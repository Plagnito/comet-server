// Les deux domaines « maison » depuis le renommage de Comet en Crymios (25/11/2026) :
// @crymios.mail pour ce qui est créé désormais, @comet.mail pour les comptes d'avant, qui garde
// de marcher. Ils sont ÉQUIVALENTS : un nom n'existe qu'une fois sur les deux, et « lea »,
// « lea@crymios.mail » et « lea@comet.mail » désignent le même compte. Sans cette règle, le
// courrier adressé à l'ancienne adresse se perdrait, et un tiers pourrait prendre
// « lea@crymios.mail » à côté de « lea@comet.mail ».
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';

let app, db, adresseEnregistree, adresseReservee;
beforeAll(async () => {
  process.env.COMET_INSCRIPTION = 'ouverte';
  ({ app } = await import('../src/server.js'));
  ({ db } = await import('../src/db.js'));
  ({ adresseEnregistree, adresseReservee } = await import('../src/services/address-reservation.js'));
});

const password = 'Lune-Verte!42xQ-Orbite';
const inscrire = (email, displayName = 'Essai Domaine') => request(app).post('/api/auth/register').send({
  email, displayName, password, bootstrapToken: process.env.COMET_BOOTSTRAP_TOKEN,
  publicKey: `cle-${email}`, encPrivateKey: '{"salt":"s","iv":"i","data":"d"}',
});
const t = Date.now();
const ancien = `ancien-${t}`;
let jeton;

describe('domaines maison (@crymios.mail et @comet.mail)', () => {
  it('un compte créé reçoit @crymios.mail, qu’on écrive le nom nu ou l’ancien domaine', async () => {
    const nu = await inscrire(`neuf-${t}`);
    expect(nu.status).toBe(201);
    expect(nu.body.user.email).toBe(`neuf-${t}@crymios.mail`);
    const vieux = await inscrire(`neuf2-${t}@comet.mail`);
    expect(vieux.status).toBe(201);
    expect(vieux.body.user.email).toBe(`neuf2-${t}@crymios.mail`);
  });

  it('un compte d’avant (@comet.mail) se trouve sous ses deux écritures et par son nom nu', async () => {
    const r = await inscrire(ancien);
    expect(r.status).toBe(201);
    // Simule un compte créé avant le renommage.
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(`${ancien}@comet.mail`, r.body.user.id);
    expect(adresseEnregistree(ancien)).toBe(`${ancien}@comet.mail`);
    expect(adresseEnregistree(`${ancien.toUpperCase()}@Crymios.mail`)).toBe(`${ancien}@comet.mail`);
    for (const saisie of [ancien, `${ancien}@crymios.mail`, `${ancien}@comet.mail`]) {
      const l = await request(app).post('/api/auth/login').send({ email: saisie, password });
      expect(l.status, saisie).toBe(200);
      expect(l.body.user.email).toBe(`${ancien}@comet.mail`);
      jeton = l.body.token;
    }
  });

  it('le même nom ne peut pas être pris sous l’autre domaine', async () => {
    expect(adresseReservee(`${ancien}@crymios.mail`)).toBe(true);
    expect((await inscrire(`${ancien}@crymios.mail`)).status).toBe(409);
    expect((await inscrire(ancien)).status).toBe(409);
  });

  it('/users/keys répond sous l’adresse DEMANDÉE, quel que soit le domaine enregistré', async () => {
    const emails = [`${ancien}@crymios.mail`, `${ancien}@comet.mail`, `neuf-${t}@comet.mail`].join(',');
    const r = await request(app).get(`/api/users/keys?emails=${encodeURIComponent(emails)}`).set('Authorization', `Bearer ${jeton}`);
    expect(r.status).toBe(200);
    expect(r.body.keys).toEqual({
      [`${ancien}@crymios.mail`]: `cle-${ancien}`,
      [`${ancien}@comet.mail`]: `cle-${ancien}`,
      // Une application installée qui écrit encore « …@comet.mail » trouve un compte créé en @crymios.mail.
      [`neuf-${t}@comet.mail`]: `cle-neuf-${t}`,
    });
  });

  it('une adresse étrangère ou inconnue n’est pas réécrite', () => {
    expect(adresseEnregistree('Camille@Gmail.com')).toBe('camille@gmail.com');
    expect(adresseEnregistree(`personne-${t}@comet.mail`)).toBe(`personne-${t}@crymios.mail`);
    expect(adresseEnregistree('')).toBe('');
  });
});
