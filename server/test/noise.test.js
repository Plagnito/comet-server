// Le protocole Noise du canal appareil ↔ box (client/src/noise.js), vérifié contre le
// vecteur officiel Noise_XX_25519_AESGCM_SHA256 du projet cacophony
// (vectors/cacophony.txt). Une implémentation « maison » qui ne passerait que ses propres
// tests pourrait s'accorder avec elle-même et diverger de la spécification : c'est ce que
// ce vecteur exclut, et c'est ce qui permettra à Android et Windows de s'y raccorder.
import { describe, it, expect } from 'vitest';
import {
  PoigneeXX, CanalNoise, importerPaire, genererPaire, exporterSecret,
  hex, deHex, MESSAGE_MAX, codeVerification,
} from '../../client/src/noise.js';

const V = {
  prologue: '4a6f686e2047616c74',
  initStatic: 'e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1',
  initEphemeral: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a',
  respStatic: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  respEphemeral: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  handshakeHash: '1b7aefb1125762aa21a252890d00af54519638b76437444538f9a52f21e2e0dc',
  messages: [
    { payload: '4c756477696720766f6e204d69736573', ciphertext: 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444c756477696720766f6e204d69736573' },
    // Messages 2 et 3 : seul leur début a été relevé dans le fichier officiel ; leur
    // longueur et leur fin sont vérifiées par le déchiffrement de l'autre côté.
    { payload: '4d757272617920526f746862617264', debut: '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843' },
    { payload: '462e20412e20486179656b', debut: 'c90f1cf77eba4e50edb038991565e36c9758943a989229b6051244dc4fbecb6' },
    { payload: '4361726c204d656e676572', ciphertext: 'bc3fa77f6aca3e8466d7dc6bea10013e88a6a29add5132b461806c' },
    { payload: '4a65616e2d426170746973746520536179', ciphertext: '250b01074cdfe0df2ecf8ccbf1737b15a2ddb5b52fd9a396604e9c793cee3b3bb9' },
    { payload: '457567656e2042f6686d20766f6e2042617765726b', ciphertext: '449d4d433b3cdc3d02bf6fc881774b9df54366ebcffb9689bb13f14709822cd7ef42bcdb4d' },
  ],
};

describe('Noise XX — vecteur officiel cacophony', () => {
  it('reproduit octet pour octet la poignée de main et les messages de transport', async () => {
    const init = new PoigneeXX({ initiateur: true, prologue: deHex(V.prologue),
      statique: await importerPaire(deHex(V.initStatic)), ephemere: await importerPaire(deHex(V.initEphemeral)) });
    const resp = new PoigneeXX({ initiateur: false, prologue: deHex(V.prologue),
      statique: await importerPaire(deHex(V.respStatic)), ephemere: await importerPaire(deHex(V.respEphemeral)) });

    const m1 = await init.ecrire(deHex(V.messages[0].payload));
    expect(hex(m1)).toBe(V.messages[0].ciphertext);
    expect(hex(await resp.lire(m1))).toBe(V.messages[0].payload);

    const m2 = await resp.ecrire(deHex(V.messages[1].payload));
    expect(hex(m2).startsWith(V.messages[1].debut)).toBe(true);
    expect(m2.length).toBe(32 + 32 + 16 + V.messages[1].payload.length / 2 + 16);
    expect(hex(await init.lire(m2))).toBe(V.messages[1].payload);

    const m3 = await init.ecrire(deHex(V.messages[2].payload));
    expect(hex(m3).startsWith(V.messages[2].debut)).toBe(true);
    expect(hex(await resp.lire(m3))).toBe(V.messages[2].payload);

    expect(hex(init.h)).toBe(V.handshakeHash);
    expect(hex(resp.h)).toBe(V.handshakeHash);
    // Chacun connaît désormais la clé statique de l'autre.
    expect(hex(init.rs)).toBe(hex((await importerPaire(deHex(V.respStatic))).publique));

    const ci = await init.scinder();
    const cr = await resp.scinder();
    // Transport : les messages continuent d'alterner, en commençant par le répondeur.
    const vide = new Uint8Array(0);
    const t4 = await cr.envoi.chiffrer(vide, deHex(V.messages[3].payload));
    expect(hex(t4)).toBe(V.messages[3].ciphertext);
    expect(hex(await ci.reception.dechiffrer(vide, t4))).toBe(V.messages[3].payload);
    const t5 = await ci.envoi.chiffrer(vide, deHex(V.messages[4].payload));
    expect(hex(t5)).toBe(V.messages[4].ciphertext);
    expect(hex(await cr.reception.dechiffrer(vide, t5))).toBe(V.messages[4].payload);
    const t6 = await cr.envoi.chiffrer(vide, deHex(V.messages[5].payload));
    expect(hex(t6)).toBe(V.messages[5].ciphertext);
  });
});

async function paireDeCanaux() {
  const init = new PoigneeXX({ initiateur: true, statique: await genererPaire() });
  const resp = new PoigneeXX({ initiateur: false, statique: await genererPaire() });
  await resp.lire(await init.ecrire());
  await init.lire(await resp.ecrire());
  await resp.lire(await init.ecrire());
  return [new CanalNoise(await init.scinder()), new CanalNoise(await resp.scinder())];
}

describe('canal applicatif', () => {
  it('découpe un gros message en trames Noise valides et le reconstitue', async () => {
    const [a, b] = await paireDeCanaux();
    const gros = new Uint8Array(200_000).map((_, i) => i % 251);
    const trames = await a.sceller(gros);
    expect(trames.length).toBeGreaterThan(3);
    expect(trames.every((t) => t.length <= MESSAGE_MAX)).toBe(true);
    let recu = null;
    for (const t of trames) recu = (await b.ouvrir(t)) || recu;
    expect(recu).toEqual(gros);
  });

  it('refuse une trame altérée, sans désynchroniser la suite', async () => {
    const [a, b] = await paireDeCanaux();
    const [t] = await a.sceller(new TextEncoder().encode('bonjour'));
    const abime = t.slice(); abime[3] ^= 1;
    await expect(b.ouvrir(abime)).rejects.toThrow();
    expect(new TextDecoder().decode(await b.ouvrir(t))).toBe('bonjour');
  });

  it('une trame rejouée est refusée (le compteur a avancé)', async () => {
    const [a, b] = await paireDeCanaux();
    const [t] = await a.sceller(new Uint8Array([1, 2, 3]));
    await b.ouvrir(t);
    await expect(b.ouvrir(t)).rejects.toThrow();
  });

  it('une clé statique exportée puis réimportée reste la même', async () => {
    const p = await genererPaire();
    const q = await importerPaire(await exporterSecret(p));
    expect(hex(q.publique)).toBe(hex(p.publique));
  });

  it('le code de vérification change si la clé de la box OU l\'identité change', async () => {
    const box = (await genererPaire()).publique;
    const autre = (await genererPaire()).publique;
    const c = await codeVerification(box, 'identiteA');
    expect(c).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(await codeVerification(box, 'identiteA')).toBe(c);
    expect(await codeVerification(autre, 'identiteA')).not.toBe(c);
    expect(await codeVerification(box, 'identiteB')).not.toBe(c);
  });
});
