// F-A1B345 : l'autorisation doit suivre le fichier installé, pas un verdict
// asynchrone antérieur. Fichiers et clés Ed25519 entièrement fictifs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { creerGardeInstallation } = require('../../desktop/maj-installation.cjs');
const { signer, verifierMiseAJour, empreinteFichier } = require('../../desktop/maj-signee.cjs');

let dossier;
let a;
let b;
let pub;
let priv;
let updater;
let garde;

beforeEach(() => {
  dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'comet-update-race-'));
  a = path.join(dossier, 'authentique.exe');
  b = path.join(dossier, 'non-signe.exe');
  fs.writeFileSync(a, 'installateur A authentique (fictif)');
  fs.writeFileSync(b, 'installateur B non signe (fictif)');
  const paire = crypto.generateKeyPairSync('ed25519');
  pub = paire.publicKey.export({ format: 'pem', type: 'spki' });
  priv = paire.privateKey.export({ format: 'pem', type: 'pkcs8' });
  updater = { installerPath: a, downloadedUpdateHelper: { file: a } };
  garde = creerGardeInstallation(updater);
});

afterEach(() => fs.rmSync(dossier, { recursive: true, force: true }));

async function infoSigne(fichier) {
  const sha512 = await empreinteFichier(fichier);
  return {
    version: '1.0.3', downloadedFile: fichier,
    cometSignature: signer({ clePriveePem: priv, version: '1.0.3', plateforme: process.platform, sha512 }),
  };
}

async function controler(info) {
  const sha512 = await empreinteFichier(info.downloadedFile);
  const verdict = verifierMiseAJour({
    clePubliquePem: pub, signature: info.cometSignature, version: info.version,
    versionActuelle: '1.0.2', plateforme: process.platform, sha512,
  });
  return verdict.ok ? { ...verdict, sha512 } : verdict;
}

describe('F-A1B345 : installation d’un artefact réellement vérifié', () => {
  it('accepte le cas nominal signé, sélectionné et inchangé', async () => {
    const info = await infoSigne(a);
    expect(await garde.recevoir(info, controler)).toEqual({ ok: true });
    expect(garde.peutInstaller()).toBe(true);
  });

  it('refuse le fichier B même si le verdict Ed25519 de A était valide', async () => {
    const info = await infoSigne(a);
    expect((await garde.recevoir(info, controler)).ok).toBe(true);
    updater.installerPath = b;
    updater.downloadedUpdateHelper.file = b;
    expect(garde.peutInstaller()).toBe(false);
    // Un échec doit aussi révoquer l'ancienne autorisation.
    updater.installerPath = a;
    updater.downloadedUpdateHelper.file = a;
    expect(garde.peutInstaller()).toBe(false);
  });

  it('refuse un remplacement du contenu au même chemin après vérification', async () => {
    expect((await garde.recevoir(await infoSigne(a), controler)).ok).toBe(true);
    fs.writeFileSync(a, 'modification du fichier apres signature');
    expect(garde.peutInstaller()).toBe(false);
  });

  it('refuse un updater sans chemin sélectionné ou dont les deux chemins divergent', async () => {
    expect((await garde.recevoir(await infoSigne(a), controler)).ok).toBe(true);
    updater.downloadedUpdateHelper.file = b;
    expect(garde.peutInstaller()).toBe(false);
    expect((await garde.recevoir(await infoSigne(a), controler)).ok).toBe(true);
    updater.installerPath = null;
    updater.downloadedUpdateHelper.file = null;
    expect(garde.peutInstaller()).toBe(false);
  });

  it('invalide une vérification A tardive lorsque B est téléchargé', async () => {
    const ia = await infoSigne(a);
    const ib = { version: '1.0.4', downloadedFile: b, cometSignature: '' };
    let finirA;
    let finirB;
    const attenteA = garde.recevoir(ia, () => new Promise((resolve) => { finirA = resolve; }));
    const attenteB = garde.recevoir(ib, () => new Promise((resolve) => { finirB = resolve; }));
    updater.installerPath = b;
    updater.downloadedUpdateHelper.file = b;
    finirA({ ok: true, sha512: await empreinteFichier(a) });
    expect((await attenteA).raison).toBe('vérification obsolète');
    expect(garde.peutInstaller()).toBe(false);
    finirB({ ok: false, raison: 'mise à jour non signée' });
    expect((await attenteB).ok).toBe(false);
    expect(garde.peutInstaller()).toBe(false);
  });

  it('révoque une autorisation signée dès qu’un nouveau check commence', async () => {
    expect((await garde.recevoir(await infoSigne(a), controler)).ok).toBe(true);
    garde.invalider();
    expect(garde.peutInstaller()).toBe(false);
  });

  it('autorise B seulement après sa propre vérification Ed25519', async () => {
    expect((await garde.recevoir(await infoSigne(a), controler)).ok).toBe(true);
    const ib = await infoSigne(b);
    updater.installerPath = b;
    updater.downloadedUpdateHelper.file = b;
    expect((await garde.recevoir(ib, controler)).ok).toBe(true);
    expect(garde.peutInstaller()).toBe(true);
  });
});
