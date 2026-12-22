// Vérification en personne par QR code (client/src/verification-qr.js), code du client
// exécuté en Node. Ce que ces tests protègent : un code qui passerait alors qu'une clé a été
// substituée dans UN SEUL des deux sens — c'est tout l'intérêt d'y mettre les deux moitiés.
import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { codeVerification, controlerCode, lireCode, empreinteCles, PREFIXE } from '../../client/src/verification-qr.js';

const cle = () => randomBytes(294).toString('base64');
const lea = { adresse: 'Lea@comet.mail', cle: cle(), sign: randomBytes(44).toString('base64') };
const marc = { adresse: 'marc@crymios.mail', cle: cle(), sign: randomBytes(44).toString('base64') };

describe('QR de vérification', () => {
  it('Marc scanne le code de Léa : chacun voit les vraies clés de l’autre → vérifié', async () => {
    const code = await codeVerification({ moi: lea, autre: marc });
    expect(code.startsWith(PREFIXE)).toBe(true);
    expect(code.length).toBeLessThan(200); // un petit QR, lisible de loin
    expect(await controlerCode(code, { moi: marc, autre: lea })).toEqual({ ok: true });
  });

  it('le code ne contient que des adresses et des empreintes, pas les clés', async () => {
    const c = lireCode(await codeVerification({ moi: lea, autre: marc }));
    expect(Object.keys(c).sort()).toEqual(['a', 'b', 'fa', 'fb']);
    expect(c.a).toBe('lea@comet.mail');
    expect(JSON.stringify(c)).not.toContain(lea.cle.slice(0, 20));
  });

  it('substitution chez Marc : il voit une fausse clé pour Léa → « sa-cle »', async () => {
    const code = await codeVerification({ moi: lea, autre: marc });
    const r = await controlerCode(code, { moi: marc, autre: { ...lea, cle: cle() } });
    expect(r).toMatchObject({ ok: false, raison: 'sa-cle' });
  });

  it('substitution chez Léa : elle voit une fausse clé pour Marc → « votre-cle » au scan de Marc', async () => {
    const code = await codeVerification({ moi: lea, autre: { ...marc, cle: cle() } });
    expect(await controlerCode(code, { moi: marc, autre: lea })).toMatchObject({ ok: false, raison: 'votre-cle' });
    // Même chose pour une clé de signature remplacée.
    const code2 = await codeVerification({ moi: lea, autre: { ...marc, sign: randomBytes(44).toString('base64') } });
    expect(await controlerCode(code2, { moi: marc, autre: lea })).toMatchObject({ ok: false, raison: 'votre-cle' });
  });

  it('code destiné à quelqu’un d’autre, ou d’une autre personne, ou illisible', async () => {
    const sophie = { adresse: 'sophie@comet.mail', cle: cle(), sign: null };
    const pourSophie = await codeVerification({ moi: lea, autre: sophie });
    expect(await controlerCode(pourSophie, { moi: marc, autre: lea })).toMatchObject({ raison: 'pas-pour-vous' });
    const deSophie = await codeVerification({ moi: sophie, autre: marc });
    expect(await controlerCode(deSophie, { moi: marc, autre: lea })).toMatchObject({ raison: 'autre-personne' });
    for (const t of ['', 'https://exemple.com', `${PREFIXE}!!!`, `${PREFIXE}${Buffer.from('{"a":1}').toString('base64url')}`]) {
      expect(await controlerCode(t, { moi: marc, autre: lea })).toMatchObject({ raison: 'format' });
    }
  });

  it('sans clé de signature d’un côté, les deux appareils retombent sur la même règle (v1)', async () => {
    const ancien = { ...marc, sign: null };
    const code = await codeVerification({ moi: lea, autre: ancien });
    expect(await controlerCode(code, { moi: ancien, autre: lea })).toEqual({ ok: true });
  });

  it('l’empreinte ne dépend pas de la casse de l’adresse, mais de chaque clé', async () => {
    expect(await empreinteCles('LEA@comet.mail', lea.cle)).toBe(await empreinteCles('lea@comet.mail', lea.cle));
    expect(await empreinteCles('lea@comet.mail', lea.cle, lea.sign)).not.toBe(await empreinteCles('lea@comet.mail', lea.cle));
  });
});
