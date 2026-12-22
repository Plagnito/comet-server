// Administration → Activité du serveur : ce que le serveur fait, pour qui l'héberge.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createServer } from 'node:http';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { _famille, _tranches, serie, PAS_MS, TRANCHES } from '../src/services/activite.js';

const auth = (t) => ({ Authorization: `Bearer ${t}` });
let admin; let membre; let cible;

beforeAll(async () => {
  db.prepare("UPDATE users SET is_admin = 1 WHERE email = 'lea@comet.mail'").run();
  admin = signToken(db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get());
  membre = signToken(db.prepare("SELECT * FROM users WHERE email = 'marc@comet.mail'").get());
  cible = await new Promise((ok) => { const s = createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1', () => ok(s)); });
});
afterAll(() => cible?.close());

describe('activité du serveur', () => {
  it('est réservée aux administrateurs', async () => {
    expect((await request(app).get('/api/admin/activite').set(auth(membre))).status).toBe(403);
  });

  it('relève toute connexion sortante, sans que le code appelant y pense', async () => {
    const port = cible.address().port;
    // Un appel sortant quelconque, comme le ferait n'importe quel module du serveur.
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
    const r = await request(app).get('/api/admin/activite').set(auth(admin));
    expect(r.status).toBe(200);
    const vu = r.body.sorties.versCetteMachine.find((s) => s.port === port);
    expect(vu?.connexions).toBeGreaterThanOrEqual(1);
    expect(r.body.sorties.versInternet.some((s) => s.port === port)).toBe(false);
  });

  it('compte les requêtes reçues par famille et décrit ce que le serveur garde', async () => {
    await request(app).get('/api/mail/folders').set(auth(membre));
    const r = await request(app).get('/api/admin/activite').set(auth(admin));
    expect(r.body.recu.requetes).toBeGreaterThan(0);
    expect(r.body.recu.familles.find((f) => f.nom === 'mail')?.requetes).toBeGreaterThanOrEqual(1);
    expect(r.body.garde.comptes).toBeGreaterThan(0);
    expect(typeof r.body.garde.messages).toBe('number');
    expect(r.body.serveur.tailleBase).toBeGreaterThan(0);
    // Aucune adresse de compte dans la réponse.
    expect(JSON.stringify(r.body)).not.toMatch(/@comet\.mail|@crymios\.mail/);
  });

  it('range une requête dans sa famille', () => {
    expect(_famille('/api/federation/v1/cles')).toBe('federation');
    expect(_famille('/.well-known/comet')).toBe('well-known');
    expect(_famille('/')).toBe('pages');
  });
});

describe('courbes des dernières 24 heures', () => {
  it('range chaque requête dans sa tranche de cinq minutes, avec ses erreurs', async () => {
    const avant = serie().points.at(-1);
    await request(app).get('/api/mail/folders').set(auth(membre));
    await request(app).get('/api/admin/activite').set(auth(membre)); // 403 : erreur du client
    const r = await request(app).get('/api/admin/activite').set(auth(admin));
    const { pasSecondes, points } = r.body.serie;
    expect(pasSecondes).toBe(300);
    expect(points).toHaveLength(TRANCHES);
    const derniere = points.at(-1);
    expect(derniere.mesure).toBe(true);
    expect(derniere.requetes - (avant.requetes || 0)).toBeGreaterThanOrEqual(2);
    expect(derniere.erreursClient - (avant.erreursClient || 0)).toBeGreaterThanOrEqual(1);
    // Les tranches se suivent de cinq minutes en cinq minutes.
    expect(Date.parse(points[1].t) - Date.parse(points[0].t)).toBe(PAS_MS);
  });

  it('avant le démarrage, rien n’est mesuré : les tranches sont absentes, pas à zéro', () => {
    const { points } = serie();
    const avant = points.filter((p) => !p.mesure);
    // Le serveur de test vient de démarrer : presque toute la fenêtre est « non mesurée ».
    expect(avant.length).toBeGreaterThan(TRANCHES - 3);
    expect(avant.every((p) => p.requetes === undefined)).toBe(true);
  });

  it('oublie ce qui sort de la fenêtre', () => {
    const vieux = Math.floor(Date.now() / PAS_MS) * PAS_MS - (TRANCHES + 5) * PAS_MS;
    _tranches.set(vieux, { requetes: 9, erreursClient: 0, erreursServeur: 0, sorties: 0, echecsSortie: 0 });
    serie();
    expect(_tranches.has(vieux)).toBe(false);
  });
});
