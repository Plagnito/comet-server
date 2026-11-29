// Remise directe, côté page (client/src/courrier-local.js), avec le VRAI module disque
// (desktop/courrier-local.cjs) sur un dossier temporaire et un serveur simulé.
//
// Ce que ces tests protègent — chacun est une façon de PERDRE du courrier :
//   • un accusé de réception envoyé AVANT que la copie soit relue et rouverte sur le PC ;
//   • un fichier sur le disque qui contiendrait quoi que ce soit de lisible ;
//   • un message éphémère gardé pour toujours, ou un courrier gardé sans sa pièce jointe
//     alors qu'elle était encore en route ;
//   • un échec d'accusé qui ferait croire à une perte, ou dupliquerait la copie ;
//   • une copie qu'on ne saurait plus relire, modifier ou supprimer dans l'app ;
//   • un identifiant d'appareil qui changerait d'un lancement à l'autre.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPair, encryptMessage, exportPublicKey, decryptMessage } from '../src/crypto.js';
import {
  relever, lireCourrierLocal, modifierLocal, supprimerLocal, dossierCompte, ouvrir, nomFichier, viderCache,
} from '../src/courrier-local.js';

const require = createRequire(import.meta.url);
const disque = require('../../desktop/courrier-local.cjs');

const EMAIL = 'lea@crymios.mail';
const CLE_APPAREIL = 'a'.repeat(32);
let racine; let paire; let publique;

// Le pont de bureau, branché sur le vrai module disque (sans Electron).
const pontReel = () => ({
  identite: async () => ({ cle: CLE_APPAREIL, nom: 'App de bureau (Windows)' }),
  ecrire: async (c, n, o) => disque.ecrire(racine, c, n, o),
  lister: async (c) => disque.lister(racine, c),
  lire: async (c, n) => disque.lire(racine, c, n),
  supprimer: async (c, n) => disque.supprimer(racine, c, n),
});

beforeEach(async () => {
  racine = mkdtempSync(path.join(tmpdir(), 'crymios-local-'));
  paire = await generateKeyPair();
  publique = await exportPublicKey(paire);
  viderCache();
});
afterEach(() => rmSync(racine, { recursive: true, force: true }));

async function chiffreServeur(objet) {
  const enc = await encryptMessage(objet, { [EMAIL]: publique });
  return { isEncrypted: true, ciphertext: enc.ciphertext, iv: enc.iv, encKey: enc.keys[EMAIL] };
}
const base = (itemId, extra = {}) => ({
  itemId, messageId: 100 + itemId, folder: 'inbox', isRead: false, isStarred: false, isEphemeral: false,
  sentAt: `2026-11-${String(10 + itemId).padStart(2, '0')} 10:00:00`, recuLe: '2026-11-26 10:00:00',
  from: { id: 7, email: 'bob@crymios.mail', displayName: 'Bob' }, to: [{ email: EMAIL }], cc: [], ...extra,
});
const externe = (itemId, extra = {}) => base(itemId, {
  isEncrypted: false, subject: 'Facture du dehors', body: 'Montant : 42 euros', bodyHtml: null, attachments: [], ...extra,
});
const MAINTENANT = Date.parse('2026-11-26T12:00:00Z');

