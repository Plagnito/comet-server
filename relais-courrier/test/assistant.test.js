// L'assistant d'installation (desktop/installer-relais.cjs) : ce qu'il change chez Cloudflare, dans
// quel ordre, et surtout ce qu'il laisse derrière lui quand quelque chose rate.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { fauxCloudflare, non } from './faux-cloudflare.js';

const require = createRequire(import.meta.url);
const A = require('../../desktop/installer-relais.cjs');
const { connecterCloudflare } = require('../../desktop/connexion-cloudflare.cjs');
const { installerRelaisCourrier } = require('../../desktop/relais-courrier.cjs');

const CODE = `crymios1.${'A'.repeat(400)}`;
const COMPTE = 'a'.repeat(32);
const Z = { id: 'z1', nom: 'acme.test', compte: 'c1' };
const GOOGLE = [{ content: 'aspmx.l.google.com', priority: 1, ttl: 300 }, { content: 'alt1.aspmx.l.google.com', priority: 5, ttl: 300 }];
const versGmail = { name: '', enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'forward', value: ['lea@exemple.org'] }] };
const cfDe = (f) => A.clientCloudflare('bon', f.fetch);
const raison = (p) => p.then(() => 'aucune erreur', (e) => e.raison);
const mxDe = (f) => f.mx.map((m) => `${m.priority} ${m.content}`);

it('ce qu’il envoie est exactement ce que wrangler enverrait', () => {
  const w = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  expect(A.NOM).toBe(w.name);
  expect(A.REGLAGES.compatibility_date).toBe(w.compatibility_date);
  expect(A.REGLAGES.bindings.map(({ name, class_name }) => ({ name, class_name }))).toEqual(w.durable_objects.bindings);
  expect([{ tag: A.REGLAGES.migration.new_tag, ...A.REGLAGES.migration.steps[0] }]).toEqual(w.migrations);
  // L'app installée les emporte, et chaque import est bien dans le lot envoyé.
  expect(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).build.files).toContain('relais-courrier/src/*.js');
  for (const m of A.MODULES) for (const [, i] of readFileSync(new URL(`../src/${m}`, import.meta.url), 'utf8').matchAll(/from '\.\/([^']+)'/g)) expect(A.MODULES).toContain(i);
});

describe('poser le relais', () => {
  it('compte neuf : adresse publique tirée au hasard, code gardé en secret, domaine intact', async () => {
    const f = fauxCloudflare({ mx: GOOGLE });
    const { url } = await A.poser(cfDe(f), Z, CODE);
    expect(url).toMatch(/^https:\/\/crymios-courrier\.crymios-[0-9a-f]{10}\.workers\.dev$/);
    const s = f.scripts[A.NOM];
    expect(s.enLigne).toBe(true);
    expect(s.bindings).toContainEqual({ type: 'secret_text', name: 'CODE_INSTALLATION', text: CODE });
    expect(Object.keys(s.modules)).toEqual(A.MODULES);
    expect(s.modules['index.js']).toMatchObject({ type: 'application/javascript+module', nom: 'index.js' });
    expect(f.journal.filter((l) => l.includes('/zones/'))).toEqual([]);
  });
  it('se rejoue : même adresse, pas de migration rejouée, réglages gardés', async () => {
    const f = fauxCloudflare({ sousDomaine: 'acme' });
    const un = await A.poser(cfDe(f), Z, CODE); const deux = await A.poser(cfDe(f), Z, CODE);
    expect(deux).toEqual(un);
    expect(f.scripts[A.NOM].meta.migrations).toBeUndefined();
    expect(f.scripts[A.NOM].meta.keep_bindings).toEqual(['plain_text', 'json']);
  });
  it('n’écrase pas un Worker du même nom qui n’est pas à nous, ni avec un code coupé', async () => {
    const f = fauxCloudflare({ sousDomaine: 'acme', scripts: { [A.NOM]: { bindings: [] } } });
    expect(await raison(A.poser(cfDe(f), Z, CODE))).toBe('nom_pris');
    expect(await raison(A.examiner(cfDe(f), Z))).toBe('nom_pris');
    expect(await raison(A.poser(cfDe(f), Z, 'crymios1.abc'))).toBe('code_invalide');
    expect(f.journal).toEqual([]);
  });
});

