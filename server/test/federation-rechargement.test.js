// Une requête fédérée mal signée provoque une relecture FORCÉE du /.well-known de
// l'émetteur annoncé (il a peut-être changé de clé). Sans quota, chaque requête au nom
// d'un domaine tiers faisait relire ce domaine : le serveur devenait un outil pour le
// marteler. La relecture forcée est désormais limitée à 5 par minute et par domaine —
// une vraie rotation n'en demande qu'une, elle reste donc vue immédiatement.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const appels = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/federation/reseau.js', async (original) => ({
  ...(await original()),
  appeler: vi.fn(async () => { appels.n++; return { statut: 404, entetes: {}, corps: Buffer.alloc(0) }; }),
}));

const { decouvrir } = await import('../src/federation/pairs.js');

beforeEach(() => { appels.n = 0; });

describe('relecture forcée du /.well-known d’un pair', () => {
  it('reste immédiate pour une rotation (la première relecture forcée part aussitôt)', async () => {
    await expect(decouvrir('pair-qui-tourne.test')).rejects.toThrow();
    await expect(decouvrir('pair-qui-tourne.test', { forcer: true })).rejects.toThrow();
    expect(appels.n).toBe(2);
  });

  it('est plafonnée à 5 par minute, même forcée à répétition', async () => {
    await expect(decouvrir('cible-tierce.test')).rejects.toThrow();
    for (let i = 0; i < 20; i++) await expect(decouvrir('cible-tierce.test', { forcer: true })).rejects.toThrow();
    expect(appels.n).toBe(1 + 5);
  });

  it('repart une minute plus tard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await expect(decouvrir('autre-cible.test')).rejects.toThrow();
      for (let i = 0; i < 10; i++) await expect(decouvrir('autre-cible.test', { forcer: true })).rejects.toThrow();
      expect(appels.n).toBe(6);
      vi.setSystemTime(Date.now() + 61_000);
      await expect(decouvrir('autre-cible.test', { forcer: true })).rejects.toThrow();
      expect(appels.n).toBe(7);
    } finally { vi.useRealTimers(); }
  });
});
