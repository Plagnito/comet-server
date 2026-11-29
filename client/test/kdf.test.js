// Connexion protégée (KDF v2) : ce que le client calcule à partir du mot de passe.
//
// La propriété qui compte ne se voit pas à l'écran : le serveur ne doit RIEN recevoir qui
// permette de déballer la clé privée. On vérifie donc (1) que la dérivation suit la
// spécification à l'octet près, recalculée par une SECONDE implémentation (le module
// `crypto` de Node, pas WebCrypto) ; (2) que la clé envoyée et la clé d'enveloppe sont
// indépendantes ; (3) qu'un serveur ne peut pas imposer des paramètres affaiblis.
import { describe, it, expect } from 'vitest';
import { pbkdf2Sync, hkdfSync, createDecipheriv } from 'node:crypto';
import {
  KDF_V2, nouveauKdf, kdfAcceptable, deriverCles, envelopperClePriveeV2, deballerClePriveeV2,
  generateKeyPair, exportPublicKey, encryptMessage, decryptMessage,
} from '../src/crypto.js';

// Vecteur FIGÉ, partagé avec le portage Kotlin (comet-mail-android, ChiffrementKdfV2Test).
// Mot de passe volontairement accentué : PBKDF2 doit partir des octets UTF-8.
const VECTEUR = {
  password: 'Cométe-Nébuleuse 42 ☄',
  kdf: { v: 2, alg: 'PBKDF2-SHA256', iter: 600000, salt: 'AAECAwQFBgcICQoLDA0ODw==' },
};

// La spécification, réécrite avec une autre bibliothèque : si les deux s'accordent,
// ce n'est pas un hasard de composition WebCrypto.
function reference(password, kdf) {
  const maitre = pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from(kdf.salt, 'base64'), kdf.iter, 32, 'sha256');
  const sel = Buffer.from('comet-kdf-v2', 'utf8');
  return {
    auth: Buffer.from(hkdfSync('sha256', maitre, sel, Buffer.from('comet/v2/auth'), 32)),
    wrap: Buffer.from(hkdfSync('sha256', maitre, sel, Buffer.from('comet/v2/wrap'), 32)),
  };
}

describe('KDF v2 — dérivation', () => {
  it('suit la spécification, recalculée par une implémentation indépendante', async () => {
    const { authKey, wrapKey } = await deriverCles(VECTEUR.password, VECTEUR.kdf);
    const ref = reference(VECTEUR.password, VECTEUR.kdf);
    expect(authKey).toBe(ref.auth.toString('base64'));
    // La clé d'enveloppe n'est pas exportable : on prouve son identité par ce qu'elle
    // scelle, en ouvrant l'enveloppe avec la clé de référence.
    const kp = await generateKeyPair();
    const env = JSON.parse(await envelopperClePriveeV2(kp.privateKey, wrapKey));
    const data = Buffer.from(env.data, 'base64');
    const d = createDecipheriv('aes-256-gcm', ref.wrap, Buffer.from(env.iv, 'base64'));
    d.setAAD(Buffer.from('comet-privkey-v2'));
    d.setAuthTag(data.subarray(data.length - 16));
    const pkcs8 = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
    expect(pkcs8.length).toBeGreaterThan(1000); // une clé RSA-2048 PKCS#8
  });

  it('la clé envoyée au serveur ne révèle pas la clé d’enveloppe', () => {
    const ref = reference(VECTEUR.password, VECTEUR.kdf);
    expect(ref.auth.equals(ref.wrap)).toBe(false);
    expect(ref.auth.toString('base64')).toHaveLength(44);
  });

  it('dépend du sel : deux comptes au même mot de passe n’ont pas la même clé', async () => {
    const a = await deriverCles(VECTEUR.password, VECTEUR.kdf);
    const b = await deriverCles(VECTEUR.password, { ...VECTEUR.kdf, salt: 'DwAODQwLCgkIBwYFBAMCAQ==' });
    expect(a.authKey).not.toBe(b.authKey);
  });
});

describe('KDF v2 — paramètres reçus du serveur', () => {
  it('accepte des paramètres neufs', () => {
    const k = nouveauKdf();
    expect(kdfAcceptable(k)).toBe(true);
    expect(k.iter).toBe(KDF_V2.iterMin);
    expect(Buffer.from(k.salt, 'base64')).toHaveLength(16);
  });

  it.each([
    ['itérations au rabais', { ...VECTEUR.kdf, iter: 1000 }],
    ['itérations démesurées', { ...VECTEUR.kdf, iter: 1e9 }],
    ['sel vide', { ...VECTEUR.kdf, salt: '' }],
    ['sel trop court', { ...VECTEUR.kdf, salt: 'AAEC' }],
    ['autre algorithme', { ...VECTEUR.kdf, alg: 'PBKDF2-SHA1' }],
    ['autre version', { ...VECTEUR.kdf, v: 3 }],
    ['rien', null],
  ])('refuse : %s', async (_, kdf) => {
    expect(kdfAcceptable(kdf)).toBe(false);
    await expect(deriverCles('peu importe', kdf)).rejects.toThrow(/refusés/);
  });
});

describe('KDF v2 — enveloppe de la clé privée', () => {
  it('aller-retour : la clé déballée déchiffre le courrier', async () => {
    const kp = await generateKeyPair();
    const { wrapKey } = await deriverCles(VECTEUR.password, VECTEUR.kdf);
    const env = await envelopperClePriveeV2(kp.privateKey, wrapKey);
    expect(JSON.parse(env)).toMatchObject({ v: 2 });
    const priv = await deballerClePriveeV2(env, wrapKey);
    const pub = await exportPublicKey(kp);
    const m = await encryptMessage({ subject: 'Objet', body: 'Corps' }, { 'a@comet.mail': pub });
    expect(await decryptMessage(m.ciphertext, m.iv, m.keys['a@comet.mail'], priv)).toEqual({ subject: 'Objet', body: 'Corps' });
  });

  it('un mauvais mot de passe ne déballe rien (GCM le détecte)', async () => {
    const kp = await generateKeyPair();
    const bon = await deriverCles(VECTEUR.password, VECTEUR.kdf);
    const faux = await deriverCles(VECTEUR.password + '!', VECTEUR.kdf);
    const env = await envelopperClePriveeV2(kp.privateKey, bon.wrapKey);
    await expect(deballerClePriveeV2(env, faux.wrapKey)).rejects.toThrow();
  });

  it('refuse une enveloppe d’un autre format', async () => {
    const { wrapKey } = await deriverCles(VECTEUR.password, VECTEUR.kdf);
    await expect(deballerClePriveeV2(JSON.stringify({ salt: 'AA==', iv: 'AA==', data: 'AA==' }), wrapKey)).rejects.toThrow(/inattendue/);
  });
});
