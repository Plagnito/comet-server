// La vérification de mise à jour ne doit jamais rester pendante : le 11/12/2026, une
// requête à GitHub sans délai d'abandon a figé le déploiement plus d'une heure, en silence.
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { remoteCommit } from '../src/services/updater.js';

let serveur;
afterEach(() => new Promise((ok) => (serveur ? serveur.close(() => ok()) : ok())));

function demarrer(traiter) {
  const sockets = new Set();
  serveur = http.createServer(traiter);
  serveur.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const fermer = serveur.close.bind(serveur);
  serveur.close = (cb) => { for (const s of sockets) s.destroy(); fermer(cb); };
  return new Promise((ok) => serveur.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${serveur.address().port}/`)));
}

describe('remoteCommit', () => {
  it('lit le commit quand GitHub répond', async () => {
    const url = await demarrer((req, res) => res.end(JSON.stringify({ sha: 'abc1234def' })));
    await expect(remoteCommit({ url, delaiMs: 2000 })).resolves.toBe('abc1234def');
  });

  it('abandonne un serveur qui ne répond jamais, avec une erreur lisible', async () => {
    const url = await demarrer(() => { /* ne répond jamais */ });
    const debut = Date.now();
    await expect(remoteCommit({ url, delaiMs: 300 })).rejects.toThrow(/sans réponse après/);
    expect(Date.now() - debut).toBeLessThan(3000);
  });

  it('abandonne une réponse dont le corps s’arrête en route', async () => {
    const url = await demarrer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"sha":'); });
    await expect(remoteCommit({ url, delaiMs: 300 })).rejects.toThrow(/sans réponse après/);
  });

  it('signale un statut d’erreur de GitHub', async () => {
    const url = await demarrer((req, res) => { res.statusCode = 401; res.end('{}'); });
    await expect(remoteCommit({ url, delaiMs: 2000 })).rejects.toThrow('GitHub API 401');
  });
});
