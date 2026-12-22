// Langue de l'interface (client/src/i18n.js) et contrôle des traductions.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isValidElement } from 'react';

const DICO = {
  Envoyer: 'Send',
  'Bonjour {nom}, {n} message(s)': 'Hello {nom}, {n} message(s)',
  'Clé désignée <1>non branchée</1>. Branchez-la.': 'Designated key <1>not plugged in</1>. Plug it in.',
  'Avec <1>{vers}</1> et votre mot de passe.': 'With <1>{vers}</1> and your password.',
};

async function charger({ navigateur, choix } = {}) {
  vi.resetModules();
  vi.doMock('../src/langues/en.json', () => ({ default: DICO }));
  if (navigateur) {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { documentElement: {} });
    vi.stubGlobal('navigator', { language: navigateur, languages: [navigateur] });
    const stock = new Map(choix ? [['crymios.langue', choix]] : []);
    vi.stubGlobal('localStorage', { getItem: (k) => stock.get(k) ?? null, setItem: (k, v) => stock.set(k, v), removeItem: (k) => stock.delete(k) });
  }
  return import('../src/i18n.js');
}

afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock('../src/langues/en.json'); });

// Texte d'un fragment rendu par tr() : morceaux de texte et éléments à plat.
function aplatir(x) {
  if (x == null || typeof x === 'boolean') return '';
  if (typeof x === 'string' || typeof x === 'number') return String(x);
  if (Array.isArray(x)) return x.map(aplatir).join('');
  if (isValidElement(x)) {
    const dedans = aplatir(x.props.children);
    return typeof x.type === 'string' ? `<${x.type}>${dedans}</${x.type}>` : dedans;
  }
  return '';
}

describe('i18n', () => {
  it('hors navigateur, reste en français quelle que soit la langue du système', async () => {
    vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'] });
    const m = await charger();
    expect(m.langue).toBe('fr');
    expect(m.tr('Envoyer')).toBe('Envoyer');
    expect(m.locale()).toBe('fr-FR');
  });

  it('suit la langue du navigateur, et le choix enregistré passe devant', async () => {
    expect((await charger({ navigateur: 'en-GB' })).langue).toBe('en');
    expect((await charger({ navigateur: 'de-DE' })).langue).toBe('fr');
    expect((await charger({ navigateur: 'en-US', choix: 'fr' })).langue).toBe('fr');
    expect((await charger({ navigateur: 'fr-FR', choix: 'en' })).langue).toBe('en');
  });

  it('traduit, remplace les variables et retombe sur le français', async () => {
    const m = await charger({ navigateur: 'en-GB' });
    expect(m.tr('Envoyer')).toBe('Send');
    expect(m.tr('Bonjour {nom}, {n} message(s)', { nom: 'Léa', n: 3 })).toBe('Hello Léa, 3 message(s)');
    expect(m.tr('Pas encore traduit')).toBe('Pas encore traduit');
    expect(m.locale()).toBe('en-GB');
  });

  it('recrée les balises autour du texte traduit', async () => {
    const m = await charger({ navigateur: 'en-GB' });
    const { createElement } = await import('react');
    const r = m.tr('Clé désignée <1>non branchée</1>. Branchez-la.', null, [createElement('b')]);
    expect(aplatir(r)).toBe('Designated key <b>not plugged in</b>. Plug it in.');
    const r2 = m.tr('Avec <1>{vers}</1> et votre mot de passe.', { vers: 'lea@x.mail' }, [createElement('b')]);
    expect(aplatir(r2)).toBe('With <b>lea@x.mail</b> and your password.');
    const fr = (await charger({ navigateur: 'fr-FR' })).tr('Clé désignée <1>non branchée</1>. Branchez-la.', null, [createElement('b')]);
    expect(aplatir(fr)).toBe('Clé désignée <b>non branchée</b>. Branchez-la.');
  });

  it('une variable élément React rend un fragment', async () => {
    const m = await charger({ navigateur: 'en-GB' });
    const { createElement } = await import('react');
    const r = m.tr('Bonjour {nom}, {n} message(s)', { nom: createElement('b', null, 'Léa'), n: 2 });
    expect(aplatir(r)).toBe('Hello <b>Léa</b>, 2 message(s)');
  });
});

describe('traductions du client', () => {
  it('variables, balises et espaces identiques ; aucun module du serveur ni de la box n’importe i18n.js', () => {
    const script = fileURLToPath(new URL('../scripts/verifier-langues.mjs', import.meta.url));
    // execFileSync lève si le code de sortie n'est pas 0 : le message montre la sortie.
    expect(() => execFileSync(process.execPath, [script], { encoding: 'utf8' })).not.toThrow();
  });
});
