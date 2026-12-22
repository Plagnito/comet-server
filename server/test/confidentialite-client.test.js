// Phase 2, code du CLIENT web exécuté en Node : certificat de la clé de chiffrement
// (contre le vecteur commun et la référence du serveur), contrôle des destinataires
// avant chiffrement, et export .mbox.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { webcrypto, randomBytes, generateKeyPairSync } from 'node:crypto';
import * as cc from '../../client/src/crypto.js';
import { entreeMbox, mbox, dateDe } from '../../client/src/export-mbox.js';
import * as S from '../src/services/signature-auteur.js';

const V = JSON.parse(readFileSync(new URL('../../docs/vecteur-signature-v1.json', import.meta.url), 'utf8'));
const rsaVecteur = () => webcrypto.subtle.importKey('pkcs8', Buffer.from(V.rsaPkcs8, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, true, ['decrypt']);
const identiteVecteur = async () => cc.ouvrirIdentiteSignature(V.enveloppe, await rsaVecteur(), V.clePublique);

function autreCompte() {
  const graine = randomBytes(32);
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { graine, signPublicKey: S.paireDepuisGraine(graine).publique, rsa: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
}

describe('certificat de clé — client web', () => {
  it('produit exactement le certificat du vecteur (Ed25519 est déterministe)', async () => {
    expect(await cc.certifierCle(await identiteVecteur(), V.cleRsaPublique)).toBe(V.certificatCle);
  });

  it('vérifie le vrai, refuse une autre clé, une autre identité, un certificat abîmé', async () => {
    expect(await cc.verifierCertificat(V.clePublique, V.cleRsaPublique, V.certificatCle)).toBe(true);
    expect(await cc.verifierCertificat(V.clePublique, `${V.cleRsaPublique}A`, V.certificatCle)).toBe(false);
    expect(await cc.verifierCertificat(autreCompte().signPublicKey, V.cleRsaPublique, V.certificatCle)).toBe(false);
    expect(await cc.verifierCertificat(V.clePublique, V.cleRsaPublique, 'AAAA')).toBe(false);
    expect(await cc.verifierCertificat(V.clePublique, V.cleRsaPublique, null)).toBe(false);
  });
});

describe('contrôle des destinataires avant chiffrement', () => {
  const lea = { email: 'lea@comet.mail', publicKey: V.cleRsaPublique, signPublicKey: V.clePublique, certificat: V.certificatCle };
  const sans = { retenue: () => null, certifie: () => false };

  it('première rencontre certifiée : rien à demander, identité à retenir', async () => {
    const r = await cc.verifierClesDestinataires([lea], sans);
    expect(r).toEqual({ erreurs: [], confirmations: [], aRetenir: [{ adresse: lea.email, cle: V.clePublique, remplacer: false }], certifiees: [lea.email], pqCertifiees: [] });
  });

  it('identité connue et certificat juste : rien du tout', async () => {
    const r = await cc.verifierClesDestinataires([lea], { retenue: () => V.clePublique, certifie: () => true });
    expect(r.erreurs.length + r.confirmations.length + r.aRetenir.length).toBe(0);
  });

  it('le serveur substitue SA clé de chiffrement : envoi bloqué', async () => {
    const pirate = { ...lea, publicKey: autreCompte().rsa };
    const r = await cc.verifierClesDestinataires([pirate], { retenue: () => V.clePublique, certifie: () => true });
    expect(r.erreurs).toHaveLength(1);
  });

  it('le serveur substitue clé ET identité, avec un certificat cohérent : confirmation exigée', async () => {
    const a = autreCompte();
    const faux = { email: lea.email, publicKey: a.rsa, signPublicKey: a.signPublicKey, certificat: S.certifierCle(a.rsa, a.graine) };
    const r = await cc.verifierClesDestinataires([faux], { retenue: () => V.clePublique, certifie: () => true });
    expect(r.erreurs).toHaveLength(0);
    expect(r.confirmations).toHaveLength(1);
    expect(r.aRetenir).toEqual([{ adresse: lea.email, cle: a.signPublicKey, remplacer: true }]);
  });

  it('le certificat disparaît pour une adresse qui en avait un : confirmation exigée', async () => {
    const r = await cc.verifierClesDestinataires([{ email: lea.email, publicKey: V.cleRsaPublique }], { retenue: () => V.clePublique, certifie: () => true });
    expect(r.confirmations).toHaveLength(1);
  });

  it('ancienne application (jamais de certificat) ou correspondant fédéré : rien ne change', async () => {
    const r = await cc.verifierClesDestinataires([
      { email: 'vieux@comet.mail', publicKey: V.cleRsaPublique },
      { email: 'x@ailleurs.fr', publicKey: V.cleRsaPublique, federe: { domaine: 'ailleurs.fr' } },
    ], { retenue: () => V.clePublique, certifie: () => false });
    expect(r).toEqual({ erreurs: [], confirmations: [], aRetenir: [], certifiees: [], pqCertifiees: [] });
  });
});

describe('export .mbox', () => {
  const m = {
    from: { email: 'lea@comet.mail', displayName: 'Léa Martin' },
    to: [{ email: 'marc@comet.mail', displayName: 'Marc' }], cc: [],
    sentAt: '2025-01-02 15:04:05', subject: 'Réunion de l’équipe — très longue description pour couper l’en-tête',
    body: 'Bonjour\nFrom here on, tout change.\n>From déjà cité', attachments: [{ filename: 'plan.pdf' }],
  };

  it('lit les dates SQLite comme de l’UTC', () => {
    expect(dateDe('2025-01-02 15:04:05').toISOString()).toBe('2025-01-02T15:04:05.000Z');
  });

  it('écrit une entrée lisible par un client mail', () => {
    const e = entreeMbox(m);
    const lignes = e.split('\n');
    expect(lignes[0]).toBe('From lea@comet.mail Thu Jan  2 15:04:05 2025');
    expect(e).toContain('Date: Thu, 2 Jan 2025 15:04:05 +0000');
    expect(e).toContain('To: "Marc" <marc@comet.mail>');
    expect(e).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    // Le sujet découpé se recompose à l'identique.
    const sujet = e.match(/^Subject: ([\s\S]*?)\nDate:/m)[1].split('\n ').map((x) => Buffer.from(x.slice(10, -2), 'base64')).reduce((a, b) => Buffer.concat([a, b]));
    expect(sujet.toString('utf8')).toBe(m.subject);
    // Aucune ligne de corps ne peut passer pour un début de message.
    expect(lignes.filter((l) => l.startsWith('From ')).length).toBe(1);
    expect(e).toContain('\n>From here on');
    expect(e).toContain('\n>>From déjà cité');
    expect(e).toContain('plan.pdf');
  });

  it('enchaîne plusieurs messages', () => {
    expect(mbox([m, m]).split('\n').filter((l) => l.startsWith('From ')).length).toBe(2);
  });
});
