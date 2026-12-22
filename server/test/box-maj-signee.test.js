// Box maison : la mise à jour automatique, vérifiée par signature.
//
// Ce que ces tests protègent :
//   • une box qui installerait un code que la construction n'a pas signé (central compromis,
//     fichier modifié, fichier ajouté hors liste, chemin qui sort du dossier) ;
//   • un retour arrière vers une version plus ancienne, même authentique ;
//   • une box laissée hors service par une mise à jour qui ne démarre pas ;
//   • la liste signée par la construction qui divergerait de l'archive du central (toutes
//     les mises à jour seraient alors refusées, en silence).
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import {
  signerManifeste, verifierManifeste, cheminSur, texteSigne, lireTarGz, verifierContenu, empreinte, ENTETE,
} from '../box/maj-signee.js';
import { mettreAJour } from '../box/maj.js';
import { listeSignable, INCLUS } from '../src/services/contenu-box.js';
import { cheminsDuPaquet, versionDuPaquet } from '../src/services/paquet-box.js';
import { oublierSignaturesBox } from '../src/services/signature-box.js';

const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const paire = () => {
  const k = generateKeyPairSync('ed25519');
  return { prive: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), public: k.publicKey.export({ type: 'spki', format: 'pem' }) };
};
const cle = paire();
const autreCle = paire();

describe('le manifeste signé', () => {
  const base = { version: 'abc1234', serie: 1000, fichiers: [['server/box/b.js', 'b'.repeat(64)], ['server/box/a.js', 'a'.repeat(64)]] };

  it('se vérifie avec la bonne clé, et seulement avec elle', () => {
    const m = signerManifeste(base, cle.prive);
    expect(m.fichiers.map(([c]) => c)).toEqual(['server/box/a.js', 'server/box/b.js']); // trié à la signature
    expect(verifierManifeste(m, cle.public)).toEqual({ ok: true });
    expect(verifierManifeste(m, autreCle.public).ok).toBe(false);
  });

  it('refuse toute retouche : empreinte, fichier ajouté ou retiré, version, série', () => {
    const m = signerManifeste(base, cle.prive);
    const retouches = [
      { ...m, fichiers: [[m.fichiers[0][0], 'c'.repeat(64)], m.fichiers[1]] },
      { ...m, fichiers: [...m.fichiers, ['server/box/z.js', 'd'.repeat(64)]] },
      { ...m, fichiers: [m.fichiers[0]] },
      { ...m, version: 'abc1235' },
      { ...m, serie: 1001 },
      { ...m, signature: undefined },
    ];
    for (const r of retouches) expect(verifierManifeste(r, cle.public).ok).toBe(false);
  });

  it('a son propre en-tête : une signature d’installateur de bureau ne vaut rien ici', () => {
    expect(texteSigne(base).toString().startsWith(`${ENTETE}\n`)).toBe(true);
    // Même clé, autre message (celui de l'app de bureau) : la box le refuse.
    const bureau = sign(null, Buffer.from(`comet-mise-a-jour-v1\nabc1234\nlinux\n${'a'.repeat(86)}==`), cle.prive).toString('base64');
    const m = { format: 1, ...base, fichiers: [...base.fichiers].reverse(), signature: bureau };
    expect(verifierManifeste(m, cle.public).ok).toBe(false);
  });

  it('refuse les chemins qui sortiraient du dossier de la box, même signés', () => {
    for (const c of ['../etc/passwd', 'server/../../etc/x', '/etc/passwd', 'server\\box\\x.js', 'server//x.js', 'server/./x.js', 'autre/x.js', 'server/x\0.js']) {
      expect(cheminSur(c), c).toBe(false);
      expect(() => signerManifeste({ ...base, fichiers: [[c, 'a'.repeat(64)]] }, cle.prive), c).toThrow();
    }
    expect(cheminSur('server/box/index.js')).toBe(true);
    expect(cheminSur('desktop/cle-mises-a-jour.pem')).toBe(true);
  });

  it('refuse une liste avec doublon ou dans le désordre (un seul texte possible)', () => {
    const m = signerManifeste(base, cle.prive);
    expect(verifierManifeste({ ...m, fichiers: [...m.fichiers].reverse() }, cle.public).raison).toMatch(/triée|doublon/);
    expect(verifierManifeste({ ...m, fichiers: [m.fichiers[0], m.fichiers[0]] }, cle.public).raison).toMatch(/triée|doublon/);
  });
});

