// La chaîne entière, sans rien simuler entre les deux bouts : courrier brut → relais dans le
// moteur de Cloudflare → pont de l'app de bureau → relève → disque → boîte de réception.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { courriel, lancerRelais, personne } from './banc.js';
import { lireCourrierLocal } from '../../client/src/courrier-local.js';
import { allerParLePont, messageErreur, monRelais, releverRelais } from '../../client/src/relais-releve.js';

const require = createRequire(import.meta.url);
const disque = require('../../desktop/courrier-local.cjs');
const { demander } = require('../../desktop/relais-courrier.cjs');

let lea; let relais; let racine; let pont; let moi;
// Le vrai transport de l'app ; seule la règle « https et nom public » est levée, le relais étant local.
const fetch = allerParLePont({ demander: (r) => demander(r, { origine: (u) => u }) });
beforeAll(async () => {
  racine = mkdtempSync(path.join(tmpdir(), 'crymios-chaine-'));
  pont = {
    identite: async () => ({ cle: 'c'.repeat(32), nom: 'PC' }), ecrire: async (c, n, o) => disque.ecrire(racine, c, n, o),
    lister: async (c) => disque.lister(racine, c), lire: async (c, n) => disque.lire(racine, c, n),
  };
  lea = await personne();
  relais = await lancerRelais({ CODE_INSTALLATION: lea.code });
  moi = await monRelais({ url: relais.url, identite: lea.identite, pont, fetch });
});
afterAll(async () => { await relais?.arreter(); rmSync(racine, { recursive: true, force: true }); });

it('un message envoyé au domaine arrive dans la boîte de réception, et le relais l’oublie', async () => {
  expect(await moi.etat()).toMatchObject({ dernier: null, cle: lea.rsa });
  await relais.livrer({ brut: courriel({ objet: 'Devis', corps: 'Voici le devis demandé.' }) });
  await relais.livrer({ vers: 'contact@acme.test', brut: courriel({ objet: 'Question', vers: 'contact@acme.test' }) });
  const compte = { relais: moi, email: 'lea@crymios.mail', publicKey: lea.rsa, privateKey: lea.privee, pont };
  expect(await releverRelais(compte)).toEqual({ gardes: 2, illisibles: 0, erreur: null });
  expect(await moi.etat()).toMatchObject({ enAttente: 0, dernier: expect.any(Number) });
  const boite = await lireCourrierLocal({ email: 'lea@crymios.mail', privateKey: lea.privee, pont });
  expect(boite.map((m) => [m.subject, m.relais.adresse, m.from.displayName]).sort()).toEqual([['Devis', 'lea@acme.test', 'Zoé'], ['Question', 'contact@acme.test', 'Zoé']]);
  expect(boite.find((m) => m.subject === 'Devis').body).toContain('Voici le devis demandé.');
  expect(await releverRelais(compte)).toMatchObject({ gardes: 0, erreur: null });
});

it('le relais de quelqu’un d’autre : un refus qui dit quoi faire', async () => {
  const paul = await personne();
  const e = await (await monRelais({ url: relais.url, identite: paul.identite, pont, fetch })).etat().catch((x) => x);
  expect(messageErreur(e)).toContain('un autre compte Crymios');
});
