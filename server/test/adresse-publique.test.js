// Un serveur renommé répond sous sa NOUVELLE adresse (principale) et sous l'ancienne, déclarée
// dans COMET_AUTRES_ADRESSES (en production : crymios.plagnito.com et comet.plagnito.com ; ici des
// domaines neutres, l'édition publique ne nomme pas l'instance de Plagnito).
//  - baseUrl(req) : un retour de connexion revient sous le nom par lequel on a été appelé,
//    s'il est DÉCLARÉ ; un en-tête Host forgé n'obtient que l'adresse principale.
//  - redirectionNom : les PAGES demandées sous l'ancien nom vont vers le nouveau ; jamais
//    l'API, ni l'application de bureau, ni un POST.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { baseUrl, adressesPubliques } from '../src/util/adresse-publique.js';
import { redirectionNom } from '../src/middleware/redirection-nom.js';

const VARS = ['COMET_BASE_URL', 'COMET_AUTRES_ADRESSES', 'COMET_REDIRIGER_DEPUIS'];
let avant;
beforeEach(() => { avant = Object.fromEntries(VARS.map((v) => [v, process.env[v]])); });
afterEach(() => { for (const v of VARS) { if (avant[v] === undefined) delete process.env[v]; else process.env[v] = avant[v]; } });

function appli() {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(redirectionNom);
  app.get('/api/base', (req, res) => res.json({ base: baseUrl(req) }));
  app.get('*', (req, res) => res.type('html').send('<p>page</p>'));
  app.post('*', (req, res) => res.json({ ok: true }));
  return app;
}

describe('adresse publique sous plusieurs noms', () => {
  it('une adresse DÉCLARÉE est rendue sous son nom ; un Host forgé n’obtient que la principale', async () => {
    process.env.COMET_BASE_URL = 'https://nouveau.example/';
    process.env.COMET_AUTRES_ADRESSES = 'https://ancien.example';
    const app = appli();
    expect(adressesPubliques()).toEqual(['https://nouveau.example', 'https://ancien.example']);
    expect((await request(app).get('/api/base').set('Host', 'ancien.example')).body.base).toBe('https://ancien.example');
    expect((await request(app).get('/api/base').set('Host', 'nouveau.example')).body.base).toBe('https://nouveau.example');
    expect((await request(app).get('/api/base').set('Host', 'piege.example.org')).body.base).toBe('https://nouveau.example');
  });

  it('sans COMET_BASE_URL, l’adresse de la requête (développement, instances sans adresse fixée)', async () => {
    delete process.env.COMET_BASE_URL; delete process.env.COMET_AUTRES_ADRESSES;
    const r = await request(appli()).get('/api/base').set('Host', 'localhost:4800');
    expect(r.body.base).toBe('http://localhost:4800');
  });
});

describe('redirection de l’ancien nom', () => {
  const page = (app, chemin = '/', entetes = {}) => {
    let r = request(app).get(chemin).set('Host', 'ancien.example').set('Accept', 'text/html,application/xhtml+xml');
    for (const [k, v] of Object.entries(entetes)) r = r.set(k, v);
    return r;
  };
  beforeEach(() => {
    process.env.COMET_BASE_URL = 'https://nouveau.example';
    process.env.COMET_REDIRIGER_DEPUIS = 'ancien.example';
  });

  it('une page de l’ancien nom va vers le nouveau, chemin et paramètres compris (302, non mémorisé)', async () => {
    const r = await page(appli(), '/rejoindre/abc?x=1');
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('https://nouveau.example/rejoindre/abc?x=1');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('jamais l’API, ni ce qui n’est pas une page, ni un POST, ni l’application de bureau', async () => {
    const app = appli();
    expect((await page(app, '/api/base')).status).toBe(200);
    expect((await request(app).get('/').set('Host', 'ancien.example').set('Accept', 'application/json')).status).toBe(200);
    expect((await request(app).post('/x').set('Host', 'ancien.example').set('Accept', 'text/html')).status).toBe(200);
    expect((await page(app, '/', { 'User-Agent': 'Mozilla/5.0 Chrome/120 Electron/30.0.0 Safari/537.36' })).status).toBe(200);
  });

  it('rien sans COMET_REDIRIGER_DEPUIS, et jamais de boucle sous le nouveau nom', async () => {
    const app = appli();
    expect((await request(app).get('/').set('Host', 'nouveau.example').set('Accept', 'text/html')).status).toBe(200);
    delete process.env.COMET_REDIRIGER_DEPUIS;
    expect((await page(app)).status).toBe(200);
  });
});