describe('la liste signée et l’archive du central', () => {
  it('nomment exactement les mêmes fichiers (sinon toute mise à jour serait refusée)', () => {
    const signee = listeSignable(RACINE).map(([c]) => c);
    expect(signee).toEqual([...signee].sort());
    expect(cheminsDuPaquet().filter((c) => c !== 'server/box/VERSION').sort()).toEqual(signee);
    expect(signee).toContain('desktop/cle-mises-a-jour.pem');
    expect(signee).toContain('server/box/maj.js');
    expect(signee.every(cheminSur)).toBe(true);
    expect(INCLUS.length).toBeGreaterThan(0);
  });

  it('lireTarGz relit l’archive du central et refuse une archive tronquée', async () => {
    const { paquetBox } = await import('../src/services/paquet-box.js');
    const { octets } = paquetBox();
    const entrees = lireTarGz(octets);
    expect(entrees.get('client/src/noise.js').equals(readFileSync(join(RACINE, 'client/src/noise.js')))).toBe(true);
    const brut = (await import('node:zlib')).gunzipSync(octets);
    expect(() => lireTarGz(gzipSync(brut.subarray(0, 512 + 100)))).toThrow();
  });
});

// ── De bout en bout : un vrai central (l'app), une fausse box sur disque ──────────
let serveur; let central; let jeton; let dossierSignatures; let version; let travail;

function signerVersion(v, { serie = 2_000_000_000, clePrivee = cle.prive, fichiers = listeSignable(RACINE) } = {}) {
  const m = signerManifeste({ version: v, serie, fichiers }, clePrivee);
  writeFileSync(join(dossierSignatures, `${v}.json`), JSON.stringify(m));
  oublierSignaturesBox();
  return m;
}