/** Le serveur simulé : ce qui attend l'appareil, et un journal des appels. */
function serveur(items, { accuseEchoue = false } = {}) {
  const appels = [];
  const enAttente = new Map(items.map((i) => [i.itemId, i]));
  return {
    appels, enAttente,
    get: async (p) => {
      appels.push(['GET', p]);
      const q = new URL(`http://x/api${p}`).searchParams;
      expect(q.get('cle')).toBe(CLE_APPAREIL);
      const apres = Number(q.get('apres')); const limite = Number(q.get('limite'));
      const ids = [...enAttente.keys()].filter((id) => id > apres).sort((a, b) => a - b);
      return { items: ids.slice(0, limite).map((id) => enAttente.get(id)), disparus: [], reste: Math.max(ids.length - limite, 0) };
    },
    post: async (p, corps) => {
      appels.push(['POST', p, corps]);
      if (p === '/appareils') return { appareil: { id: 1, cle: corps.cle } };
      if (accuseEchoue) throw new Error('réseau coupé');
      for (const id of corps.items) enAttente.delete(id);
      return { ok: true, accuses: corps.items.length, purges: corps.items.length };
    },
  };
}
const options = (srv, extra = {}) => ({
  email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: pontReel(), reseau: srv,
  telecharger: async () => new Uint8Array([1, 2, 3]).buffer, maintenant: MAINTENANT, ...extra,
});

