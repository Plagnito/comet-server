// Le code de signature du CLIENT web (client/src/crypto.js), exécuté ici en Node (WebCrypto),
// contre le vecteur commun et contre l'implémentation de référence du serveur : deux
// implémentations indépendantes qui doivent tomber sur les mêmes octets.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { webcrypto, randomBytes } from 'node:crypto';
import * as cc from '../../client/src/crypto.js';
import * as S from '../src/services/signature-auteur.js';

const V = JSON.parse(readFileSync(new URL('../../docs/vecteur-signature-v1.json', import.meta.url), 'utf8'));
const rsaVecteur = () => webcrypto.subtle.importKey('pkcs8', Buffer.from(V.rsaPkcs8, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);

async function identiteVecteur() {
  return cc.ouvrirIdentiteSignature(V.enveloppe, await rsaVecteur(), V.clePublique);
}

describe('client web — vecteur commun', () => {
  it('scelle la graine exactement comme la référence', async () => {
    expect(await cc.scellerGraineSignature(Buffer.from(V.graine, 'base64'), await rsaVecteur(), Buffer.from(V.ivEnveloppe, 'base64'))).toBe(V.enveloppe);
  });

  it('ouvre l’enveloppe et retrouve la clé publique', async () => {
    expect((await identiteVecteur()).publicKey).toBe(V.clePublique);
  });

  it('signe exactement comme la référence (Ed25519 est déterministe)', async () => {
    const signe = await cc.signerContenu(V.objet, { lecteurs: V.lecteurs, date: V.date, identite: await identiteVecteur() });
    expect(JSON.stringify(signe)).toBe(V.clairSigne);
  });

  it('refuse une enveloppe dont la clé ne correspond pas à la clé publiée', async () => {
    await expect(cc.ouvrirIdentiteSignature(V.enveloppe, await rsaVecteur(), S.paireDepuisGraine(randomBytes(32)).publique)).rejects.toThrow();
  });

  it('refuse une enveloppe scellée pour une autre clé RSA', async () => {
    const autre = await webcrypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
    await expect(cc.ouvrirIdentiteSignature(V.enveloppe, autre.privateKey, V.clePublique)).rejects.toThrow();
  });
});

describe('client web — vérification et confiance', () => {
  it('message signé : valide, affiché depuis le texte signé', async () => {
    const v = await cc.verifierContenu(JSON.parse(V.clairSigne));
    expect(v).toMatchObject({ statut: 'valide', cle: V.clePublique, objet: V.objet });
  });

  it('les copies du premier niveau ne sont jamais crues', async () => {
    const d = JSON.parse(V.clairSigne);
    d.body = 'Texte remplacé par un intermédiaire';
    const v = await cc.verifierContenu(d);
    expect(v.statut).toBe('valide');
    expect(v.objet.body).toBe(V.objet.body);
  });

  it('une retouche du texte signé rend le message invalide', async () => {
    const d = JSON.parse(V.clairSigne);
    d.signe.contenu = d.signe.contenu.replace('Ligne 1', 'Ligne 9');
    expect((await cc.verifierContenu(d)).statut).toBe('invalide');
    const e = JSON.parse(V.clairSigne);
    e.signe.lecteurs = [...e.signe.lecteurs, 'intrus@comet.mail'];
    expect((await cc.verifierContenu(e)).statut).toBe('invalide');
  });

  it('un message forgé par le serveur (signé d’une autre clé) n’est pas « signé »', async () => {
    const pirate = S.paireDepuisGraine(randomBytes(32));
    const forge = JSON.parse(S.signerContenu({ subject: 'Urgent', body: 'Nouveau RIB' }, { lecteurs: ['lea@comet.mail'], date: V.date, graine: randomBytes(32) }));
    const v = await cc.verifierContenu(forge);
    expect(v.statut).toBe('valide'); // la signature tient… mais pas avec la clé de l'expéditeur
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, mesAdresses: ['lea@comet.mail'] }).niveau).toBe('invalide');
    expect(cc.etatSignature(v, { cleAnnuaire: pirate.publique, cleRetenue: V.clePublique, mesAdresses: ['lea@comet.mail'] }).niveau).toBe('invalide');
  });

  it('états de confiance', async () => {
    const v = await cc.verifierContenu(JSON.parse(V.clairSigne));
    const moi = ['lea@comet.mail'];
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, mesAdresses: moi })).toEqual({ niveau: 'signe', retenir: V.clePublique });
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, cleRetenue: V.clePublique, mesAdresses: moi })).toEqual({ niveau: 'signe' });
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, cleRetenue: V.clePublique, mesAdresses: ['carole@comet.mail'] }).niveau).toBe('transfere');
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, cleRetenue: V.clePublique, estExpediteur: true }).niveau).toBe('signe');
    expect(cc.etatSignature(v, { cleAnnuaire: V.clePublique, cleRetenue: S.paireDepuisGraine(randomBytes(32)).publique, mesAdresses: moi }).niveau).toBe('cle-changee');
    expect(cc.etatSignature(v, { mesAdresses: moi }).niveau).toBe('non-confirme');
    const sans = await cc.verifierContenu({ subject: 's', body: 'b' });
    expect(cc.etatSignature(sans, {}).niveau).toBe('non-signe');
    expect(cc.etatSignature(sans, { cleRetenue: V.clePublique }).niveau).toBe('non-signe-attendu');
    expect(cc.etatSignature(await cc.verifierContenu({ subject: 's', signe: { v: 1 } }), {}).niveau).toBe('invalide');
  });

  it('une ancienne application lit toujours sujet et corps au premier niveau', () => {
    const d = JSON.parse(V.clairSigne);
    expect(d.subject).toBe(V.objet.subject);
    expect(d.body).toBe(V.objet.body);
  });

  it('numéro de sécurité : v2 seulement avec les deux clés de signature, identique des deux côtés', async () => {
    const a = (await webcrypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']));
    const pa = await cc.exportPublicKey(a);
    const pb = await cc.exportPublicKey(await webcrypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']));
    const sa = S.paireDepuisGraine(randomBytes(32)).publique, sb = S.paireDepuisGraine(randomBytes(32)).publique;
    const v1 = await cc.numeroDeSecurite('a@x', pa, 'b@y', pb);
    const v2ab = await cc.numeroDeSecurite('a@x', pa, 'b@y', pb, sa, sb);
    const v2ba = await cc.numeroDeSecurite('b@y', pb, 'a@x', pa, sb, sa);
    expect(v2ab).toBe(v2ba);
    expect(v2ab).not.toBe(v1);
    expect(await cc.numeroDeSecurite('a@x', pa, 'b@y', pb, sa, null)).toBe(v1);
    const autre = S.paireDepuisGraine(randomBytes(32)).publique;
    expect(await cc.numeroDeSecurite('a@x', pa, 'b@y', pb, sa, autre)).not.toBe(v2ab);
  });
});