describe('diriger le courrier', () => {
  it('domaine sans messagerie : règle, puis réception', async () => {
    const f = fauxCloudflare();
    expect(await A.diriger(cfDe(f), Z)).toEqual({ domaine: 'acme.test', avant: { domaine: 'acme.test', mx: [], redirection: null } });
    expect(f.actif).toBe(true);
    expect(f.regle.actions).toEqual([{ type: 'worker', value: [A.NOM] }]);
    expect(f.journal[0]).toContain('catch_all');
  });
  it('messagerie existante : rien sans accord ; avec accord, la règle AVANT les MX, et l’ancien noté d’abord', async () => {
    const f = fauxCloudflare({ mx: GOOGLE, regles: [{ enabled: true, matchers: [{ type: 'literal', field: 'to', value: 'compta@acme.test' }], actions: [{ type: 'forward', value: ['x@y.z'] }] }], sts: true });
    const vu = await A.examiner(cfDe(f), Z);
    expect(vu).toMatchObject({ relais: null, redirection: null, ailleurs: ['compta@acme.test'], mtaSts: true });
    expect(vu.mx.map((m) => m.content)).toEqual(GOOGLE.map((m) => m.content));
    expect(await raison(A.diriger(cfDe(f), Z))).toBe('domaine_change');
    expect(await raison(A.diriger(cfDe(f), Z, { mx: vu.mx.slice(1) }))).toBe('domaine_change');
    expect(f.journal).toEqual([]);
    const notes = []; const r = await A.diriger(cfDe(f), Z, vu, { noter: (x) => notes.push([x, f.journal.length]) });
    expect(notes).toEqual([[{ avant: r.avant }, 0], [{ domaine: 'acme.test' }, 4]]);
    expect(r.avant.mx).toEqual(['1 aspmx.l.google.com', '5 alt1.aspmx.l.google.com']);
    expect(f.journal.map((l) => l.split('/').slice(-1)[0])).toEqual(['catch_all', 'mx1', 'mx2', 'dns']);
    expect(mxDe(f)).toEqual(['1 route1.mx.cloudflare.net']);
    // Rejouer ne casse rien.
    expect((await A.diriger(cfDe(f), Z)).avant.mx).toEqual([]);
    expect(mxDe(f)).toEqual(['1 route1.mx.cloudflare.net']);
  });
  it('un échec au milieu remet l’ancienne messagerie et l’ancienne règle', async () => {
    const f = fauxCloudflare({ mx: GOOGLE, regle: versGmail, casser: (m, c) => m === 'POST' && c.endsWith('/routing/dns') });
    const vu = await A.examiner(cfDe(f), Z);
    expect(vu.redirection).toBe('lea@exemple.org');
    expect(await raison(A.diriger(cfDe(f), Z, vu))).toBe('cloudflare');
    expect(mxDe(f)).toEqual(['1 aspmx.l.google.com', '5 alt1.aspmx.l.google.com']);
    expect(f.mx[0].ttl).toBe(300);
    expect(f.regle).toEqual(versGmail);
  });
  it('après un échec : rien ne passe pour installé, et le même accord suffit pour reprendre', async () => {
    let panne = true; const notes = [];
    const f = fauxCloudflare({ mx: GOOGLE, casser: (m, c) => panne && m === 'POST' && c.endsWith('/routing/dns') });
    const vu = await A.examiner(cfDe(f), Z); const o = { noter: (x) => notes.push(Object.keys(x)[0]) };
    expect(await raison(A.diriger(cfDe(f), Z, vu, o))).toBe('cloudflare');
    expect(notes).toEqual(['avant']);
    expect(f.mx.map((m) => m.id)).not.toContain(vu.mx[0].id); // Cloudflare a donné de nouveaux identifiants
    panne = false;
    expect(await A.diriger(cfDe(f), Z, vu, o)).toMatchObject({ domaine: 'acme.test' });
    expect(notes).toEqual(['avant', 'avant', 'domaine']);
  });
  it('si même le retour échoue, il donne les enregistrements à remettre', async () => {
    const f = fauxCloudflare({ mx: GOOGLE, casser: (m, c) => m === 'POST' && (c.endsWith('/routing/dns') || c.endsWith('/dns_records')) });
    const e = await A.diriger(cfDe(f), Z, await A.examiner(cfDe(f), Z)).catch((x) => x);
    expect([e.raison, e.detail]).toEqual(['retour_incomplet', '1 aspmx.l.google.com, 5 alt1.aspmx.l.google.com']);
  });
  it('règle refusée tant que la réception est éteinte : posée juste après', async () => {
    const f = fauxCloudflare({ casser: (m, c, e) => m === 'PUT' && c.endsWith('catch_all') && !e.actif });
    await A.diriger(cfDe(f), Z);
    expect(f.regle.actions[0].value).toEqual([A.NOM]);
  });
  it('accès expiré : on demande de se reconnecter, sans parler d’un droit manquant', async () => {
    const f = fauxCloudflare(); f.jetons.clear();
    for (const p of [A.domaines(cfDe(f)), A.examiner(cfDe(f), Z), A.diriger(cfDe(f), Z)]) expect(await raison(p)).toBe('connexion_perdue');
  });
  it('un droit manquant se dit, avec les mots de Cloudflare', async () => {
    const f = fauxCloudflare({ casser: (m) => m === 'PUT' && non(403, 10000, 'Authentication error') , mx: GOOGLE });
    const e = await A.diriger(cfDe(f), Z, await A.examiner(cfDe(f), Z)).catch((x) => x);
    expect([e.raison, e.detail]).toEqual(['droits', 'Authentication error (10000)']);
    expect(mxDe(f)).toHaveLength(2);
  });
});

