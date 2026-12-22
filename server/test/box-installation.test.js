// Box maison : l'installation en une commande (deploy/installer-box.sh, servi par le central)
// et le paquet de code que le central remet à une box appairée.
//
// Ce que ces tests protègent :
//   • un paquet qui emporterait des secrets (.env), des données (data/) ou des tests ;
//   • un paquet donné à n'importe qui (le dépôt est privé) ;
//   • une adresse forgée par l'en-tête Host qui finirait écrite dans un script shell.
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';

let jeton, leaToken;

/** Lit une archive tar (ustar) : chemin → contenu. */
function lireTar(octets) {
  const out = new Map();
  let i = 0;
  while (i + 512 <= octets.length) {
    const h = octets.subarray(i, i + 512);
    if (h.every((b) => b === 0)) break;
    const champ = (a, n) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const nom = champ(0, 100); const prefixe = champ(345, 155);
    const taille = parseInt(champ(124, 12).trim(), 8);
    // Somme de contrôle : celle que tar vérifie, champ compté comme des espaces.
    const somme = [...h].reduce((s, b, k) => s + (k >= 148 && k < 156 ? 32 : b), 0);
    expect(parseInt(champ(148, 8).trim(), 8)).toBe(somme);
    out.set(prefixe ? `${prefixe}/${nom}` : nom, octets.subarray(i + 512, i + 512 + taille));
    i += 512 + Math.ceil(taille / 512) * 512;
  }
  return out;
}

beforeAll(async () => {
  const lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  leaToken = signToken(lea);
  jeton = (await request(app).post('/api/box').set('Authorization', `Bearer ${leaToken}`).send({ currentPassword: 'comet1234', })).body.jeton;
});

describe('le script d\'installation', () => {
  it('est public, et arrive avec l\'adresse de ce serveur déjà remplie', async () => {
    const r = await request(app).get('/api/box/installer.sh').set('Host', 'comet.exemple.org');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/shellscript/);
    expect(r.text.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(r.text).toContain('CENTRAL_PAR_DEFAUT="http://comet.exemple.org"');
    // Fins de ligne Unix : un script en CRLF casse bash (« $'\r': command not found »).
    expect(r.text.includes('\r')).toBe(false);
  });

  it('n\'écrit jamais dans le script une adresse qui n\'en a pas la forme', async () => {
    const r = await request(app).get('/api/box/installer.sh').set('Host', 'x";rm -rf /;"');
    expect(r.status).toBe(200);
    expect(r.text).toContain('CENTRAL_PAR_DEFAUT=""');
    expect(r.text).not.toContain('rm -rf /;');
  });

  it('sert le script Windows (E1), en UTF-8, avec l’adresse du serveur', async () => {
    const r = await request(app).get('/api/box/installer.ps1').set('Host', 'comet.exemple.org');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/plain; charset=utf-8/);
    expect(r.text).toContain("$CentralParDefaut = 'http://comet.exemple.org'");
    expect(r.text).toContain('code de vérification');
  });

  it('le script Windows n’accueille jamais une adresse qui pourrait sortir des apostrophes', async () => {
    const r = await request(app).get('/api/box/installer.ps1').set('Host', "x';Remove-Item C:/ -Recurse;'");
    expect(r.text).toContain("$CentralParDefaut = ''");
    expect(r.text).not.toContain('Remove-Item C:');
  });
});

describe('le paquet de la box', () => {
  it('n\'est remis qu\'à une box appairée', async () => {
    expect((await request(app).get('/api/box/paquet')).status).toBe(401);
    expect((await request(app).get('/api/box/paquet').set('Authorization', `Bearer ${leaToken}`)).status).toBe(401);
    expect((await request(app).get('/api/box/paquet').set('Authorization', 'Bearer cbx_faux')).status).toBe(401);
  });

  it('contient ce que la box exécute, et rien de ce qui ne doit pas quitter le serveur', async () => {
    const r = await request(app).get('/api/box/paquet').set('Authorization', `Bearer ${jeton}`)
      .buffer(true).parse((res, cb) => { const m = []; res.on('data', (d) => m.push(d)); res.on('end', () => cb(null, Buffer.concat(m))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/gzip');
    const tar = lireTar(gunzipSync(r.body));
    for (const attendu of ['server/box/index.js', 'server/box/stockage.js', 'server/src/routes/mail.js', 'server/src/db.js',
      'server/package.json', 'server/package-lock.json', 'client/src/noise.js', 'server/box/VERSION']) {
      expect(tar.has(attendu), attendu).toBe(true);
    }
    const chemins = [...tar.keys()];
    expect(chemins.filter((c) => /(^|\/)(\.env|node_modules|data|test)(\/|$)/.test(c) || c.includes('.env'))).toEqual([]);
    expect(tar.get('server/box/VERSION').toString().trim()).toBe(r.headers['x-comet-box-version']);
    // Le code du paquet est bien celui du dépôt, à l'octet.
    const { readFileSync } = await import('node:fs');
    expect(tar.get('client/src/noise.js').equals(readFileSync(new URL('../../client/src/noise.js', import.meta.url)))).toBe(true);
  });
});