describe('remise directe : garder sur le PC, puis accuser', () => {
  it('écrit, relit, rouvre, PUIS accuse ; le disque ne contient rien de lisible', async () => {
    const srv = serveur([
      base(1, await chiffreServeur({ subject: 'Secret chiffré', body: 'corps chiffré' })),
      externe(2, { attachments: [{ index: 0, filename: 'f.pdf', mimeType: 'application/pdf', size: 3, etat: 'presente', disponible: true }] }),
    ]);
    const ordre = [];
    const pont = pontReel();
    const pontTrace = { ...pont, ecrire: async (...a) => { ordre.push('ecrire'); return pont.ecrire(...a); }, lire: async (...a) => { ordre.push('lire'); return pont.lire(...a); } };
    const reseau = { get: srv.get, post: async (p, c) => { if (p === '/appareils/recu') ordre.push('accuser'); return srv.post(p, c); } };

    const bilan = await relever(options(srv, { pont: pontTrace, reseau }));
    expect(bilan).toMatchObject({ gardes: 2, enAttente: 0, ephemeres: 0, erreur: null });
    expect(ordre).toEqual(['ecrire', 'lire', 'ecrire', 'lire', 'accuser']);
    expect(srv.enAttente.size).toBe(0);
    // L'appareil s'est présenté AVANT de demander quoi que ce soit.
    expect(srv.appels[0]).toEqual(['POST', '/appareils', { cle: CLE_APPAREIL, nom: 'App de bureau (Windows)', plateforme: 'bureau' }]);

    const dossier = path.join(racine, disque.DOSSIER, await dossierCompte(EMAIL));
    expect(readdirSync(dossier).sort()).toEqual([nomFichier(1), nomFichier(2)]);
    const brut = readdirSync(dossier).map((n) => readFileSync(path.join(dossier, n), 'utf8')).join('');
    for (const lisible of ['Facture', '42 euros', 'Secret', 'bob@', 'lea@', 'f.pdf', 'inbox']) expect(brut).not.toContain(lisible);
    expect(readdirSync(path.join(racine, disque.DOSSIER)).join()).not.toContain('lea');

    // L'app relit tout ; le chiffré d'origine reste ouvrable par la clé du compte.
    const local = await lireCourrierLocal({ email: EMAIL, privateKey: paire.privateKey, pont: pontReel() });
    expect(local.map((e) => e.itemId)).toEqual([2, 1]);         // du plus récent au plus ancien
    const secret = local.find((e) => e.itemId === 1);
    expect(await decryptMessage(secret.ciphertext, secret.iv, secret.encKey, paire.privateKey)).toEqual({ subject: 'Secret chiffré', body: 'corps chiffré' });
    expect(local.find((e) => e.itemId === 2).attachments[0]).toMatchObject({ filename: 'f.pdf', disponible: true, donnees: 'AQID' });
  });

  it('un message éphémère n’est ni gardé ni accusé', async () => {
    const srv = serveur([base(1, { ...(await chiffreServeur({ subject: 's', body: 'b' })), isEphemeral: true, burnAfterRead: true })]);
    const bilan = await relever(options(srv));
    expect(bilan).toMatchObject({ gardes: 0, ephemeres: 1 });
    expect(srv.appels.filter((a) => a[1] === '/appareils/recu')).toEqual([]);
    expect(await pontReel().lister(await dossierCompte(EMAIL))).toEqual([]);
  });

  it('une pièce encore en route fait attendre le message, au plus un jour', async () => {
    const piece = { index: 0, filename: 'a.pdf', mimeType: 'x', size: 1, etat: 'attendue', disponible: false };
    const srv = serveur([externe(1, { attachments: [piece], recuLe: '2026-11-26 09:00:00' })]);
    const tot = await relever(options(srv));
    expect(tot).toMatchObject({ gardes: 0, enAttente: 1 });
    expect(srv.appels.filter((a) => a[1] === '/appareils/recu')).toEqual([]);

    // Le lendemain, la pièce n'est toujours pas là : le message est gardé sans elle, et
    // l'absence reste visible plutôt que de bloquer l'effacement pour toujours.
    const tard = await relever(options(srv, { maintenant: MAINTENANT + 25 * 3600_000 }));
    expect(tard).toMatchObject({ gardes: 1, enAttente: 0 });
    const [e] = await lireCourrierLocal({ email: EMAIL, privateKey: paire.privateKey, pont: pontReel() });
    expect(e.attachments[0]).toMatchObject({ filename: 'a.pdf', disponible: false, etat: 'absente' });
  });

  it('copie relue différente : aucun accusé, et l’erreur le dit', async () => {
    const srv = serveur([base(1, await chiffreServeur({ subject: 's', body: 'b' }))]);
    const pont = { ...pontReel(), ecrire: async (c, n, o) => ({ ...disque.ecrire(racine, c, n, o), sha256: '00' }) };
    const bilan = await relever(options(srv, { pont }));
    expect(bilan.gardes).toBe(0);
    expect(bilan.erreur).toMatch(/Le serveur garde ce message/);
    expect(srv.appels.filter((a) => a[1] === '/appareils/recu')).toEqual([]);
  });

  it('une copie qui ne s’ouvre pas avec la clé privée n’autorise aucun accusé', async () => {
    const autre = await generateKeyPair();
    const srv = serveur([base(1, await chiffreServeur({ subject: 's', body: 'b' }))]);
    const bilan = await relever(options(srv, { publicKey: await exportPublicKey(autre) }));
    expect(bilan.gardes).toBe(0);
    expect(srv.appels.filter((a) => a[1] === '/appareils/recu')).toEqual([]);
  });

  it('accusé perdu en route : la copie est là, le passage suivant accuse sans la dupliquer', async () => {
    const items = [base(1, await chiffreServeur({ subject: 's', body: 'b' }))];
    const coupe = serveur(items, { accuseEchoue: true });
    const b1 = await relever(options(coupe));
    expect(b1.gardes).toBe(0);
    expect(b1.erreur).toMatch(/Accusé de réception non envoyé/);
    expect(await pontReel().lister(await dossierCompte(EMAIL))).toEqual([nomFichier(1)]);

    const srv = serveur(items);
    const b2 = await relever(options(srv));
    expect(b2).toMatchObject({ gardes: 1, erreur: null });
    expect(srv.enAttente.size).toBe(0);
    expect(await pontReel().lister(await dossierCompte(EMAIL))).toEqual([nomFichier(1)]);
  });

  it('pagine : un élément laissé en attente n’empêche pas de garder les suivants', async () => {
    const srv = serveur([
      base(1, { ...(await chiffreServeur({ subject: 'e', body: 'b' })), isEphemeral: true }),
      base(2, await chiffreServeur({ subject: 'deux', body: 'b' })),
      base(3, await chiffreServeur({ subject: 'trois', body: 'b' })),
    ]);
    const bilan = await relever(options(srv, { limite: 1 }));
    expect(bilan).toMatchObject({ gardes: 2, ephemeres: 1 });
    expect([...srv.enAttente.keys()]).toEqual([1]);
  });

  it('refuse sans app de bureau ou sans clé privée', async () => {
    await expect(relever(options(serveur([]), { pont: undefined }))).rejects.toThrow(/application de bureau/);
    await expect(relever(options(serveur([]), { privateKey: null }))).rejects.toThrow(/Déverrouillez/);
  });
});

