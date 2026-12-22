// Le serveur et la box importent quelques fichiers du client. Le paquet npm et l'archive de la
// box tiennent chacun leur liste : un import ajouté sans y être reporté donne un paquet qui
// s'installe, mais ne démarre pas (vu le 22/12/2026 avec client/src/transparence.js).
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { INCLUS } from '../src/services/contenu-box.js';

const RACINE = join(import.meta.dirname, '..', '..');

/** Les fichiers atteints depuis `entree` par des imports relatifs, fixes ou à la demande. */
function atteints(entree) {
  const vus = new Set(); const file = [entree];
  while (file.length) {
    const f = file.pop();
    if (vus.has(f)) continue;
    vus.add(f);
    const abs = join(RACINE, f);
    if (!existsSync(abs)) continue;
    for (const m of readFileSync(abs, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      file.push(posix.join(posix.dirname(f), m[1]));
    }
  }
  return [...vus];
}
const horsServeur = (entree) => atteints(entree).filter((f) => !/^server\/(src|box)\//.test(f)).sort();

describe('paquets complets', () => {
  it('le paquet npm emporte tout ce que le serveur et la box importent', () => {
    const script = readFileSync(join(RACINE, 'scripts', 'paquet-npm.mjs'), 'utf8');
    const besoins = [...new Set([...horsServeur('server/src/server.js'), ...horsServeur('server/box/index.js')])];
    expect(besoins).toContain('client/src/transparence.js'); // le parcours voit bien les imports
    expect(besoins.filter((f) => !script.includes(`['${f}', '${f}']`))).toEqual([]);
  });

  it('l’archive de la box emporte tout ce que la box importe', () => {
    const besoins = horsServeur('server/box/index.js');
    expect(besoins).toContain('client/src/noise.js');
    expect(besoins.filter((f) => !INCLUS.includes(f))).toEqual([]);
  });
});
