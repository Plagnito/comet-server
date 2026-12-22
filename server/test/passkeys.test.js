// Passkeys, étape 1 : second facteur à côté du code TOTP.
// Un authentificateur LOGICIEL (clé P-256, attestation « none ») joue le rôle de Windows
// Hello : il signe exactement ce qu'un navigateur enverrait.
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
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

// L'app Android n'a pas de page, donc pas d'adresse à signer : le système met à la place
// l'empreinte du certificat de l'application. Le reste de la réponse est celui d'un navigateur.
describe('Passkeys depuis l’app Android', () => {
  const EMPREINTE = '7E:8C:A8:C3:36:B1:D1:51:5D:AC:12:BD:E3:A6:EE:15:3E:0A:60:AE:79:5F:8F:55:80:75:64:EE:61:A5:5A:93';
  const origineDe = (empreinte) => `android:apk-key-hash:${Buffer.from(empreinte.replaceAll(':', ''), 'hex').toString('base64url')}`;
  const OFFICIELLE = origineDe(EMPREINTE);
  const INCONNUE = origineDe('AB'.repeat(32));
  const cle = authentificateur();
  const marc = { email: 'marc@comet.mail', password: 'comet1234' };
  let session; let secret; let passkeyId;
  const moi = (r) => r.set('Authorization', `Bearer ${session}`);
  const oublierEchecs = () => db.prepare("DELETE FROM auth_proof_attempts WHERE user_id = (SELECT id FROM users WHERE email = 'marc@comet.mail')").run();
  const assetlinks = async () => (await request(server).get('/.well-known/assetlinks.json')).body;
  async function connexion(options = {}, authentifieur = cle) {
    const { body: { tmpToken } } = await request(server).post('/api/auth/login').send(marc);
    const { body: { options: defi } } = await request(server).post('/api/auth/2fa/passkey/options').send({ tmpToken });
    return request(server).post('/api/auth/2fa/passkey/verify').send({ tmpToken, reponse: authentifieur.signer(defi, options) });
  }
  async function ajout(origine, authentifieur) {
    const { body: { options } } = await moi(request(server).post('/api/auth/passkeys/options-ajout'));
    return moi(request(server).post('/api/auth/passkeys'))
      .send({ reponse: authentifieur.creer(options, { origine }), currentPassword: marc.password, currentCode: currentTotp(secret) });
  }

  beforeAll(async () => {
    session = (await request(server).post('/api/auth/login').send(marc)).body.token;
    const setup = await moi(request(server).post('/api/auth/2fa/setup')).send({ currentPassword: marc.password });
    session = setup.body.token; secret = setup.body.secret;
    session = (await moi(request(server).post('/api/auth/2fa/enable')).send({ code: currentTotp(secret), setupToken: setup.body.setupToken })).body.token;
  });
  afterEach(() => { delete process.env.COMET_ANDROID_APPS; oublierEchecs(); });

  it('déclare l’app officielle sans réglage, en JSON, sans redirection ni session', async () => {
    const r = await request(server).get('/.well-known/assetlinks.json');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^application\/json/);
    expect(r.body).toEqual([{
      relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
      target: { namespace: 'android_app', package_name: 'com.plagnito.crymios', sha256_cert_fingerprints: [EMPREINTE] },
    }]);
  });

  it('refuse d’ajouter une passkey signée par une application inconnue', async () => {
    const r = await ajout(INCONNUE, authentificateur());
    expect(r.status).toBe(400); expect(r.body.code).toBe('passkey_refusee');
  });

  it('ajoute, connecte et sert de preuve depuis l’app officielle', async () => {
    const ok = await ajout(OFFICIELLE, cle);
    expect(ok.status).toBe(200); session = ok.body.token; passkeyId = ok.body.id;
    const entree = await connexion({ origine: OFFICIELLE });
    expect(entree.status).toBe(200); expect(entree.body.user.email).toBe(marc.email);
    const { body: { options } } = await moi(request(server).post('/api/auth/passkeys/options-preuve'));
    const preuve = await moi(request(server).post('/api/auth/2fa/setup'))
      .send({ currentPassword: marc.password, currentPasskey: cle.signer(options, { origine: OFFICIELLE }) });
    expect(preuve.status).toBe(200); session = preuve.body.token;
  });

  it('la même passkey sert aussi dans le navigateur, sous l’adresse du serveur seulement', async () => {
    expect((await connexion({ origine: ORIGINE })).status).toBe(200);
    // L'autre adresse du même serveur, son écriture en http, un sous-domaine : toujours refusés.
    for (const origine of [AUTRE, 'http://crymios.test', 'https://x.crymios.test', 'https://faux.test']) {
      expect((await connexion({ origine })).status, origine).toBe(401);
      oublierEchecs();
    }
  });

  it('refuse à la connexion une application inconnue ou une écriture approchante de l’empreinte', async () => {
    for (const origine of [INCONNUE, OFFICIELLE.replace('android:', 'ios:'), `${OFFICIELLE}=`, 'android:apk-key-hash:', EMPREINTE]) {
      expect((await connexion({ origine })).status, origine).toBe(401);
      oublierEchecs();
    }
  });

  it('refuse, depuis l’app officielle, une signature faite pour un autre domaine', async () => {
    // Bonne clé, bon défi, bonne application, mais authentificateur interrogé pour un autre rpID.
    const ailleurs = authentificateur('faux.test');
    const ligne = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(passkeyId);
    const essai = await ajout(OFFICIELLE, ailleurs);
    expect(essai.status).toBe(400); expect(essai.body.code).toBe('passkey_refusee');
    expect(ligne.rp_id).toBe('crymios.test');
  });

  it('COMET_ANDROID_APPS remplace la liste ; « non » et une entrée mal écrite ne donnent aucun droit', async () => {
    process.env.COMET_ANDROID_APPS = `org.exemple.app=${'ab'.repeat(32)}`;
    expect((await assetlinks()).map((x) => x.target.package_name)).toEqual(['org.exemple.app']);
    expect((await connexion({ origine: INCONNUE })).status).toBe(200);
    expect((await connexion({ origine: OFFICIELLE })).status).toBe(401);
    oublierEchecs();
    // Les deux ensemble.
    process.env.COMET_ANDROID_APPS = `com.plagnito.crymios=${EMPREINTE}, org.exemple.app=${'AB'.repeat(32)}`;
    expect(await assetlinks()).toHaveLength(2);
    expect((await connexion({ origine: OFFICIELLE })).status).toBe(200);
    // Aucune, ou rien de lisible : le navigateur garde sa passkey, les applications non.
    const avertir = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const reglage of ['non', 'com.plagnito.crymios', `com.plagnito.crymios=${EMPREINTE.slice(3)}`, `x y=${EMPREINTE}`]) {
      process.env.COMET_ANDROID_APPS = reglage;
      expect(await assetlinks(), reglage).toEqual([]);
      expect((await connexion({ origine: OFFICIELLE })).status, reglage).toBe(401);
      oublierEchecs();
      expect((await connexion({ origine: ORIGINE })).status, reglage).toBe(200);
    }
    expect(avertir).toHaveBeenCalledTimes(3); // une fois par entrée illisible, pas à chaque requête
    avertir.mockRestore();
  });
});