describe('la copie locale dans l’app', () => {
  async function garderUn() {
    const srv = serveur([base(1, await chiffreServeur({ subject: 's', body: 'b' }))]);
    await relever(options(srv));
  }
  const opts = () => ({ email: EMAIL, publicKey: publique, privateKey: paire.privateKey, pont: pontReel() });

  it('se lit, se classe, se marque — et la modification est sur le disque, pas seulement en mémoire', async () => {
    await garderUn();
    await modifierLocal({ ...opts(), itemId: 1, changements: { folder: 'archive', isRead: true, ciphertext: 'trafique' } });
    viderCache();
    const [e] = await lireCourrierLocal(opts());
    expect(e).toMatchObject({ itemId: 1, folder: 'archive', isRead: true });
    expect(e.ciphertext).not.toBe('trafique');                  // seuls dossier, lu et épingle changent
  });

  it('supprimer : d’abord la corbeille, puis pour de bon', async () => {
    await garderUn();
    expect(await supprimerLocal({ ...opts(), itemId: 1 })).toBe('corbeille');
    expect((await lireCourrierLocal(opts()))[0].folder).toBe('trash');
    expect(await supprimerLocal({ ...opts(), itemId: 1 })).toBe('efface');
    expect(await lireCourrierLocal(opts())).toEqual([]);
    expect(await pontReel().lister(await dossierCompte(EMAIL))).toEqual([]);
  });

  it('un fichier abîmé est ignoré à la lecture, jamais effacé', async () => {
    await garderUn();
    const dossier = path.join(racine, disque.DOSSIER, await dossierCompte(EMAIL));
    writeFileSync(path.join(dossier, nomFichier(9)), '{"format":"crymios-local/1","iv":"AA==","cle":"AA==","chiffre":"AA=="}');
    viderCache();
    expect((await lireCourrierLocal(opts())).map((e) => e.itemId)).toEqual([1]);
    expect(readdirSync(dossier)).toContain(nomFichier(9));
    await expect(ouvrir(new TextEncoder().encode('{"format":"autre"}'), paire.privateKey)).rejects.toThrow(/inconnu/);
  });
});

describe('module disque de la copie locale', () => {
  it('garde le même identifiant d’un lancement à l’autre, et refuse s’il ne survit pas', () => {
    let prefs = { autre: 1 };
    const lirePrefs = () => ({ ...prefs });
    const ecrirePrefs = (p) => { prefs = p; };
    const id = disque.identite(lirePrefs, ecrirePrefs);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(disque.identite(lirePrefs, ecrirePrefs)).toBe(id);
    expect(prefs.autre).toBe(1);                                // les autres préférences restent
    // Des préférences qui ne s'écrivent pas : chaque lancement créerait un appareil fantôme.
    expect(() => disque.identite(() => ({}), () => {})).toThrow(/identifiant/);
  });

  it('refuse un nom de fichier ou un compte hors règle', () => {
    expect(() => disque.ecrire(racine, 'a'.repeat(32), '../evasion', new Uint8Array([1]))).toThrow(/refusé/);
    expect(() => disque.ecrire(racine, 'a'.repeat(32), 'x.part', new Uint8Array([1]))).toThrow(/refusé/);
    expect(() => disque.ecrire(racine, '../x', 'm-1.cryl', new Uint8Array([1]))).toThrow(/Compte/);
    expect(disque.supprimer(racine, 'a'.repeat(32), 'm-1.cryl')).toBe(false);
  });
});
