// Archivage sur clé USB, côté page (client/src/archive-usb.js), avec le VRAI module disque
// (desktop/archive-usb.cjs) sur un dossier temporaire et un serveur simulé.
//
// Ce que ces tests protègent :
//   • un oubli demandé au serveur AVANT que la copie soit relue et ouverte sur la clé ;
//   • un fichier sur la clé qui contiendrait quoi que ce soit de lisible ;
//   • un élément archivé sans ses pièces jointes encore en route ;
//   • une archive qu'on ne saurait plus relire dans l'app.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPair, encryptMessage, exportPublicKey } from '../src/crypto.js';
import { archiver, lireArchive, dossierCompte, ouvrirLot, nomLot } from '../src/archive-usb.js';

const require = createRequire(import.meta.url);
const disque = require('../../desktop/archive-usb.cjs');

const EMAIL = 'lea@crymios.mail';
let racine; let paire; let publique;

// Le pont de bureau, branché sur le vrai module disque (sans Electron).
const pontReel = () => ({
  ecrire: async (r, c, n, o) => disque.ecrireVerifie(r, c, n, o),
  lister: async (r, c) => disque.lister(r, c),
  lire: async (r, c, n) => disque.lire(r, c, n),
});

beforeEach(async () => {
  racine = mkdtempSync(path.join(tmpdir(), 'crymios-cle-'));
  disque.marquer(racine);
  paire = await generateKeyPair();
  publique = await exportPublicKey(paire); // base64 SPKI, comme le profil du compte
});
afterEach(() => rmSync(racine, { recursive: true, force: true }));

async function chiffreServeur(objet) {
  const enc = await encryptMessage(objet, { [EMAIL]: publique });
  return { ciphertext: enc.ciphertext, iv: enc.iv, encKey: enc.keys[EMAIL] };
}

/** Un serveur simulé : des pages, et un journal des appels d'oubli. */
function serveur(items, { oubliEchoue = false } = {}) {
  const appels = [];
  const restants = new Map(items.map((i) => [i.itemId, i]));
  return {
    appels, restants,
    get: async (p) => {
      appels.push(['GET', p]);
      const apres = Number(new URL(`http://x/api${p}`).searchParams.get('apres'));
      const page = [...restants.values()].filter((i) => i.itemId > apres).slice(0, 2);
      const suite = [...restants.values()].some((i) => i.itemId > (page.at(-1)?.itemId ?? Infinity)) ? page.at(-1).itemId : null;
      return { items: page, suite };
    },
    post: async (p, corps) => {
      appels.push(['POST', p, corps]);
      if (oubliEchoue) throw new Error('réseau');
      for (const id of corps.itemIds) restants.delete(id);
      return { oublies: corps.itemIds.length, refuses: 0 };
    },
  };
}

const base = (itemId) => ({ itemId, folder: 'inbox', sentAt: `2026-0${itemId}-01 10:00:00`, from: { email: 'bob@crymios.mail', displayName: 'Bob' }, to: [{ email: EMAIL }], cc: [] });