describe('se connecter, puis installer par les canaux de l’app', () => {
  function app(f, decision) {
    const canaux = {}; let prefs = {};
    const gardeHandle = (n, h) => { canaux[n] = (p) => h(null, p); };
    const { noter } = installerRelaisCourrier({ gardeHandle, lirePrefs: () => prefs, ecrirePrefs: (p) => { prefs = p; } });
    A.installerAssistant({
      gardeHandle, noter, ouvrir: f.naviguer(decision), fetch: f.fetch, reglages: { client: 'crymios', portees: ['a.read', 'b.write'], public: true },
      connecter: (o) => connecterCloudflare({ ...o, ports: [0], fetch: f.fetch }),
    });
    return { faire: (geste, p) => canaux[`assistant:${geste}`](p), canaux, prefs: () => prefs };
  }

  it('du bouton au domaine branché, sans que la page voie le jeton ; l’accès est rendu à la fin', async () => {
    const f = fauxCloudflare({ mx: GOOGLE });
    const { faire, canaux } = app(f);
    expect(await faire('possible')).toEqual({ ok: true, possible: true });
    const c = await faire('connecter');
    expect(c.domaines.map((d) => [d.nom, d.actif])).toEqual([['acme.test', true], ['attend.test', false]]);
    expect(JSON.stringify(c)).not.toContain('"J"');
    expect(await f.page).toContain('C’est fait');
    expect(f.demande.get('code_challenge_method')).toBe('S256');
    expect(f.demande.get('scope')).toBe('a.read b.write');
    const vu = await faire('examiner', { domaine: 'z1' });
    const { url } = await faire('poser', { domaine: 'z1', code: CODE });
    await canaux['relais:regler']({ compte: COMPTE, url });
    expect(await faire('diriger', { domaine: 'z1', accord: vu, compte: COMPTE })).toMatchObject({ ok: true, domaine: 'acme.test' });
    const attendu = { url, domaine: 'acme.test', avant: { domaine: 'acme.test', mx: ['1 aspmx.l.google.com', '5 alt1.aspmx.l.google.com'], redirection: null } };
    expect(canaux['relais:lire']({ compte: COMPTE })).toEqual(attendu);
    // Une reprise ne trouve plus l'ancienne messagerie : ce qui était noté reste.
    await faire('diriger', { domaine: 'z1', accord: {}, compte: COMPTE });
    expect(canaux['relais:lire']({ compte: COMPTE })).toEqual(attendu);
    await faire('finir');
    expect(f.jetons.has('J')).toBe(false);
    expect(await faire('examiner', { domaine: 'z1' })).toMatchObject({ ok: false, raison: 'connexion_perdue' });
  });
  it('caché tant que le client OAuth est privé', async () => {
    const possible = async (reglages) => { const c = {}; A.installerAssistant({ gardeHandle: (n, h) => { c[n] = h; }, noter() {}, ouvrir() {}, reglages }); return (await c['assistant:possible']()).possible; };
    expect([await possible({ client: '' , public: true }), await possible({ client: 'x', public: false }), await possible({ client: 'x', public: true })]).toEqual([false, false, true]);
  });
  it('refus dans le navigateur, domaine pas encore actif ou inconnu : rien ne bouge', async () => {
    const f = fauxCloudflare();
    expect(await app(f, 'non').faire('connecter')).toMatchObject({ ok: false, raison: 'refuse' });
    expect(await f.page).toContain('Connexion annulée');
    const b = app(f); await b.faire('connecter');
    for (const domaine of ['z2', 'z9', undefined]) expect(await b.faire('poser', { domaine, code: CODE })).toMatchObject({ raison: 'connexion_perdue' });
    expect(f.journal).toEqual([]);
  });
  it('une autre page du navigateur ne peut pas glisser un code à la place', async () => {
    const f = fauxCloudflare(); const essais = [];
    const c = await connecterCloudflare({ client: 'x', portees: [], ports: [0], fetch: f.fetch, ouvrir: async (a) => {
      const r = new URL(new URL(a).searchParams.get('redirect_uri')); r.hostname = '127.0.0.1';
      for (const etat of ['', 'faux']) essais.push((await fetch(`${r}?code=VOLE&state=${etat}`)).status);
      await f.naviguer()(a);
    } });
    expect(essais).toEqual([404, 404]);
    expect(c.jeton).toBe('J');
  });
  it('annuler libère tout de suite l’attente', async () => {
    const f = fauxCloudflare(); const canaux = {};
    A.installerAssistant({ gardeHandle: (n, h) => { canaux[n] = (p) => h(null, p); }, noter() {}, ouvrir: async () => {}, reglages: { client: 'x', portees: [] }, fetch: f.fetch, connecter: (o) => connecterCloudflare({ ...o, ports: [0] }) });
    const attente = canaux['assistant:connecter']();
    await new Promise((r) => setTimeout(r, 100));
    await canaux['assistant:finir']();
    expect(await attente).toMatchObject({ ok: false, raison: 'annule' });
  });
});
