import { afterEach, expect, it } from 'vitest';
import { courriel, lancerRelais, personne } from './banc.js';

let relais;
afterEach(() => relais?.arreter());
const accueil = async () => (await (await fetch(relais.url)).text()).match(/data-etat="(\w+)"/)[1];

it('sans code : la page le dit, et le courrier attend chez l’expéditeur au lieu d’être perdu', async () => {
  relais = await lancerRelais();
  expect(await accueil()).toBe('absent');
  const r = await relais.livrer({ brut: courriel() });
  expect(r.status).toBe(500); // une exception : Cloudflare répond 4xx, l'expéditeur réessaie
  // Le journal passe par la sortie de wrangler : il peut arriver après la réponse HTTP.
  await expect.poll(() => relais.journal(), { timeout: 10_000 }).toContain('code_installation');
});

it('code coupé au copier-coller : la page le dit, rien n’est chiffré pour personne', async () => {
  const lea = await personne();
  relais = await lancerRelais({ CODE_INSTALLATION: lea.code.slice(0, -12) });
  expect(await accueil()).toBe('faux');
  expect((await relais.livrer({ brut: courriel() })).status).toBe(500);
});

it('trop gros : refus clair ; boîte pleine : le courrier attend', async () => {
  const lea = await personne();
  relais = await lancerRelais({ CODE_INSTALLATION: lea.code, TAILLE_MAX_MO: 5, PLACE_MAX_MO: 1 });
  expect(await accueil()).toBe('bon');
  const gros = await relais.livrer({ brut: courriel({ corps: 'x'.repeat(5.5e6) }) });
  expect([gros.status, await gros.text()]).toEqual([400, expect.stringContaining('trop gros')]);
  expect((await relais.livrer({ brut: courriel({ corps: 'x'.repeat(8e5) }) })).status).toBe(200);
  expect((await relais.livrer({ brut: courriel({ corps: 'x'.repeat(8e5) }) })).status).toBe(500);
  await expect.poll(() => relais.journal(), { timeout: 10_000 }).toContain('boite_pleine');
});
