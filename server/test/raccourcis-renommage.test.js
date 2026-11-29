// Renommage Comet → Crymios : l'app range les raccourcis à l'ancien nom laissés par la mise à jour.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { rangerAnciensRaccourcis } = require('../../desktop/raccourcis.cjs');

const EXE = 'C:\\Users\\lea\\AppData\\Local\\Programs\\Comet\\Comet.exe';
let racine;
afterEach(() => { if (racine) rmSync(racine, { recursive: true, force: true }); racine = null; });

// Un « raccourci » d'essai : un fichier dont le contenu est le chemin qu'il lance.
function preparer(fichiers) {
  racine = mkdtempSync(path.join(tmpdir(), 'comet-raccourcis-'));
  const menu = path.join(racine, 'menu'); const bureau = path.join(racine, 'bureau');
  mkdirSync(menu); mkdirSync(bureau);
  for (const [rel, cible] of Object.entries(fichiers)) writeFileSync(path.join(racine, rel), cible);
  const lancer = (extra = {}) => rangerAnciensRaccourcis({
    dossiers: [menu, bureau], ancienNom: 'Comet', nouveauNom: 'Crymios', exe: EXE,
    lireLien: (lien) => ({ target: readFileSync(lien, 'utf8') }), fs, ...extra,
  });
  return { menu, bureau, lancer, existe: (rel) => existsSync(path.join(racine, rel)) };
}

describe('Renommage Crymios : raccourcis à l\'ancien nom', () => {
  it('supprime le doublon quand le nouveau raccourci existe (cas constaté après la mise à jour)', () => {
    const r = preparer({ 'menu/Comet.lnk': EXE, 'menu/Crymios.lnk': EXE, 'bureau/Comet.lnk': EXE, 'bureau/Crymios.lnk': EXE });
    const actions = r.lancer();
    expect(actions).toHaveLength(2);
    expect(r.existe('menu/Comet.lnk')).toBe(false);
    expect(r.existe('bureau/Comet.lnk')).toBe(false);
    expect(r.existe('menu/Crymios.lnk')).toBe(true);
    expect(r.existe('bureau/Crymios.lnk')).toBe(true);
  });

  it("renomme l'ancien quand il est seul : l'utilisateur garde son raccourci", () => {
    const r = preparer({ 'bureau/Comet.lnk': EXE });
    r.lancer();
    expect(r.existe('bureau/Comet.lnk')).toBe(false);
    expect(r.existe('bureau/Crymios.lnk')).toBe(true);
  });

  it("ne touche pas un « Comet.lnk » qui lance un autre programme", () => {
    const r = preparer({ 'bureau/Comet.lnk': 'C:\\Jeux\\Comet\\Comet.exe', 'bureau/Crymios.lnk': EXE });
    expect(r.lancer()).toEqual([]);
    expect(r.existe('bureau/Comet.lnk')).toBe(true);
  });

  it('compare les chemins sans tenir compte de la casse (Windows)', () => {
    const r = preparer({ 'menu/Comet.lnk': EXE.toUpperCase(), 'menu/Crymios.lnk': EXE });
    r.lancer();
    expect(r.existe('menu/Comet.lnk')).toBe(false);
  });

  it('ne fait rien sans nouveau nom, ou si le nom n\'a pas changé', () => {
    const r = preparer({ 'menu/Comet.lnk': EXE });
    expect(r.lancer({ nouveauNom: undefined })).toEqual([]);
    expect(r.lancer({ nouveauNom: 'Comet' })).toEqual([]);
    expect(r.existe('menu/Comet.lnk')).toBe(true);
  });

  it("un raccourci illisible n'empêche pas le démarrage", () => {
    const r = preparer({ 'menu/Comet.lnk': EXE });
    expect(() => r.lancer({ lireLien: () => { throw new Error('lien cassé'); } })).not.toThrow();
    expect(r.existe('menu/Comet.lnk')).toBe(true);
  });
});
