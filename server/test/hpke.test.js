// HPKE (client/src/hpke.js), vérifié contre le vecteur officiel de la RFC 9180, annexe A.1
// (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, mode de base). Comme pour Noise :
// une implémentation qui ne passerait que ses propres tests pourrait s'accorder avec
// elle-même et diverger de la norme ; le vecteur l'exclut, et c'est lui qui permettra à
// Android de s'y raccorder.
import { describe, it, expect } from 'vitest';
import { deriverPaire, programmeCles, sceller, ouvrir } from '../../client/src/hpke.js';
import { hex, deHex, genererPaire } from '../../client/src/noise.js';

const A1 = {
  info: '4f6465206f6e2061204772656369616e2055726e',
  ikmE: '7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234',
  pkEm: '37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431',
  ikmR: '6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037',
  pkRm: '3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d',
  sharedSecret: 'fe0e18c9f024ce43799ae393c7e8fe8fce9d218875e8227b0187c04e7d2ea1fc',
  key: '4531685d41d65f03dc48f6b8302c05b0',
  baseNonce: '56d890e5accaaf011cff4b7d',
  // Chiffrement n° 0 (séquence 0 : le nonce est le nonce de base).
  pt: '4265617574792069732074727574682c20747275746820626561757479',
  aad: '436f756e742d30',
  ct: 'f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a',
};

describe('HPKE — vecteur officiel RFC 9180 A.1', () => {
  it('dérive les paires de l\'expéditeur et du destinataire', async () => {
    expect(hex((await deriverPaire(deHex(A1.ikmE))).publique)).toBe(A1.pkEm);
    expect(hex((await deriverPaire(deHex(A1.ikmR))).publique)).toBe(A1.pkRm);
  });

  it('programme des clés : clé et nonce de base', async () => {
    const { cle, nonce } = await programmeCles(deHex(A1.sharedSecret), deHex(A1.info));
    expect(hex(cle)).toBe(A1.key);
    expect(hex(nonce)).toBe(A1.baseNonce);
  });

  it('scelle exactement le chiffré officiel, et l\'ouvre', async () => {
    const e = await deriverPaire(deHex(A1.ikmE));
    const r = await deriverPaire(deHex(A1.ikmR));
    const { enc, ct } = await sceller(r.publique, deHex(A1.info), deHex(A1.aad), deHex(A1.pt), e);
    expect(hex(enc)).toBe(A1.pkEm);
    expect(hex(ct)).toBe(A1.ct);
    expect(hex(await ouvrir(r, enc, deHex(A1.info), deHex(A1.aad), ct))).toBe(A1.pt);
  });
});

describe('HPKE — refus', () => {
  it('refuse un chiffré altéré, un autre contexte, une autre clé', async () => {
    const r = await genererPaire();
    const info = new TextEncoder().encode('contexte');
    const aad = new TextEncoder().encode('aad');
    const { enc, ct } = await sceller(r.publique, info, aad, new TextEncoder().encode('bonjour'));
    const altere = ct.slice(); altere[0] ^= 1;
    await expect(ouvrir(r, enc, info, aad, altere)).rejects.toThrow();
    await expect(ouvrir(r, enc, new TextEncoder().encode('autre'), aad, ct)).rejects.toThrow();
    await expect(ouvrir(r, enc, info, new TextEncoder().encode('autre'), ct)).rejects.toThrow();
    await expect(ouvrir(await genererPaire(), enc, info, aad, ct)).rejects.toThrow();
    // Deux scellements du même texte ne se ressemblent pas (clé éphémère neuve).
    const b = await sceller(r.publique, info, aad, new TextEncoder().encode('bonjour'));
    expect(hex(b.ct)).not.toBe(hex(ct));
  });
});
