// desktop.yml : les fichiers transitent par une release « de chantier » (scripts/release-chantier.mjs).
// Le serveur sert la release la plus récente qui contient un installateur : un chantier à moitié
// rempli ne doit jamais ressembler à une vraie version.
import { describe, it, expect } from 'vitest';
import { nomDepose, nomRecupere, aDeposer, SUFFIXE } from '../../scripts/release-chantier.mjs';
import { mapRelease } from '../src/services/releases.js';

describe('release de chantier', () => {
  it("un fichier déposé n'est jamais reconnu comme installateur par le serveur", () => {
    const assets = ['Crymios-Setup-1.0.5.exe', 'Crymios-1.0.5.dmg', 'Crymios-1.0.5.AppImage', 'latest.yml']
      .map((n) => ({ name: nomDepose(n), size: 1 }));
    expect(mapRelease({ tag_name: 'chantier-1-1', assets }).assets).toEqual([]);
  });

  it('le nom récupéré est exactement le nom construit', () => {
    for (const n of ['Crymios-Setup-1.0.5.exe', 'Crymios-Setup-1.0.5.exe.blockmap', 'latest-linux.yml']) {
      expect(nomRecupere(nomDepose(n))).toBe(n);
    }
    expect(nomRecupere('autre.exe')).toBeNull();
    expect(SUFFIXE).toBe('.envoi');
  });

  it('dépose installateurs, blockmap et canaux, pas les journaux de construction', () => {
    expect(['Crymios-Setup-1.0.5.exe', 'x.exe.blockmap', 'latest.yml', 'latest-mac.yml', 'Crymios-1.0.5.deb'].every(aDeposer)).toBe(true);
    expect(['builder-debug.yml', 'builder-effective-config.yaml', 'win-unpacked', 'app-update.yml.txt'].some(aDeposer)).toBe(false);
  });
});
