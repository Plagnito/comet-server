// Passkeys, étape 1 : second facteur à côté du code TOTP.
// Un authentificateur LOGICIEL (clé P-256, attestation « none ») joue le rôle de Windows
// Hello : il signe exactement ce qu'un navigateur enverrait.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { currentTotp } from './helpers/totp.js';

const ORIGINE = 'https://crymios.test';
const AUTRE = 'https://comet.test';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();

function authentificateur(rpID = 'crymios.test') {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = randomBytes(16);
  let compteur = 0;
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  const entier32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return {
    id: b64u(credId),
    creer(options, { origine = ORIGINE } = {}) {
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: origine, crossOrigin: false }));
      const longueur = Buffer.alloc(2); longueur.writeUInt16BE(credId.length);
      const authData = Buffer.concat([sha256(rpID), Buffer.from([0x45]), entier32(0), Buffer.alloc(16), longueur, credId, Buffer.from(cose)]);
      const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      return {
        id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform',
        response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ['internal'] },
      };
    },
    signer(options, { origine = ORIGINE } = {}) {
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: origine, crossOrigin: false }));
      compteur += 1;
      const authData = Buffer.concat([sha256(rpID), Buffer.from([0x05]), entier32(compteur)]);
      const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), privateKey);
      return {
        id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) },
      };
    },
  };
}

let server;
let totpSecret;
let jeton;
const sophie = () => db.prepare("SELECT * FROM users WHERE email = 'sophie@comet.mail'").get();
const avec = (r) => r.set('Authorization', `Bearer ${jeton}`);
const code = () => currentTotp(totpSecret);

beforeAll(async () => {
  process.env.COMET_BASE_URL = ORIGINE;
  process.env.COMET_AUTRES_ADRESSES = AUTRE;
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  jeton = (await request(server).post('/api/auth/login').send({ email: 'sophie@comet.mail', password: 'comet1234' })).body.token;
});
afterAll(async () => {
  delete process.env.COMET_BASE_URL; delete process.env.COMET_AUTRES_ADRESSES;
  await new Promise((resolve) => server.close(resolve));
});