describe('archivage sur clé USB', () => {
  it('écrit, relit, ouvre, PUIS fait oublier ; la clé ne contient rien de lisible', async () => {
    const items = [
      { ...base(1), chiffre: true, ...(await chiffreServeur({ subject: 'Secret chiffré', body: 'corps chiffré' })) },
      { ...base(2), chiffre: false, subject: 'Facture du dehors', body: 'Montant : 42 euros', bodyHtml: null, pieces: [{ index: 0, nom: 'f.pdf', type: 'application/pdf', taille: 3, etat: 'presente' }] },
      { ...base(3), chiffre: false, subject: 'Sans pièce', body: 'Bonjour', bodyHtml: null, pieces: [{ index: 0, nom: 'x.bin', type: 'x', taille: 0, etat: 'refusee' }] },
    ];
    const srv = serveur(items);
    const ordre = [];
    const pont = pontReel();
    const pontTrace = { ...pont, ecrire: async (...a) => { ordre.push('ecrire'); return pont.ecrire(...a); }, lire: async (...a) => { ordre.push('lire'); return pont.lire(...a); } };
    const reseau = { get: srv.get, post: async (...a) => { ordre.push('oublier'); return srv.post(...a); } };

    const bilan = await archiver({
      racine, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, jours: 30,
      pont: pontTrace, reseau, telecharger: async () => new Uint8Array([1, 2, 3]).buffer,
    });
    expect(bilan).toMatchObject({ archives: 3, enAttente: 0, erreur: null });
    expect(bilan.lots).toBe(2);
    expect(ordre).toEqual(['ecrire', 'lire', 'oublier', 'ecrire', 'lire', 'oublier']);
    expect(srv.restants.size).toBe(0);

    // Rien de lisible sur la clé, ni l'adresse du compte dans les noms de dossiers.
    const dossier = path.join(racine, disque.DOSSIER, await dossierCompte(EMAIL));
    const brut = readdirSync(dossier).map((n) => readFileSync(path.join(dossier, n), 'utf8')).join('');
    for (const lisible of ['Facture', '42 euros', 'Bonjour', 'Secret', 'bob@', 'lea@crymios']) expect(brut).not.toContain(lisible);
    expect(readdirSync(path.join(racine, disque.DOSSIER)).join()).not.toContain('lea');

    // Et l'app relit tout.
    const lu = await lireArchive({ racine, email: EMAIL, privateKey: paire.privateKey, pont });
    expect(lu.illisibles).toBe(0);
    expect(lu.messages.map((m) => m.subject).sort()).toEqual(['Facture du dehors', 'Sans pièce', 'Secret chiffré']);
    const facture = lu.messages.find((m) => m.subject === 'Facture du dehors');
    expect(facture.pieces[0]).toMatchObject({ nom: 'f.pdf', donnees: 'AQID' });
    expect(lu.messages.find((m) => m.subject === 'Sans pièce').pieces[0]).toMatchObject({ absente: 'refusee' });
  });

  it('un élément dont une pièce jointe est encore en route reste sur le serveur', async () => {
    const srv = serveur([{ ...base(1), chiffre: false, subject: 'Attente', body: '', pieces: [{ index: 0, nom: 'a', type: 'x', taille: 1, etat: 'attendue' }] }]);
    const bilan = await archiver({ racine, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: pontReel(), reseau: srv, telecharger: async () => new ArrayBuffer(1) });
    expect(bilan).toMatchObject({ archives: 0, enAttente: 1, lots: 0 });
    expect(srv.appels.filter((a) => a[0] === 'POST')).toEqual([]);
  });

  it('copie relue différente : aucun oubli demandé, et l’erreur le dit', async () => {
    const srv = serveur([{ ...base(1), chiffre: true, ...(await chiffreServeur({ subject: 's', body: 'b' })) }]);
    const pont = { ...pontReel(), ecrire: async (r, c, n, o) => ({ ...disque.ecrireVerifie(r, c, n, o), sha256: '00' }) };
    const bilan = await archiver({ racine, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont, reseau: srv });
    expect(bilan.archives).toBe(0);
    expect(bilan.erreur).toMatch(/Rien n’a été effacé/);
    expect(srv.appels.filter((a) => a[0] === 'POST')).toEqual([]);
  });

  it('un lot qui ne s’ouvre pas avec la clé privée de l’appareil n’autorise aucun oubli', async () => {
    const autre = await generateKeyPair();
    const srv = serveur([{ ...base(1), chiffre: true, ...(await chiffreServeur({ subject: 's', body: 'b' })) }]);
    const bilan = await archiver({ racine, email: EMAIL, publicKey: await exportPublicKey(autre), privateKey: paire.privateKey, pont: pontReel(), reseau: srv });
    expect(bilan.archives).toBe(0);
    expect(srv.appels.filter((a) => a[0] === 'POST')).toEqual([]);
  });

  it('refuse sans app de bureau ou sans clé privée', async () => {
    await expect(archiver({ racine, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: undefined })).rejects.toThrow(/application de bureau/);
    await expect(archiver({ racine, email: EMAIL, publicKey: publique, privateKey: null, pont: pontReel() })).rejects.toThrow(/Déverrouillez/);
  });

  it('un lot abîmé sur la clé est compté illisible, les autres restent lisibles', async () => {
    const srv = serveur([{ ...base(1), chiffre: true, ...(await chiffreServeur({ subject: 'bon', body: 'b' })) }]);
    await archiver({ racine, email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: pontReel(), reseau: srv });
    const dossier = path.join(racine, disque.DOSSIER, await dossierCompte(EMAIL));
    writeFileSync(path.join(dossier, nomLot(new Date('2030-01-01'))), '{"format":"crymios-archive/1","iv":"AA==","cle":"AA==","chiffre":"AA=="}');
    const lu = await lireArchive({ racine, email: EMAIL, privateKey: paire.privateKey, pont: pontReel() });
    expect(lu.messages.map((m) => m.subject)).toEqual(['bon']);
    expect(lu.illisibles).toBe(1);
    await expect(ouvrirLot(new TextEncoder().encode('{"format":"autre"}'), paire.privateKey)).rejects.toThrow(/inconnu/);
  });
});

describe('module disque de la clé', () => {
  it('refuse une racine sans marqueur, un nom de fichier hors règle, un compte hors règle', () => {
    const nue = mkdtempSync(path.join(tmpdir(), 'crymios-nue-'));
    try {
      expect(() => disque.ecrireVerifie(nue, 'a'.repeat(32), 'lot.crya', new Uint8Array([1]))).toThrow(/pas une clé/);
      expect(() => disque.ecrireVerifie(racine, 'a'.repeat(32), '../evasion', new Uint8Array([1]))).toThrow(/refusé/);
      expect(() => disque.ecrireVerifie(racine, '../x', 'lot.crya', new Uint8Array([1]))).toThrow(/Compte/);
    } finally { rmSync(nue, { recursive: true, force: true }); }
  });

  it('trouve les clés marquées parmi les dossiers désignés ; marquer deux fois garde le même identifiant', () => {
    const id = disque.marquer(racine).id;
    expect(disque.marquer(racine).id).toBe(id);
    const cles = disque.trouverCles({ designees: [racine], plateforme: 'linux', env: { USER: 'personne-inexistante' } });
    expect(cles).toEqual([expect.objectContaining({ racine: path.resolve(racine), id })]);
  });
});
