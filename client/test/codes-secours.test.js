import { describe, it, expect } from 'vitest';
import { texteCodesSecours } from '../src/codes-secours.js';

describe('Fichier des codes de secours', () => {
  it('contient le compte, la consigne et chaque code sur sa ligne', () => {
    const codes = ['FC89C-307A4', '5DCC8-E7EC3'];
    const texte = texteCodesSecours(codes, 'marc@crymios.mail');
    const lignes = texte.split('\r\n');
    expect(lignes[0]).toBe('Crymios — codes de secours');
    expect(lignes).toContain('Compte : marc@crymios.mail');
    expect(texte).toMatch(/remplace une fois le code à 6 chiffres/);
    for (const code of codes) expect(lignes).toContain(code);
    expect(texte.endsWith('\r\n')).toBe(true);
  });

  it('se passe du compte s’il est inconnu', () => {
    expect(texteCodesSecours(['AAAAA-BBBBB'])).not.toMatch(/Compte :/);
  });
});
