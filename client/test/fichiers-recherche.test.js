// Recherche dans les Fichiers (client/src/fichiers-recherche.js, carnet n° 66).
// Ce que ces tests protègent :
//   • la recherche trouve un fichier rangé loin dans les sous-dossiers, avec son chemin ;
//   • elle ignore accents et casse, et demande tous les mots ;
//   • elle n'ouvre ni un dossier illisible, ni un dossier d'un autre serveur, ni deux fois le
//     même dossier ; un dossier qui ne s'ouvre pas n'arrête pas le reste ;
//   • elle s'arrête au plafond annoncé et le dit.
import { describe, it, expect } from 'vitest';
import { normaliser, correspond, indexer, chercher } from '../src/fichiers-recherche.js';

const d = (id, nom, extra = {}) => ({ id, type: 'dossier', nom, ...extra });
const f = (id, nom) => ({ id, type: 'fichier', nom });

describe('la comparaison des noms', () => {
  it('ignore accents, casse et ordre des mots', () => {
    expect(normaliser('  Été  À la MER ')).toBe('ete a la mer');
    expect(correspond('Photos été 2026.jpg', 'ETE photos')).toBe(true);
    expect(correspond('Photos été 2026.jpg', 'hiver')).toBe(false);
    expect(correspond('Photos', '   ')).toBe(false);
  });
});

describe('le parcours', () => {
  const arbre = {
    a: [f('a1', 'Facture janvier.pdf'), d('b', 'Sous-dossier')],
    b: [f('b1', 'Facture février.pdf'), d('c', 'Encore plus bas')],
    c: [f('c1', 'facture mars.PDF')],
  };
  const lister = async (dossier) => { if (dossier.id === 'casse') throw new Error('404'); return arbre[dossier.id] || []; };

  it('trouve un fichier rangé loin, avec le chemin qui y mène', async () => {
    const index = await indexer([d('a', 'Compta'), f('r1', 'notes.txt')], lister);
    expect(index.complet).toBe(true);
    const r = chercher(index, 'facture mars');
    expect(r).toHaveLength(1);
    expect(r[0].noeud.id).toBe('c1');
    expect(r[0].chemin.map((x) => x.nom)).toEqual(['Compta', 'Sous-dossier', 'Encore plus bas']);
    expect(chercher(index, 'facture').map((x) => x.noeud.id).sort()).toEqual(['a1', 'b1', 'c1']);
  });

  it('n’ouvre ni l’illisible, ni le distant, ni deux fois le même ; un échec n’arrête pas le reste', async () => {
    const ouverts = [];
    const espion = async (dossier) => { ouverts.push(dossier.id); return lister(dossier); };
    const index = await indexer([
      d('a', 'Compta'), d('a', 'Compta (partagé deux fois)'), d('x', '?', { illisible: true }),
      d('y', 'Chez un autre serveur', { distant: { domaine: 'autre.example' } }), d('casse', 'Retiré'),
    ], espion);
    expect(ouverts.sort()).toEqual(['a', 'b', 'c', 'casse']);
    expect(index.erreurs).toBe(1);
    expect(chercher(index, 'mars')).toHaveLength(1);
    expect(chercher(index, '?')).toHaveLength(0); // un illisible ne sort jamais
  });

  it('s’arrête au plafond et le dit', async () => {
    const large = { z: Array.from({ length: 50 }, (_, i) => f(`z${i}`, `fichier ${i}`)) };
    const index = await indexer([d('z', 'Beaucoup')], async (x) => large[x.id], { max: 20 });
    expect(index.elements).toHaveLength(20);
    expect(index.complet).toBe(false);
  });
});
