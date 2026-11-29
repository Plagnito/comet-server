// Pont « réseau local » de l'application de bureau vers la box maison
// (desktop/canal-local.cjs). Electron ne tourne pas dans la suite : on branche le module
// sur de faux ipcMain/expéditeur, et sur un vrai serveur WebSocket local.
//
// Ce qui est protégé : une page compromise qui se servirait du pont pour joindre une
// adresse quelconque (Internet, autre chemin, identifiants dans l'adresse).
import { createRequire } from 'node:module';
import { describe, it, expect, afterAll } from 'vitest';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const { installerCanalLocal, adresseLocaleAutorisee } = require('../../desktop/canal-local.cjs');

describe('adresses que le pont accepte', () => {
  it.each([
    'ws://192.168.1.20:4799/canal', 'ws://10.0.0.5:4799/canal', 'ws://172.16.3.4:4799/canal',
    'ws://172.31.255.1:4799/canal', 'ws://127.0.0.1:4799/canal', 'ws://169.254.10.10:4799/canal',
  ])('accepte %s', (a) => expect(adresseLocaleAutorisee(a)).toBe(true));

  it.each([
    'ws://8.8.8.8:4799/canal', // Internet
    'ws://172.32.0.1:4799/canal', // hors 172.16/12
    'wss://192.168.1.20:4799/canal', 'http://192.168.1.20:4799/canal',
    'ws://192.168.1.20:4799/ws', 'ws://192.168.1.20:4799/canal?x=1', 'ws://192.168.1.20/canal',
    'ws://user:pw@192.168.1.20:4799/canal', 'ws://box.local:4799/canal', 'ws://192.168.1.300:4799/canal',
    'ws://[::1]:4799/canal', '', 'n\'importe quoi',
  ])('refuse %s', (a) => expect(adresseLocaleAutorisee(a)).toBe(false));
});

describe('transport des trames', () => {
  const serveur = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/canal' });
  serveur.on('connection', (ws) => ws.on('message', (d) => ws.send(Buffer.concat([Buffer.from([0xee]), d]))));
  afterAll(() => serveur.close());

  function faux() {
    const handles = new Map(); const ons = new Map(); const recus = [];
    const expediteur = { isDestroyed: () => false, send: (canal, ...args) => recus.push([canal, ...args]) };
    installerCanalLocal({
      gardeHandle: (c, f) => handles.set(c, f),
      gardeOn: (c, f) => ons.set(c, f),
    });
    const e = { sender: expediteur };
    return { ouvrir: (a) => handles.get('canal:ouvrir')(e, a), envoyer: (id, t) => ons.get('canal:envoyer')(e, id, t),
      fermer: (id) => ons.get('canal:fermer')(e, id), autre: (id, t) => ons.get('canal:envoyer')({ sender: {} }, id, t), recus };
  }

  it('relaie les trames binaires dans les deux sens', async () => {
    const p = faux();
    const id = await p.ouvrir(`ws://127.0.0.1:${serveur.address().port}/canal`);
    p.envoyer(id, new Uint8Array([1, 2, 3]));
    for (let i = 0; i < 50 && !p.recus.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(p.recus[0][0]).toBe('canal:trame');
    expect([...p.recus[0][2]]).toEqual([0xee, 1, 2, 3]);
    p.fermer(id);
    for (let i = 0; i < 50 && !p.recus.some((r) => r[0] === 'canal:fin'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(p.recus.some((r) => r[0] === 'canal:fin' && r[1] === id)).toBe(true);
  });

  it('refuse d\'ouvrir une adresse hors du réseau local', async () => {
    await expect(faux().ouvrir('ws://8.8.8.8:4799/canal')).rejects.toThrow(/réseau local/);
  });

  it('une autre page ne peut pas écrire sur un canal qu\'elle n\'a pas ouvert', async () => {
    const p = faux();
    const id = await p.ouvrir(`ws://127.0.0.1:${serveur.address().port}/canal`);
    p.autre(id, new Uint8Array([9]));
    await new Promise((r) => setTimeout(r, 150));
    expect(p.recus.filter((r) => r[0] === 'canal:trame')).toHaveLength(0);
    p.fermer(id);
  });
});
