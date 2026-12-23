// Un serveur de départ hostile (réponses simulées) : relecture du 23/12/2026.
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';

const appels = vi.hoisted(() => ({ repondre: null, n: 0 }));
vi.mock('../src/federation/pairs.js', async (original) => ({
  ...await original(),
  appelSigne: async (domaine, chemin, objet) => { appels.n += 1; const o = appels.repondre(chemin, objet); return { statut: 200, json: o, corps: Buffer.from(JSON.stringify(o)) }; },
}));
await import('../src/server.js');
const { db } = await import('../src/db.js');
const { signToken, hashPassword } = await import('../src/auth.js');
const { tirer, arrivee } = await import('../src/federation/demenagement.js');

const compte = { password_hash: hashPassword('x'), public_key: 'cle', sign_public_key: 'sig', enc_private_key: '{"salt":"a","iv":"b","data":"c"}', display_name: 'Ada' };
const entete = { page: { version: 1, compte, perso: {} }, suivant: 0 };
const page = (id, corps = 'x') => ({ page: { items: [{ id, user_id: 7, message_id: id, folder: 'inbox' }], messages: [{ id, sender_id: 7, is_encrypted: 1, ciphertext: corps, iv: 'y' }] }, suivant: null });
let n = 0;
const nouvelle = () => { const id = `arr-${++n}`; db.prepare("INSERT INTO demenagement_arrivees (id, de, domaine, vers, email, cle, cle_signature, jeton, etat) VALUES (?, 'a@d.test', 'd.test', 'a@arrivee.test', ?, 'cle', 'sig', 'j', 'pret')").run(id, `ada${n}@crymios.mail`); return id; };

describe('Tirer le paquet d’un autre serveur', () => {
  beforeAll(() => { process.env.COMET_DOMAINE = 'arrivee.test'; process.env.COMET_QUOTA_OCTETS = '200000'; });
  afterAll(() => { delete process.env.COMET_DOMAINE; delete process.env.COMET_QUOTA_OCTETS; });
  it('un compte ordinaire, en plusieurs pages, arrive', async () => {
    appels.repondre = (chemin, o) => (o.curseur === null ? entete : o.curseur === 0 ? { ...page(1), suivant: 1 } : page(2));
    expect(await tirer(nouvelle())).toMatchObject({ messages: 2, elements: 2 });
  });
  it('des pages sans fin, vides ou qui n’avancent pas : arrêt immédiat', async () => {
    for (const suite of [(o) => ({ page: { items: [] }, suivant: (o.curseur || 0) + 1 }), () => ({ ...page(1), suivant: 0 }), () => ({ ...page(1), suivant: 'x' })]) {
      appels.n = 0; appels.repondre = (chemin, o) => (o.curseur === null ? entete : appels.n > 50 ? page(1) : suite(o));
      const id = nouvelle(); await expect(tirer(id)).rejects.toThrow(/n’avance pas/); expect(appels.n).toBeLessThan(5); expect(arrivee(id).etat).toBe('echec');
    }
  });
  it('plus de données qu’une boîte n’en contient : refusé, et la place est rendue pour les suivants', async () => {
    appels.n = 0; appels.repondre = (chemin, o) => (o.curseur === null ? entete : { ...page(o.curseur + 1, 'z'.repeat(50_000)), suivant: appels.n > 60 ? null : o.curseur + 1 });
    await expect(tirer(nouvelle())).rejects.toThrow(/trop volumineux/); expect(appels.n).toBeLessThan(10);
    appels.repondre = (chemin, o) => (o.curseur === null ? entete : page(1)); expect((await tirer(nouvelle())).messages).toBe(1);
  });
});

