// Arrière-plans (client/src/fonds.js) : l'alternance d'un démarrage à l'autre, et les réglages
// gardés dans le navigateur. Chaque « démarrage » est un nouveau chargement du module.
import { describe, it, expect, beforeEach, vi } from 'vitest';

let stock;
beforeEach(() => {
  stock = new Map();
  globalThis.localStorage = {
    getItem: (k) => (stock.has(k) ? stock.get(k) : null),
    setItem: (k, v) => stock.set(k, String(v)),
    removeItem: (k) => stock.delete(k),
  };
  globalThis.document = { documentElement: { getAttribute: () => null } };
  vi.resetModules();
});
const demarrer = async () => { vi.resetModules(); return import('../src/fonds.js'); };

describe('fonds de l’application', () => {
  it('trois fonds par défaut, chacun avec son image et sa vignette', async () => {
    const { FONDS } = await demarrer();
    expect(FONDS).toHaveLength(3);
    for (const f of FONDS) {
      expect(f.url).toBeTruthy();
      expect(f.vignette).toBeTruthy();
      expect(f.nom).toBeTruthy();
    }
    expect(new Set(FONDS.map((f) => f.id)).size).toBe(3);
  });

  it('un autre fond à chaque démarrage, puis on recommence au premier', async () => {
    const vus = [];
    for (let i = 0; i < 4; i += 1) vus.push((await demarrer()).fondEnAlternance().id);
    const { FONDS } = await demarrer();
    expect(vus.slice(0, 3)).toEqual(FONDS.map((f) => f.id));
    expect(vus[3]).toBe(FONDS[0].id);
  });

  it('un seul tirage par démarrage : écran de connexion et application montrent le même fond', async () => {
    const m = await demarrer();
    const a = m.fondEnAlternance();
    expect(m.fondEnAlternance()).toBe(a);
    expect(m.fondEnAlternance()).toBe(a);
    expect((await demarrer()).fondEnAlternance()).not.toBe(a);
  });

  it('un compteur abîmé ne casse pas l’alternance', async () => {
    stock.set('comet.fond.tour', 'n’importe quoi');
    const { fondEnAlternance, FONDS } = await demarrer();
    expect(FONDS).toContain(fondEnAlternance());
  });

  it('choix inconnu → alterner ; les choix valides sont gardés', async () => {
    const m = await demarrer();
    expect(m.choixFond()).toBe('alterner');
    stock.set('comet.fond', 'javascript:alert(1)');
    expect(m.choixFond()).toBe('alterner');
    for (const c of ['aucun', 'perso', m.FONDS[1].id]) { m.reglerChoix(c); expect(m.choixFond()).toBe(c); }
  });

  it('transparence : sans réglage, chaque thème a la sienne ; un réglage est borné', async () => {
    const m = await demarrer();
    expect(m.voileChoisi()).toBeNull();
    expect(m.voileFond()).toBe(0.66);
    document.documentElement.getAttribute = () => 'dark';
    expect(m.voileFond()).toBe(0.6);
    m.reglerVoile(5); expect(m.voileChoisi()).toBe(m.VOILE_MAX);
    m.reglerVoile(0.05); expect(m.voileChoisi()).toBe(m.VOILE_MIN);
    m.reglerVoile(0.8); expect(m.voileFond()).toBe(0.8);
  });
});