describe('Passkeys (second facteur)', () => {
  const cle = authentificateur();
  let passkeyId;

  it('refuse une passkey tant que le code TOTP n’est pas actif', async () => {
    const r = await avec(request(server).post('/api/auth/passkeys/options-ajout'));
    expect(r.status).toBe(409); expect(r.body.code).toBe('totp_requis');
    const setup = await avec(request(server).post('/api/auth/2fa/setup')).send({ currentPassword: 'comet1234' });
    expect(setup.status).toBe(200);
    jeton = setup.body.token; totpSecret = setup.body.secret;
    const enable = await avec(request(server).post('/api/auth/2fa/enable')).send({ code: code(), setupToken: setup.body.setupToken });
    expect(enable.status).toBe(200); jeton = enable.body.token;
  });

  it('ajoute une passkey avec le mot de passe et le code, sous le domaine de la requête', async () => {
    const { body: { options } } = await avec(request(server).post('/api/auth/passkeys/options-ajout'));
    expect(options.rp.id).toBe('crymios.test');
    expect(options.user.name).toBe('sophie@comet.mail');
    // Identifiant opaque (HMAC) : 32 octets, ni l'adresse ni le numéro de compte.
    expect(Buffer.from(options.user.id, 'base64url')).toHaveLength(32);
    expect(Buffer.from(options.user.id, 'base64url').toString('latin1')).not.toContain('sophie');
    // Sans preuve : refus, et le défi est perdu (il faut en redemander un).
    const sansPreuve = await avec(request(server).post('/api/auth/passkeys')).send({ reponse: cle.creer(options), currentPassword: 'comet1234' });
    expect(sansPreuve.status).toBe(403);
    const encore = await avec(request(server).post('/api/auth/passkeys')).send({ reponse: cle.creer(options), currentPassword: 'comet1234', currentCode: code() });
    expect(encore.status).toBe(400); expect(encore.body.code).toBe('passkey_expiree');
    const neuves = (await avec(request(server).post('/api/auth/passkeys/options-ajout'))).body.options;
    const ok = await avec(request(server).post('/api/auth/passkeys')).send({ reponse: cle.creer(neuves), nom: 'Mon PC', currentPassword: 'comet1234', currentCode: code() });
    expect(ok.status).toBe(200); jeton = ok.body.token; passkeyId = ok.body.id;
    const liste = (await avec(request(server).get('/api/auth/passkeys'))).body.passkeys;
    expect(liste).toEqual([expect.objectContaining({ id: passkeyId, nom: 'Mon PC', ici: true, domaine: 'crymios.test' })]);
  });

  it('refuse une passkey créée pour une autre origine', async () => {
    const autre = authentificateur();
    const { body: { options } } = await avec(request(server).post('/api/auth/passkeys/options-ajout'));
    const r = await avec(request(server).post('/api/auth/passkeys')).send({ reponse: autre.creer(options, { origine: 'https://faux.test' }), currentPassword: 'comet1234', currentCode: code() });
    expect(r.status).toBe(400); expect(r.body.code).toBe('passkey_refusee');
  });

  it('remplace le code à la connexion, une seule fois par défi', async () => {
    const login = await request(server).post('/api/auth/login').send({ email: 'sophie@comet.mail', password: 'comet1234' });
    expect(login.body).toMatchObject({ twoFactorRequired: true, passkey: true });
    const { body: { options } } = await request(server).post('/api/auth/2fa/passkey/options').send({ tmpToken: login.body.tmpToken });
    expect(options.rpId).toBe('crymios.test');
    expect(options.allowCredentials.map((c) => c.id)).toEqual([cle.id]);
    const reponse = cle.signer(options);
    const ok = await request(server).post('/api/auth/2fa/passkey/verify').send({ tmpToken: login.body.tmpToken, reponse });
    expect(ok.status).toBe(200); expect(ok.body.token).toBeTruthy(); expect(ok.body.user.email).toBe('sophie@comet.mail');
    // La même réponse rejouée (défi consommé) ne rouvre rien.
    const rejeu = await request(server).post('/api/auth/2fa/passkey/verify').send({ tmpToken: login.body.tmpToken, reponse });
    expect(rejeu.status).toBe(401);
    expect(db.prepare('SELECT last_used_at FROM passkeys WHERE id = ?').get(passkeyId).last_used_at).toBeTruthy();
  });

  it('refuse une signature faite pour un autre site, et sans jeton de connexion', async () => {
    const login = await request(server).post('/api/auth/login').send({ email: 'sophie@comet.mail', password: 'comet1234' });
    const { body: { options } } = await request(server).post('/api/auth/2fa/passkey/options').send({ tmpToken: login.body.tmpToken });
    const faux = await request(server).post('/api/auth/2fa/passkey/verify').send({ tmpToken: login.body.tmpToken, reponse: cle.signer(options, { origine: 'https://faux.test' }) });
    expect(faux.status).toBe(401);
    expect((await request(server).post('/api/auth/2fa/passkey/options').send({ tmpToken: 'n-importe-quoi' })).status).toBe(401);
    db.prepare("DELETE FROM auth_proof_attempts WHERE user_id = ?").run(sophie().id);
  });

  it('n’est pas proposée sous un autre nom du même serveur', async () => {
    const login = await request(server).post('/api/auth/login').set('Host', 'comet.test').send({ email: 'sophie@comet.mail', password: 'comet1234' });
    expect(login.body).toMatchObject({ twoFactorRequired: true, passkey: false });
    const r = await request(server).post('/api/auth/2fa/passkey/options').set('Host', 'comet.test').send({ tmpToken: login.body.tmpToken });
    expect(r.status).toBe(404);
    const liste = (await avec(request(server).get('/api/auth/passkeys').set('Host', 'comet.test'))).body.passkeys;
    expect(liste[0].ici).toBe(false);
  });

  it('sert de preuve avant un changement sensible, et empêche de retirer le code', async () => {
    const coupe = await avec(request(server).post('/api/auth/2fa/disable')).send({ currentPassword: 'comet1234', currentCode: code() });
    expect(coupe.status).toBe(409); expect(coupe.body.code).toBe('passkeys_actives');
    // Mot de passe seul : refusé.
    expect((await avec(request(server).post('/api/auth/passkeys/supprimer')).send({ id: passkeyId, currentPassword: 'comet1234' })).status).toBe(403);
    // Mot de passe + passkey : accepté.
    const { body: { options } } = await avec(request(server).post('/api/auth/passkeys/options-preuve'));
    const ok = await avec(request(server).post('/api/auth/passkeys/supprimer')).send({ id: passkeyId, currentPassword: 'comet1234', currentPasskey: cle.signer(options) });
    expect(ok.status).toBe(200); jeton = ok.body.token;
    expect((await avec(request(server).get('/api/auth/passkeys'))).body.passkeys).toEqual([]);
    const coupeOk = await avec(request(server).post('/api/auth/2fa/disable')).send({ currentPassword: 'comet1234', currentCode: code() });
    expect(coupeOk.status).toBe(200);
  });
});
