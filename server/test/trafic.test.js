// FLUX DE DONNÉES (carnet n° 65) : ce qui entre dans le serveur et ce qui en sort, en octets,
// heure par heure. Ce fichier doit trancher :
//   • les octets comptés sont ceux qui passent VRAIMENT sur les connexions (un envoi de 300 ko
//     se voit en reçu, son téléchargement en envoyé) ;
//   • ils survivent au relevé suivant (rangés en base, pas seulement en mémoire) ;
//   • la vue par jour additionne les heures, et une heure sans rien vaut 0 ;
//   • seul un administrateur lit le flux.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import { suivreServeur, releverTout, flux, cleHeure } from '../src/services/trafic.js';

function compte(admin = false) {
  const email = `trafic-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, is_admin) VALUES (?, ?, ?, ?)')
    .run(email, 'Trafic', 'x', admin ? 1 : 0).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { Authorization: `Bearer ${signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid)}` };
}

let serveur; let port;
beforeAll(async () => {
  const mini = express();
  mini.post('/envoi', (req, res) => { let n = 0; req.on('data', (c) => { n += c.length; }); req.on('end', () => res.json({ n })); });
  mini.get('/telechargement', (req, res) => res.send(Buffer.alloc(500_000, 7)));
  serveur = http.createServer(mini);
  suivreServeur(serveur);
  await new Promise((r) => serveur.listen(0, '127.0.0.1', r));
  port = serveur.address().port;
  releverTout(); // part d'un relevé propre
});
afterAll(() => new Promise((r) => serveur.close(r)));

const appel = (methode, chemin, corps) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: chemin, method: methode, agent: false }, (res) => {
    res.resume(); res.on('end', resolve);
  });
  req.on('error', reject);
  if (corps) req.write(corps);
  req.end();
});
const ligne = () => db.prepare('SELECT * FROM trafic_heures WHERE heure = ?').get(cleHeure()) || { recus: 0, envoyes: 0 };

describe('le comptage', () => {
  it('compte en reçu ce qui est envoyé au serveur, en envoyé ce qui en est téléchargé', async () => {
    const avant = (releverTout(), ligne());
    await appel('POST', '/envoi', Buffer.alloc(300_000, 1));
    await appel('GET', '/telechargement');
    await new Promise((r) => setTimeout(r, 50)); // fermeture des sockets
    releverTout();
    const apres = ligne();
    expect(apres.recus - avant.recus).toBeGreaterThanOrEqual(300_000);
    expect(apres.recus - avant.recus).toBeLessThan(310_000);
    expect(apres.envoyes - avant.envoyes).toBeGreaterThanOrEqual(500_000);
    expect(apres.envoyes - avant.envoyes).toBeLessThan(510_000);
  });

  it('la vue par heure couvre 24 heures, la vue par jour additionne les heures', () => {
    const maintenant = Date.now();
    const h = flux(1, maintenant);
    expect(h.points).toHaveLength(24);
    expect(h.pasSecondes).toBe(3600);
    const j = flux(7, maintenant);
    expect(j.points).toHaveLength(7);
    expect(j.totaux.recus).toBe(j.points.reduce((s, p) => s + p.recus, 0));
    const aujourdhui = new Date(maintenant).toISOString().slice(0, 10);
    const heuresDuJour = flux(2, maintenant).points.filter((p) => p.t.startsWith(aujourdhui));
    expect(j.points.at(-1).recus).toBe(heuresDuJour.reduce((s, p) => s + p.recus, 0));
    expect(j.points.at(-1).recus).toBeGreaterThanOrEqual(300_000);
  });
});

describe('la lecture par l’administration', () => {
  it('rend le flux à un administrateur, pas à un compte ordinaire', async () => {
    const r = await request(app).get('/api/admin/trafic?jours=30').set(compte(true));
    expect(r.status).toBe(200);
    expect(r.body.points).toHaveLength(30);
    expect(r.body.totaux.recus).toBeGreaterThanOrEqual(300_000);
    expect((await request(app).get('/api/admin/trafic').set(compte(false))).status).toBe(403);
  });
});