/** Une box « installée » : VERSION, un package-lock et des node_modules factices. */
function boxInstallee({ versionInstallee = 'ancienne', lock = readFileSync(join(RACINE, 'server/package-lock.json')) } = {}) {
  const code = join(travail, `opt-${Math.random().toString(36).slice(2)}`, 'comet-box');
  mkdirSync(join(code, 'server', 'box'), { recursive: true });
  mkdirSync(join(code, 'server', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(code, 'server', 'box', 'VERSION'), `${versionInstallee}\n`);
  writeFileSync(join(code, 'server', 'package-lock.json'), lock);
  writeFileSync(join(code, 'server', 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  const etatDir = join(dirname(code), 'etat');
  return { code, etatDir };
}

function passe(box, options = {}) {
  const appels = { npm: 0, redemarrages: 0, verifications: 0 };
  const r = mettreAJour({
    central, jeton, clePublique: cle.public, code: box.code, etatDir: box.etatDir, journal: () => {},
    installerDependances: () => { appels.npm++; },
    redemarrerEtVerifier: async () => { appels.verifications++; return options.demarre ?? true; },
    redemarrer: () => { appels.redemarrages++; },
    ...options,
  });
  return r.then((res) => ({ ...res, appels }));
}

const lireEtat = (box) => JSON.parse(readFileSync(join(box.etatDir, 'etat.json'), 'utf8'));

beforeAll(async () => {
  travail = mkdtempSync(join(tmpdir(), 'comet-box-maj-'));
  dossierSignatures = join(travail, 'signatures');
  mkdirSync(dossierSignatures);
  process.env.COMET_BOX_SIGNATURES = dossierSignatures;
  version = versionDuPaquet();
  serveur = createServer(app);
  await new Promise((r) => serveur.listen(0, '127.0.0.1', r));
  central = `http://127.0.0.1:${serveur.address().port}`;
  const lea = db.prepare("SELECT * FROM users WHERE email = 'lea@comet.mail'").get();
  jeton = (await request(app).post('/api/box').set('Authorization', `Bearer ${signToken(lea)}`).send({ currentPassword: 'comet1234' })).body.jeton;
  expect(jeton).toMatch(/^cbx_/);
});

afterAll(async () => {
  delete process.env.COMET_BOX_SIGNATURES;
  oublierSignaturesBox();
  await new Promise((r) => serveur.close(r));
  rmSync(travail, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(dossierSignatures, { recursive: true, force: true });
  mkdirSync(dossierSignatures);
  oublierSignaturesBox();
});

describe('GET /api/box/maj', () => {
  it('n’est ouvert qu’à une box appairée', async () => {
    expect((await request(app).get('/api/box/maj')).status).toBe(401);
    expect((await request(app).get('/api/box/maj').set('Authorization', 'Bearer cbx_faux')).status).toBe(401);
  });

  it('rend la version du central et sa signature quand la construction l’a déposée', async () => {
    let r = await request(app).get('/api/box/maj').set('Authorization', `Bearer ${jeton}`);
    expect(r.body).toEqual({ version, signature: null });
    // Déposée APRÈS une première demande, sans vider le cache : elle doit compter tout de suite
    // (l'essai dans WSL a montré qu'un « absente » retenu 5 min la masquait).
    const m = signerManifeste({ version, serie: 2_000_000_000, fichiers: listeSignable(RACINE) }, cle.prive);
    writeFileSync(join(dossierSignatures, `${version}.json`), JSON.stringify(m));
    r = await request(app).get('/api/box/maj').set('Authorization', `Bearer ${jeton}`);
    expect(r.body.signature).toEqual(m);
  });

  it('ne relaie pas un fichier d’une autre version déposé sous ce nom', async () => {
    const m = signerManifeste({ version: 'autre', serie: 5, fichiers: listeSignable(RACINE) }, cle.prive);
    writeFileSync(join(dossierSignatures, `${version}.json`), JSON.stringify(m));
    const r = await request(app).get('/api/box/maj').set('Authorization', `Bearer ${jeton}`);
    expect(r.body.signature).toBeNull();
  });
});

describe('la mise à jour sur la box', () => {
  it('n’installe rien tant que la version n’est pas signée', async () => {
    const box = boxInstallee();
    const r = await passe(box);
    expect(r.action).toBe('non-signee');
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
  });

  it('installe une version signée, garde les dépendances si le verrou npm n’a pas changé', async () => {
    signerVersion(version);
    const box = boxInstallee();
    const r = await passe(box);
    expect(r.action).toBe('installee');
    expect(r.appels).toMatchObject({ npm: 0, verifications: 1 });
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe(version);
    expect(readFileSync(join(box.code, 'server/box/maj-signee.js')).equals(readFileSync(join(RACINE, 'server/box/maj-signee.js')))).toBe(true);
    expect(existsSync(join(box.code, 'server/node_modules/dep/index.js'))).toBe(true);
    expect(existsSync(`${box.code}.ancien`) || existsSync(`${box.code}.nouveau`)).toBe(false);
    expect(lireEtat(box)).toMatchObject({ version, serie: 2_000_000_000 });
    // Une deuxième passe n'a plus rien à faire.
    expect((await passe(box)).action).toBe('a-jour');
  });

  it('refait npm ci quand le verrou npm a changé', async () => {
    signerVersion(version);
    const box = boxInstallee({ lock: Buffer.from('{"autre":true}\n') });
    const r = await passe(box);
    expect(r.action).toBe('installee');
    expect(r.appels.npm).toBe(1);
    expect(existsSync(join(box.code, 'server/node_modules/dep'))).toBe(false); // pas recopié
  });

  it('refuse une signature d’une autre clé, et ne retente plus cette version', async () => {
    signerVersion(version, { clePrivee: autreCle.prive });
    const box = boxInstallee();
    const r = await passe(box);
    expect(r.action).toBe('refus');
    expect(r.raison).toMatch(/signature invalide/);
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
    expect((await passe(box)).action).toBe('refusee-avant');
  });

  it('refuse un paquet dont un fichier diffère de la liste signée', async () => {
    const fichiers = listeSignable(RACINE).map(([c, sha]) => [c, c === 'server/box/index.js' ? 'f'.repeat(64) : sha]);
    signerVersion(version, { fichiers });
    const box = boxInstallee();
    const r = await passe(box);
    expect(r).toMatchObject({ action: 'refus' });
    expect(r.raison).toMatch(/fichier modifié dans le paquet : server\/box\/index\.js/);
    expect(existsSync(`${box.code}.nouveau`)).toBe(false);
  });

  it('refuse un retour arrière, même authentique', async () => {
    signerVersion(version, { serie: 100 });
    const box = boxInstallee();
    mkdirSync(box.etatDir, { recursive: true });
    writeFileSync(join(box.etatDir, 'etat.json'), JSON.stringify({ version: 'ancienne', serie: 100 }));
    const r = await passe(box);
    expect(r.action).toBe('refus');
    expect(r.raison).toMatch(/retour arrière/);
  });

  it('remet l’ancien code si la nouvelle version ne démarre pas', async () => {
    signerVersion(version);
    const box = boxInstallee();
    const r = await passe(box, { demarre: false });
    expect(r.action).toBe('retour');
    expect(r.appels.redemarrages).toBe(1);
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
    expect(existsSync(join(box.code, 'server/node_modules/dep/index.js'))).toBe(true);
    expect(readFileSync(join(`${box.code}.refusee`, 'server/box/VERSION'), 'utf8').trim()).toBe(version);
    expect(lireEtat(box).refusees).toContain(version);
    expect((await passe(box)).action).toBe('refusee-avant');
  });

  it('revient aussi à l’ancien code si le contrôle lui-même échoue', async () => {
    signerVersion(version);
    const box = boxInstallee();
    const r = await passe(box, { redemarrerEtVerifier: async () => { throw new Error('systemctl introuvable'); } });
    expect(r.action).toBe('retour');
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
  });

  it('--verifier dit qu’une mise à jour existe sans rien toucher', async () => {
    signerVersion(version);
    const box = boxInstallee();
    expect((await passe(box, { verifierSeulement: true })).action).toBe('disponible');
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
  });

  it('après une installation à la main, retient la série si les fichiers en place sont ceux signés', async () => {
    const m = signerVersion(version, { serie: 1234 });
    const box = boxInstallee({ versionInstallee: version });
    // Un fichier différent sur le disque : pas de référence.
    expect((await passe(box)).action).toBe('a-jour');
    expect(existsSync(join(box.etatDir, 'etat.json'))).toBe(false);
    for (const [chemin] of m.fichiers) {
      mkdirSync(dirname(join(box.code, chemin)), { recursive: true });
      cpSync(join(RACINE, chemin), join(box.code, chemin));
    }
    expect((await passe(box)).action).toBe('reference');
    expect(lireEtat(box)).toMatchObject({ version, serie: 1234 });
  });

  it('un central injoignable ou un jeton refusé ne casse rien', async () => {
    const box = boxInstallee();
    expect((await passe(box, { jeton: 'cbx_faux' })).action).toBe('erreur');
    expect((await passe(box, { central: 'http://127.0.0.1:9' })).action).toBe('erreur');
    expect(readFileSync(join(box.code, 'server/box/VERSION'), 'utf8').trim()).toBe('ancienne');
  });
});

describe('les fichiers vérifiés', () => {
  it('verifierContenu exige chaque fichier, à l’octet', () => {
    const a = Buffer.from('a'); const m = { fichiers: [['server/a.js', empreinte(a)]] };
    expect(verifierContenu(new Map([['server/a.js', a]]), m).ok).toBe(true);
    expect(verifierContenu(new Map(), m).raison).toMatch(/manquant/);
    expect(verifierContenu(new Map([['server/a.js', Buffer.from('b')]]), m).raison).toMatch(/modifié/);
  });
});
