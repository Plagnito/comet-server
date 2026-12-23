// Invitations d'agenda entre serveurs, côté APPAREIL (docs/agenda-entre-serveurs.md) :
// client/src/agenda-distant.js et client/src/agenda-enregistrer.js, exécutés en Node contre un
// serveur simulé. Ce qui compte : l'invité voit tout changement fait par un serveur (titre, heure,
// série) ; la bonne heure, dans son fuseau ; l'organisateur n'invite jamais ailleurs sans que le
// serveur ait été nommé ; une personne en erreur n'empêche pas les autres.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const cases = new Map();
vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, String(v)); }, removeItem: (k) => { cases.delete(k); } });

// ── Le serveur simulé ────────────────────────────────────────────────────────
const monde = { annuaire: new Map(), erreurs: new Map(), appels: [], repondre: null };
const appel = (m) => async (chemin, corps) => {
  monde.appels.push({ m, chemin, corps });
  if (chemin.startsWith('/users/recipients')) {
    const demandes = decodeURIComponent(chemin.split('emails=')[1]).split(',');
    return {
      recipients: demandes.filter((e) => monde.annuaire.has(e)).map((e) => structuredClone(monde.annuaire.get(e))),
      unknown: demandes.filter((e) => !monde.annuaire.has(e) && !monde.erreurs.has(e)),
      federationErrors: demandes.filter((e) => monde.erreurs.has(e)).map((e) => ({ adresse: e, raison: monde.erreurs.get(e) })),
    };
  }
  return monde.repondre(m, chemin, corps);
};
vi.mock('../../client/src/api.js', () => ({ api: { get: appel('GET'), post: appel('POST'), patch: appel('PATCH'), del: appel('DELETE') } }));

const cc = await import('../../client/src/crypto.js');
const F = await import('../../client/src/federation.js');
const C = await import('../../client/src/agenda-chiffre.js');
const D = await import('../../client/src/agenda-distant.js');
const E = await import('../../client/src/agenda-enregistrer.js');

const erreur = (status, data) => Object.assign(new Error(data.error || data.code || String(status)), { status, data });
const envois = (m = null) => monde.appels.filter((a) => a.chemin.startsWith('/calendar') && a.m !== 'GET' && (!m || a.m === m));
const recherches = () => monde.appels.filter((a) => a.chemin.startsWith('/users/recipients'));

async function personne(email) {
  const kp = await cc.generateKeyPair();
  const identite = await cc.creerIdentiteSignature(kp.privateKey);
  const publicKey = await cc.exportPublicKey(kp);
  return { email, publicKey, privee: kp.privateKey, identite, certificat: await cc.certifierCle(identite, publicKey) };
}
const local = (p) => ({ email: p.email, publicKey: p.publicKey, signPublicKey: p.identite.publicKey, certificat: p.certificat });
/** Ce que rend `/users/recipients` pour une personne d'un autre serveur, attesté par la clé de celui-ci. */
async function federe(p, cleServeur, { v2 = true, identite = p.identite, certificat = p.certificat, ...plus } = {}) {
  const enr = { adresse: p.email, cle: p.publicKey, date: '2026-01-01T00:00:00Z' };
  const enregistrement = {
    ...enr, signature: await cc.signerTexte(cleServeur, ['comet-cle-v1', enr.adresse, enr.cle, enr.date].join('\n')),
    ...(v2 ? { cleSignature: identite.publicKey, signature2: await cc.signerTexte(cleServeur, ['comet-cle-v2', enr.adresse, enr.cle, identite.publicKey, enr.date].join('\n')), certificat } : {}),
  };
  return { email: p.email, publicKey: p.publicKey, federe: { domaine: p.email.split('@')[1], nom: p.email.split('@')[0], serveur: { cle: cleServeur.publicKey }, enregistrement, ...plus } };
}

let camille, lea, dominique, eve, serveurA, serveurB, serveurC;
beforeAll(async () => {
  [camille, lea, dominique, eve] = await Promise.all(['camille@serveur-a.test', 'lea@serveur-a.test', 'dominique@serveur-b.test', 'eve@serveur-c.test'].map(personne));
  [serveurA, serveurB, serveurC] = (await Promise.all([1, 2, 3].map((n) => personne(`s${n}@x.test`)))).map((p) => p.identite);
});
beforeEach(() => {
  cases.clear(); D.oublierAttestations();
  Object.assign(monde, { annuaire: new Map(), erreurs: new Map(), appels: [], repondre: () => ({}) });
});

// ── Heures ───────────────────────────────────────────────────────────────────
describe('heure au mur, d’un fuseau à l’autre', () => {
  const v = (mur, de, vers) => D.convertirMur(mur, de, vers);
  it('hiver, été, et date qui change', () => {
    expect(v('2026-01-15T09:00', 'Europe/Paris', 'America/New_York')).toBe('2026-01-15T03:00');
    expect(v('2026-07-15T09:00', 'Europe/Paris', 'UTC')).toBe('2026-07-15T07:00');
    expect(v('2026-07-15T20:00', 'Europe/Paris', 'Asia/Tokyo')).toBe('2026-07-16T03:00');
    expect(v('2026-01-15T09:00', 'Asia/Kolkata', 'UTC')).toBe('2026-01-15T03:30');
    // Les deux semaines où Paris et New York ne changent pas d'heure ensemble.
    expect(v('2026-03-10T15:00', 'Europe/Paris', 'America/New_York')).toBe('2026-03-10T10:00');
  });
  it('une réunion à 9 h à Paris reste à 9 h à Paris après le changement d’heure', () => {
    expect(v('2026-10-24T09:00', 'Europe/Paris', 'UTC')).toBe('2026-10-24T07:00');
    expect(v('2026-10-25T09:00', 'Europe/Paris', 'UTC')).toBe('2026-10-25T08:00');
    expect(v('2026-03-28T09:00', 'Europe/Paris', 'UTC')).toBe('2026-03-28T08:00');
    expect(v('2026-03-29T09:00', 'Europe/Paris', 'UTC')).toBe('2026-03-29T07:00');
  });
  it('heure sautée au printemps : avancée ; heure doublée à l’automne : la première', () => {
    expect(v('2026-03-29T02:30', 'Europe/Paris', 'UTC')).toBe('2026-03-29T01:30');
    expect(v('2026-03-29T01:59', 'Europe/Paris', 'UTC')).toBe('2026-03-29T00:59');
    expect(v('2026-03-29T03:00', 'Europe/Paris', 'UTC')).toBe('2026-03-29T01:00');
    expect(v('2026-10-25T02:30', 'Europe/Paris', 'UTC')).toBe('2026-10-25T00:30');
    expect(v('2026-10-25T03:00', 'Europe/Paris', 'UTC')).toBe('2026-10-25T02:00');
    expect(v('2026-03-08T02:30', 'America/New_York', 'UTC')).toBe('2026-03-08T07:30');
    expect(v('2026-11-01T01:30', 'America/New_York', 'UTC')).toBe('2026-11-01T05:30');
  });
  it('fuseau absent, inconnu ou identique : inchangée', () => {
    for (const de of [null, undefined, '', 'Mars/Olympus', 'Europe/Paris']) expect(v('2026-03-29T02:30', de, 'Europe/Paris')).toBe('2026-03-29T02:30');
    expect(v('2026-03-29T09:00', 'Europe/Paris', 'Nulle/Part')).toBe('2026-03-29T09:00');
  });
  it('seules les invitations d’ailleurs se convertissent, jamais une journée entière', () => {
    const ev = { distant: { domaine: 'b' }, fuseau: 'Europe/Paris', startsAt: '2026-07-15T00:30', endsAt: '2026-07-15T01:30' };
    expect(D.aLHeureDici(ev, 'UTC')).toMatchObject({ startsAt: '2026-07-14T22:30', endsAt: '2026-07-14T23:30', chezOrganisateur: { startsAt: '2026-07-15T00:30', fuseau: 'Europe/Paris' } });
    expect(D.aLHeureDici({ ...ev, allDay: true }, 'UTC').startsAt).toBe('2026-07-15T00:30');
    expect(D.aLHeureDici({ ...ev, distant: undefined }, 'UTC').startsAt).toBe('2026-07-15T00:30');
    expect(D.aLHeureDici(ev, 'Europe/Paris').chezOrganisateur).toBeUndefined();
    // Agenda synchronisé : 7 h UTC en juillet, c'est 9 h à Paris ; 23 h UTC, c'est déjà le lendemain.
    expect(D.aLHeureDici({ startsAt: '2026-07-14T07:00:00.000Z', endsAt: '2026-07-14T23:00:00Z' }, 'Europe/Paris')).toMatchObject({ startsAt: '2026-07-14T09:00', endsAt: '2026-07-15T01:00' });
    expect(D.aLHeureDici({ allDay: true, startsAt: '2026-07-14T00:00:00Z' }, 'America/New_York').startsAt).toBe('2026-07-14T00:00:00Z');
  });
  it('les jours d’une série : pas de jour inventé, un mois trop court est sauté', () => {
    const j = (jour, recurrence, debut = '2026-01-31T09:00', jusqua = null) => D.jourDansSerie(jour, { debut, recurrence, jusqua });
    expect([j('2026-03-31', 'monthly'), j('2026-02-28', 'monthly'), j('2026-03-03', 'monthly')]).toEqual([true, false, false]);
    expect([j('2026-02-07', 'weekly'), j('2026-02-08', 'weekly'), j('2026-01-24', 'weekly')]).toEqual([true, false, false]);
    expect([j('2026-02-05', 'daily', undefined, '2026-02-05'), j('2026-02-06', 'daily', undefined, '2026-02-05')]).toEqual([true, false]);
    // Un jour qui n'existe pas, que `Date.parse` lit pourtant comme le 3 mars ou le 1er mai.
    expect([j('2026-02-31', 'daily'), j('2026-02-31', 'monthly'), j('2026-04-31', 'monthly'), j('2026-02-29', 'daily')]).toEqual([false, false, false, false]);
    expect(j('2028-02-29', 'daily')).toBe(true);
  });
});

// ── Vérifier une invitation ──────────────────────────────────────────────────
const UID = 'AAAAAAAAAAAAAAAAAAAAAA';
/** Une invitation de Camille (serveur A) telle que le serveur de Dominique la rend. */
async function invitation({ titre = 'Projet Hirondelle', signataire = camille.identite, debut = '2026-10-19T09:00', fin = '2026-10-19T10:00', recurrence = null, jusqua = null, occurrence = null, exception = null, uid = UID } = {}) {
  const { chiffre, distants } = await C.sceller({ title: titre, description: 'détails', location: 'Salle 4' }, { moi: camille, distants: [dominique] });
  const vue = { v: 1, ct: chiffre.ct, iv: chiffre.iv, cle: distants[0].cle };
  const signature = await D.signerEvenement(exception
    ? { uid, date: exception, debut, fin, fuseau: 'Europe/Paris', chiffre } : { uid, debut, fin, fuseau: 'Europe/Paris', recurrence, jusqua, chiffre }, signataire);
  const jour = occurrence || debut.slice(0, 10);
  return {
    id: `d:serveur-a.test:${uid}`, uid, isOwner: false, invitees: [], distants: [], room: null, title: '', description: '', location: '',
    distant: { domaine: 'serveur-a.test' }, organisateur: { email: camille.email, nom: 'Camille' }, fuseau: 'Europe/Paris', allDay: false,
    startsAt: jour + debut.slice(10), endsAt: jour + fin.slice(10), seriesStartsAt: debut, seriesEndsAt: fin, recurrence, recurrenceUntil: jusqua,
    ...(recurrence || exception ? { occurrenceDate: exception || jour } : {}),
    ...(exception ? { isException: true, startsAt: debut, endsAt: fin, seriesStartsAt: '2026-10-19T09:00', seriesEndsAt: '2026-10-19T10:00', recurrence: 'weekly' } : {}),
    chiffre: vue, signature, myStatus: 'pending', reminderMinutes: 0,
  };
}
const ouvrir = (evs, fuseau = 'Europe/Paris') => D.ouvrirAgenda([].concat(evs), dominique.privee, { fuseau });

describe('vérifier une invitation reçue', () => {
  beforeEach(async () => { monde.annuaire.set(camille.email, await federe(camille, serveurA)); });

  it('signée par l’organisateur : rien à dire, l’identité est retenue, l’attestation demandée une fois', async () => {
    const ev = await invitation();
    const autre = await invitation({ uid: 'BBBBBBBBBBBBBBBBBBBBBB' });
    const [a, b] = await ouvrir([ev, autre]);
    expect(a).toMatchObject({ title: 'Projet Hirondelle', location: 'Salle 4', e2ee: true });
    for (const x of [a, b]) { expect(x.bloque).toBeUndefined(); expect(x.nonSigne).toBeUndefined(); }
    expect(F.cleSignatureRetenue(camille.email)).toBe(camille.identite.publicKey);
    await ouvrir([ev]);
    expect(recherches()).toHaveLength(1);
  });

  const alterations = {
    uid: { uid: 'CCCCCCCCCCCCCCCCCCCCCC' }, début: { startsAt: '2026-10-19T08:00', seriesStartsAt: '2026-10-19T08:00' },
    fin: { endsAt: '2026-10-19T11:00', seriesEndsAt: '2026-10-19T11:00' }, 'journée entière': { allDay: true }, fuseau: { fuseau: 'Europe/London' },
    répétition: { recurrence: 'daily', occurrenceDate: '2026-10-19' }, 'jusqu’au': { recurrence: 'weekly', recurrenceUntil: '2027-01-01' },
    'fausse occurrence modifiée': { isException: true, occurrenceDate: '2026-10-19' }, 'fausse occurrence sans date': { isException: true },
  };
  it.each(Object.entries(alterations))('champ altéré par un serveur (%s) : contenu bloqué', async (_, plus) => {
    const [x] = await ouvrir({ ...(await invitation()), ...plus });
    expect(x).toMatchObject({ title: 'Contenu bloqué', description: '', location: '', illisible: true });
    expect(x.bloque).toMatch(/n’est pas valable/);
  });
  it('titre remplacé, date de signature changée, signature mal formée : bloqué', async () => {
    const ev = await invitation();
    const faux = await invitation({ titre: 'Virement urgent' });
    const essais = [
      { ...ev, chiffre: faux.chiffre }, { ...ev, chiffre: null }, { ...ev, signature: { ...ev.signature, le: ev.signature.le + 1 } },
      { ...ev, signature: { ...ev.signature, v: 2 } }, { ...ev, signature: {} }, { ...ev, signature: 'oui' },
    ];
    for (const x of await ouvrir(essais)) expect(x.bloque, JSON.stringify(x.signature)).toBeTruthy();
  });
  it('« jusqu’au » d’une série altéré : bloqué', async () => {
    const [x] = await ouvrir({ ...(await invitation({ recurrence: 'weekly', jusqua: '2026-11-30' })), recurrenceUntil: '2026-12-31' });
    expect(x.bloque).toBeTruthy();
  });
  it('l’horaire affiché d’un événement simple est celui qui est signé', async () => {
    const [x] = await ouvrir({ ...(await invitation()), startsAt: '2026-10-19T07:00', endsAt: '2026-10-19T08:00' });
    expect(x).toMatchObject({ startsAt: '2026-10-19T09:00', endsAt: '2026-10-19T10:00' });
  });

  it('signée par un intrus : bloquée, que l’identité soit attestée ou déjà retenue', async () => {
    const [x] = await ouvrir(await invitation({ signataire: eve.identite }));
    expect(x.bloque).toMatch(/n’est pas celle de camille@serveur-a\.test/);
    expect(F.cleSignatureRetenue(camille.email)).toBeNull();
    F.retenirCleSignature(camille.email, camille.identite.publicKey);
    const [y] = await ouvrir(await invitation({ signataire: eve.identite }));
    expect(y.bloque).toMatch(/autre identité/);
  });
  it('non signée : dite ; mais bloquée si elle l’était avant', async () => {
    const ev = await invitation();
    const nue = { ...ev, signature: null };
    expect((await ouvrir(nue))[0]).toMatchObject({ nonSigne: true, title: 'Projet Hirondelle' });
    await ouvrir(ev);
    expect((await ouvrir(nue))[0].bloque).toMatch(/ne l’est plus/);
  });
  it('identité pas vérifiable : « non signé », et rien n’est retenu', async () => {
    const ev = await invitation();
    const cas = [
      null, // serveur muet
      await federe(camille, serveurA, { v2: false }), // attestation sans `signature2`
      { ...(await federe(camille, serveurA)), federe: undefined, ...local(camille) }, // présentée comme membre d'ici
      { ...(await federe(camille, serveurC)), federe: { ...(await federe(camille, serveurC)).federe, domaine: 'serveur-c.test' } }, // attestée par un autre serveur
    ];
    const sansV2 = await federe(camille, serveurA); delete sansV2.federe.enregistrement.signature2; cas.push(sansV2);
    for (const d of cas) {
      D.oublierAttestations(); cases.clear();
      if (d) monde.annuaire.set(camille.email, d); else monde.annuaire.delete(camille.email);
      const [x] = await ouvrir(ev);
      expect(x.nonSigne).toBe(true); expect(x.bloque).toBeUndefined();
      expect(F.cleSignatureRetenue(camille.email)).toBeNull();
    }
  });

  it('organisateur muet : on ne le redemande pas à chaque affichage', async () => {
    monde.annuaire.delete(camille.email);
    const ev = await invitation();
    await ouvrir(ev); await ouvrir(ev);
    expect(recherches()).toHaveLength(1);
  });

  it('série : l’horaire d’une occurrence vient de la série signée, puis passe à l’heure d’ici', async () => {
    const ev = await invitation({ recurrence: 'weekly', occurrence: '2026-10-26' });
    const [x] = await ouvrir(ev, 'UTC');
    expect(x).toMatchObject({ startsAt: '2026-10-26T08:00', endsAt: '2026-10-26T09:00' }); // après le changement d'heure
    const [y] = await ouvrir({ ...ev, startsAt: '2026-10-26T14:00', endsAt: '2026-10-26T18:00' });
    expect(y).toMatchObject({ startsAt: '2026-10-26T09:00', endsAt: '2026-10-26T10:00' });
  });
  it('série : une date qui n’en fait pas partie est bloquée', async () => {
    const ev = await invitation({ recurrence: 'weekly', jusqua: '2026-11-30' });
    for (const jour of ['2026-10-27', '2026-10-12', '2026-12-07']) {
      const [x] = await ouvrir({ ...ev, occurrenceDate: jour, startsAt: `${jour}T09:00`, endsAt: `${jour}T10:00` });
      expect(x.bloque, jour).toMatch(/ne fait pas partie de la série/);
    }
  });
  it('occurrence modifiée : sa propre signature, son propre horaire', async () => {
    const ev = await invitation({ exception: '2026-10-26', debut: '2026-10-27T14:00', fin: '2026-10-27T15:00', titre: 'Déplacée' });
    expect((await ouvrir(ev))[0]).toMatchObject({ title: 'Déplacée', startsAt: '2026-10-27T14:00', isException: true });
    for (const plus of [{ startsAt: '2026-10-27T13:00' }, { endsAt: '2026-10-27T16:00' }, { occurrenceDate: '2026-11-02' }, { isException: false }]) {
      expect((await ouvrir({ ...ev, ...plus }))[0].bloque, JSON.stringify(plus)).toBeTruthy();
    }
  });
  it('mes événements et ceux de ce serveur ne sont pas touchés', async () => {
    const ev = { id: 4, isOwner: true, title: 'À moi', startsAt: '2026-10-19T09:00', endsAt: '2026-10-19T10:00', fuseau: 'Asia/Tokyo', invitees: [] };
    expect((await ouvrir(ev))[0]).toEqual({ ...ev, e2ee: false });
    expect(recherches()).toHaveLength(0);
  });
});

// ── Inviter ──────────────────────────────────────────────────────────────────
describe('inviter une personne d’un autre serveur', () => {
  let confirmations; let accord;
  const moi = () => ({ email: camille.email, publicKey: camille.publicKey });
  const enregistrer = (form, plus = {}) => E.enregistrer(form, {
    moi: moi(), identite: camille.identite, privateKey: camille.privee, confirmer: (t) => { confirmations.push(t); return accord; }, ...plus,
  });
  const neuf = (plus = {}) => ({
    id: null, title: 'Projet', date: '2026-10-19', start: '09:00', end: '10:00', color: '#4f46e5', invitees: 'lea@serveur-a.test, dominique@serveur-b.test',
    reminder: 0, isConference: false, roomId: '', recurrence: '', recurrenceUntil: '', occurrenceDate: null, scope: 'series', isOwner: true, uid: D.nouvelUid(), source: null, ...plus,
  });
  const invite = (p, plus = {}) => ({ email: p.email, nom: p.email.split('@')[0], domaine: p.email.split('@')[1], status: 'accepted', envoi: 'remis', ...plus });
  const existant = (plus = {}) => ({
    id: 7, title: 'Projet', isOwner: true, startsAt: '2026-10-19T09:00', endsAt: '2026-10-19T10:00', seriesStartsAt: '2026-10-19T09:00', seriesEndsAt: '2026-10-19T10:00',
    color: '#4f46e5', invitees: [{ email: lea.email }], distants: [invite(dominique)], uid: UID, fuseau: 'Asia/Tokyo', allDay: false, recurrence: null, recurrenceUntil: null, ...plus,
  });
  const signatureJuste = async (corps, { date = '', debut, fin, recurrence = null, jusqua = null, fuseau = corps.fuseau, uid = corps.uid } = {}) =>
    cc.verifierEd25519(camille.identite.publicKey, await D.texteEvenement({ uid, date, debut, fin, fuseau, recurrence, jusqua, chiffre: corps.chiffre }, corps.signature.le), corps.signature.sig);

  beforeEach(async () => {
    confirmations = []; accord = true;
    D.retenirAccords(UID, [dominique.email]); // invitée depuis cet appareil
    monde.annuaire.set(lea.email, local(lea));
    monde.annuaire.set(dominique.email, await federe(dominique, serveurB));
    monde.annuaire.set(eve.email, await federe(eve, serveurC));
    monde.repondre = (m, chemin, corps) => (chemin.includes('?from=') ? { events: [] } : { event: { id: 7, uid: corps.uid, distants: corps.distants || [] } });
  });

  it('nomme le serveur, signe, et n’envoie la clé que dans `distants`', async () => {
    const form = neuf();
    expect(await enregistrer(form)).toEqual({ ok: true, avis: '' });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatch(/serveur-b\.test/);
    const [{ corps }] = envois('POST');
    expect(corps).toMatchObject({ uid: form.uid, invitees: [lea.email], startsAt: '2026-10-19T09:00', endsAt: '2026-10-19T10:00' });
    expect(form.uid).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(corps.fuseau).toBe(D.fuseauLocal());
    expect(Object.keys(corps.chiffre.cles).sort()).toEqual([camille.email, lea.email]);
    expect(corps.distants).toEqual([{ email: dominique.email, cle: expect.any(String) }]);
    expect(JSON.stringify(corps)).not.toContain('Projet');
    expect(await signatureJuste(corps, { debut: '2026-10-19T09:00', fin: '2026-10-19T10:00' })).toBe(true);
    // Et Dominique l'ouvre avec sa clé.
    expect((await C.ouvrir({ ...corps.chiffre, cle: corps.distants[0].cle }, dominique.privee)).title).toBe('Projet');
    expect(recherches()).toHaveLength(1);
  });
  it('sceller ne met jamais une personne d’un autre serveur parmi les lecteurs de celui-ci', async () => {
    const { chiffre, sansCle, distants } = await C.sceller({ title: 'x' }, { moi: moi(), autres: [lea.email, dominique.email] });
    expect(Object.keys(chiffre.cles).sort()).toEqual([camille.email, lea.email]);
    expect(sansCle).toEqual([dominique.email]);
    expect(distants).toEqual([]);
  });
  it('sans accord, rien ne part', async () => {
    accord = false;
    expect(await enregistrer(neuf())).toEqual({ ok: false, erreur: '' });
    expect(envois()).toHaveLength(0);
  });
  it('sans personne d’ailleurs : ni question, ni signature, ni `distants`', async () => {
    await enregistrer(neuf({ invitees: lea.email }));
    expect(confirmations).toHaveLength(0);
    const [{ corps }] = envois('POST');
    for (const k of ['uid', 'signature', 'distants']) expect(corps).not.toHaveProperty(k);
  });
  it('identité de signature fermée : refus clair, rien n’est envoyé', async () => {
    const r = await enregistrer(neuf(), { identite: null });
    expect(r.ok).toBe(false); expect(r.erreur).toMatch(/identité de signature/);
    expect(envois()).toHaveLength(0);
  });

  it('une personne en erreur parmi d’autres : la raison est dite, les autres sont invitées', async () => {
    monde.erreurs.set('zoe@serveur-z.test', 'Le serveur serveur-z.test est bloqué.');
    monde.annuaire.set(eve.email, await federe(eve, serveurC, { certificat: await cc.certifierCle(dominique.identite, eve.publicKey) }));
    const form = neuf({ invitees: `${eve.email} zoe@serveur-z.test ${dominique.email}` });
    const p = await D.preparerInvites(E.adressesDe(form.invitees));
    expect(p.distants.map((d) => d.email)).toEqual([dominique.email]);
    expect(p.raisons.map((x) => x.email).sort()).toEqual([eve.email, 'zoe@serveur-z.test']);
    expect(await enregistrer(form)).toMatchObject({ ok: true });
    expect(confirmations[0]).toMatch(/bloqué[\s\S]*sans ces personnes/);
    expect(envois('POST')[0].corps.distants.map((d) => d.email)).toEqual([dominique.email]);
    // Refuser garde la saisie et n'enregistre rien.
    accord = false; monde.appels.length = 0;
    expect((await enregistrer(form)).erreur).toMatch(/bloqué/);
    expect(envois()).toHaveLength(0);
  });
  it('clé attestée par un autre serveur que celui de l’adresse, ou clé inutilisable : refusée', async () => {
    const faux = await federe(dominique, serveurC); faux.federe.domaine = 'serveur-c.test';
    monde.annuaire.set(dominique.email, faux);
    expect((await D.preparerInvites([dominique.email])).raisons).toHaveLength(1);
    cases.clear();
    monde.annuaire.set(dominique.email, await federe({ ...dominique, publicKey: 'AAAA' }, serveurB, { v2: false }));
    expect((await D.preparerInvites([dominique.email])).raisons).toHaveLength(1);
  });
  it('une autre personne, bien attestée, glissée à la place de celle demandée : refusée', async () => {
    monde.annuaire.set(dominique.email, await federe(eve, serveurC));
    const r = await D.preparerInvites([dominique.email]);
    expect(r.distants).toEqual([]);
    expect(r.raisons).toHaveLength(1);
  });
  it('un serveur connu sous une autre casse n’est pas un premier contact', async () => {
    expect((await D.preparerInvites([dominique.email])).distants).toHaveLength(1); // sa clé est retenue
    const p = { ...dominique, email: 'dominique@Serveur-B.test' };
    monde.annuaire.set(dominique.email, await federe(p, serveurC));
    const r = await D.preparerInvites([dominique.email]);
    expect(r.distants).toEqual([]);
    expect(r.raisons[0].raison).toMatch(/n'est plus celle/);
  });
  it('serveur éteint : refusé pour une nouvelle personne, accepté pour quelqu’un de déjà invité', async () => {
    monde.annuaire.set(dominique.email, await federe(dominique, serveurB, { injoignable: true }));
    expect((await D.preparerInvites([dominique.email])).raisons[0].raison).toMatch(/ne répond pas/);
    expect((await D.preparerInvites([dominique.email], { dejaInvites: [dominique.email] })).distants).toHaveLength(1);
  });

  it('modifier : l’invité est gardé sans nouvelle question, uid et fuseau d’origine compris', async () => {
    const form = { ...E.formulaireDe(existant()), title: 'Projet, suite' };
    expect(form.invitees).toBe(`${lea.email}, ${dominique.email}`);
    expect(await enregistrer(form)).toMatchObject({ ok: true });
    expect(confirmations).toHaveLength(0);
    const [{ corps }] = envois('PATCH');
    expect(corps).toMatchObject({ uid: UID, fuseau: 'Asia/Tokyo', invitees: [lea.email] });
    expect(corps.distants.map((d) => d.email)).toEqual([dominique.email]);
    expect(await signatureJuste(corps, { debut: '2026-10-19T09:00', fin: '2026-10-19T10:00' })).toBe(true);
  });
  it('un invité jamais accepté sur cet appareil est annoncé avant de lui ouvrir le titre, une fois', async () => {
    cases.clear(); // un second appareil, ou un serveur qui a allongé la liste
    accord = false;
    const form = { ...E.formulaireDe(existant()), title: 'Bis' };
    expect(await enregistrer(form)).toEqual({ ok: false, erreur: '' });
    expect(confirmations[0]).toMatch(/dominique@serveur-b\.test est déjà dans la liste/);
    expect(envois()).toHaveLength(0);
    accord = true;
    await enregistrer(form); await enregistrer(form);
    expect(confirmations).toHaveLength(2);
    expect(D.accordsDe(UID)).toEqual(new Set([dominique.email]));
    expect(D.accordsDe('autre').size).toBe(0);
  });
  it('avertissement de sécurité nouveau sur un invité : demandé une fois, puis plus', async () => {
    monde.annuaire.set(dominique.email, await federe(dominique, serveurB, { cleChangeeLe: '2026-05-01 10:00:00' }));
    const form = { ...E.formulaireDe(existant()), title: 'Bis' };
    await enregistrer(form);
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatch(/a changé/);
    expect(confirmations[0]).not.toMatch(/transmettra/);
    await enregistrer(form);
    expect(confirmations).toHaveLength(1);
  });
  it('un invité devenu introuvable n’est jamais retiré sans l’avoir dit', async () => {
    monde.annuaire.delete(dominique.email);
    accord = false;
    const r = await enregistrer({ ...E.formulaireDe(existant()), title: 'Bis' });
    expect(r.ok).toBe(false);
    expect(confirmations[0]).toMatch(/déjà invitée/);
    expect(envois()).toHaveLength(0);
  });
  it('retirer tout le monde envoie `distants` vide, signé', async () => {
    await enregistrer({ ...E.formulaireDe(existant()), invitees: lea.email });
    const [{ corps }] = envois('PATCH');
    expect(corps.distants).toEqual([]);
    expect(corps.signature.sig).toBeTruthy();
  });
  it('seul le rappel change : rien à rechiffrer ni à envoyer ailleurs', async () => {
    monde.annuaire.delete(dominique.email);
    expect(await enregistrer({ ...E.formulaireDe(existant()), reminder: 15 })).toMatchObject({ ok: true });
    expect(envois('PATCH')[0].corps).toEqual({ reminderMinutes: 15, isConference: false, roomId: null });
  });

  describe('série', () => {
    const serie = (plus = {}) => existant({ recurrence: 'weekly', recurrenceUntil: '2026-12-31', startsAt: '2026-11-02T09:00', endsAt: '2026-11-02T10:00', occurrenceDate: '2026-11-02', ...plus });
    /** La série telle que Camille l'a signée. */
    const signee = async (plus = {}) => {
      const { chiffre } = await C.sceller({ title: 'Projet', description: '', location: '' }, { moi: moi(), autres: [] });
      const signature = await D.signerEvenement({ uid: UID, debut: '2026-10-19T09:00', fin: '2026-10-19T10:00', fuseau: 'Asia/Tokyo', recurrence: 'weekly', jusqua: '2026-12-31', chiffre }, camille.identite);
      return serie({ chiffre: { v: 1, ct: chiffre.ct, iv: chiffre.iv, cle: chiffre.cles[camille.email] }, signature, ...plus });
    };
    it('l’horaire de base, invisible ici, n’est signé de nouveau sans question que s’il l’était déjà', async () => {
      const modifier = async (ev, plus = {}) => { confirmations = []; monde.appels.length = 0; await enregistrer({ ...E.formulaireDe(ev), scope: 'series', title: 'Bis', ...plus }); return confirmations; };
      expect(await modifier(await signee())).toHaveLength(0);
      expect(await modifier(await signee(), { recurrence: 'daily' })).toHaveLength(0); // ce que la personne change se voit
      accord = false;
      const eveSigne = await signee(); eveSigne.signature = await D.signerEvenement({ uid: UID, debut: '2026-10-19T09:00', fin: '2026-10-19T10:00', fuseau: 'Asia/Tokyo', recurrence: 'weekly', jusqua: '2026-12-31', chiffre: eveSigne.chiffre }, eve.identite);
      for (const ev of [await signee({ seriesStartsAt: '2026-10-19T06:00' }), await signee({ recurrenceUntil: '2027-12-31' }), await signee({ fuseau: 'Europe/Paris' }), await signee({ isException: true }), await signee({ signature: null }), eveSigne]) {
        expect((await modifier(ev))[0]).toMatch(/horaire de base/);
        expect(envois()).toHaveLength(0);
      }
    });
    it('signe l’horaire de base sans l’envoyer, même ouverte depuis une autre occurrence', async () => {
      await enregistrer({ ...E.formulaireDe(serie()), scope: 'series', title: 'Bis' });
      const [{ corps }] = envois('PATCH');
      expect(corps).not.toHaveProperty('startsAt');
      expect(await signatureJuste(corps, { debut: '2026-10-19T09:00', fin: '2026-10-19T10:00', recurrence: 'weekly', jusqua: '2026-12-31' })).toBe(true);
      expect(envois('POST')).toHaveLength(0); // personne de nouveau : les occurrences modifiées gardent leurs clés
    });
    it('une seule occurrence : signée pour son jour, avec les invités de la série', async () => {
      await enregistrer({ ...E.formulaireDe(serie()), date: '2026-11-03', start: '11:00', dateFin: '2026-11-03', end: '12:00', invitees: 'effacé' });
      const [{ chemin, corps }] = envois('POST');
      expect(chemin).toBe('/calendar/7/exception');
      expect(corps).toMatchObject({ date: '2026-11-02', startsAt: '2026-11-03T11:00', endsAt: '2026-11-03T12:00', uid: UID });
      expect(corps.distants.map((d) => d.email)).toEqual([dominique.email]);
      expect(await signatureJuste(corps, { date: '2026-11-02', debut: '2026-11-03T11:00', fin: '2026-11-03T12:00' })).toBe(true);
    });
    it('un événement simple qui devient une série garde l’horaire saisi', async () => {
      await enregistrer({ ...E.formulaireDe(existant()), recurrence: 'daily', start: '08:00' });
      const [{ corps }] = envois('PATCH');
      expect(corps).toMatchObject({ startsAt: '2026-10-19T08:00', recurrence: 'daily' });
      expect(await signatureJuste(corps, { debut: '2026-10-19T08:00', fin: '2026-10-19T10:00', recurrence: 'daily' })).toBe(true);
    });
    it('un nouvel invité reçoit aussi les occurrences déjà modifiées, sans que les autres les perdent', async () => {
      const base = await signee();
      const { chiffre } = await C.sceller({ title: 'Déplacée', description: '', location: 'Quai 2' }, { moi: moi(), autres: [] });
      const exception = serie({ isException: true, occurrenceDate: '2026-11-09', startsAt: '2026-11-10T14:00', endsAt: '2026-11-10T15:00', color: '#0d9488', chiffre: { v: 1, ct: chiffre.ct, iv: chiffre.iv, cle: chiffre.cles[camille.email] } });
      const repondre = monde.repondre;
      monde.repondre = (m, chemin, corps) => (chemin.includes('?from=') ? { events: [base, exception, { ...exception, id: 8 }] } : repondre(m, chemin, corps));
      const r = await enregistrer({ ...E.formulaireDe(base), scope: 'series', invitees: `${lea.email}, ${dominique.email}, ${eve.email}` });
      expect(r).toEqual({ ok: true, avis: '' });
      expect(confirmations).toHaveLength(1);
      expect(confirmations[0]).toMatch(/serveur-c\.test/);
      expect(confirmations[0]).not.toMatch(/serveur-b\.test/);
      expect(envois().map((a) => a.m)).toEqual(['PATCH', 'POST']);
      const { corps } = envois('POST')[0];
      expect(corps).toMatchObject({ date: '2026-11-09', startsAt: '2026-11-10T14:00', endsAt: '2026-11-10T15:00', color: '#0d9488' });
      for (const p of [dominique, eve]) {
        const cle = corps.distants.find((d) => d.email === p.email).cle;
        expect(await C.ouvrir({ ...corps.chiffre, cle }, p.privee)).toMatchObject({ title: 'Déplacée', location: 'Quai 2' });
      }
      expect((await C.ouvrir({ ...corps.chiffre, cle: corps.chiffre.cles[lea.email] }, lea.privee)).title).toBe('Déplacée');
      expect(await signatureJuste(corps, { date: '2026-11-09', debut: '2026-11-10T14:00', fin: '2026-11-10T15:00' })).toBe(true);
    });
    it('« toute la série » depuis une occurrence modifiée : le contenu de la série, pas celui de l’occurrence', async () => {
      const sc = async (title) => { const { chiffre } = await C.sceller({ title, description: '', location: '' }, { moi: moi(), autres: [] }); return { v: 1, ct: chiffre.ct, iv: chiffre.iv, cle: chiffre.cles[camille.email] }; };
      const brute = serie({ isException: true, occurrenceDate: '2026-11-09', color: '#0d9488', chiffre: await sc('Une seule fois'), serie: { title: '', description: '', location: '', color: '#db2777', chiffre: await sc('Chaque semaine') } });
      const [ev] = await D.ouvrirAgenda([brute], camille.privee);
      const f = E.formulaireDe(ev);
      expect(f.title).toBe('Une seule fois');
      const s = await E.changerPortee(f, 'series', camille.privee);
      expect(s).toMatchObject({ scope: 'series', title: 'Chaque semaine', color: '#db2777' });
      expect(await E.changerPortee(s, 'occurrence', camille.privee)).toMatchObject({ scope: 'occurrence', title: 'Une seule fois', color: '#0d9488' });
      expect((await E.changerPortee({ ...f, title: 'Tapé' }, 'series', camille.privee)).title).toBe('Tapé');
      // Un serveur plus ancien ne donne pas le contenu de la série : rien ne change.
      expect((await E.changerPortee(E.formulaireDe({ ...ev, serie: undefined }), 'series', camille.privee)).title).toBe('Une seule fois');
    });
    it('les plages demandées couvrent toute la série, sans dépasser 500 occurrences', () => {
      const jours = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
      for (const [recurrence, pas] of [['daily', 1], ['weekly', 7], ['monthly', 28]]) {
        const p = E.plagesDeSerie({ debut: '2024-01-01T09:00', recurrence, jusqua: '2029-01-01' });
        expect(p[0][0] < '2024-01-01' && p.at(-1)[1] > '2029-01-01').toBe(true);
        p.forEach(([a, b], i) => { expect(jours(a, b) / pas).toBeLessThan(500); if (i) expect(a < p[i - 1][1]).toBe(true); });
      }
    });
  });

  it('refus du serveur pour une personne : dit, puis enregistré sans elle si on l’accepte', async () => {
    let refuse = true;
    monde.repondre = (m, chemin, corps) => {
      if (refuse && corps.distants.some((d) => d.email === dominique.email)) throw erreur(409, { code: 'distant_ancien', domaine: 'serveur-b.test', adresse: dominique.email });
      return { event: { distants: corps.distants } };
    };
    const form = neuf({ invitees: `${dominique.email}, ${eve.email}` });
    expect(await enregistrer(form)).toMatchObject({ ok: true });
    expect(confirmations.at(-1)).toMatch(/serveur-b\.test n’est pas à jour[\s\S]*sans cette personne/);
    expect(envois('POST').at(-1).corps.distants.map((d) => d.email)).toEqual([eve.email]);
    // Refuser : la phrase reste, rien de plus n'est envoyé.
    const r = await enregistrer(form, { confirmer: (t) => /transmettra/.test(t) });
    expect(r).toMatchObject({ ok: false, erreur: expect.stringMatching(/pas à jour/) });
    refuse = false;
  });
  it('chaque refus propre aux invitations a sa phrase ; une salle prise reste une erreur ordinaire', async () => {
    for (const code of ['distant_ancien', 'distant_injoignable', 'distant_inconnu', 'sans_adresse', 'horaire_invalide', 'distants_requis', 'signature_invalide', 'chiffre_requis']) {
      const x = D.refusDistant(erreur(400, { code, adresse: dominique.email, domaine: 'serveur-b.test' }));
      expect(x.raison.length, code).toBeGreaterThan(20);
      expect(x.raison).not.toMatch(/[{}]|distant_/);
    }
    monde.repondre = () => { throw erreur(409, { error: 'Salle déjà réservée', conflict: { title: 'Occupé' } }); };
    await expect(enregistrer(neuf())).rejects.toMatchObject({ status: 409 });
  });

  it('serveur plus ancien : l’avertir avant s’il est connu, après sinon ; un `nonInvites` est dit', async () => {
    const r = await enregistrer(neuf(), { serveurAncien: true });
    expect(r.ok).toBe(true);
    expect(confirmations[0]).toMatch(/doit être mis à jour/);
    expect(envois('POST')[0].corps).not.toHaveProperty('distants');
    monde.repondre = () => ({ event: { id: 7 } });
    expect((await enregistrer(neuf())).avis).toMatch(/aucune invitation n’est partie pour dominique/);
    monde.repondre = () => ({ event: { id: 7, distants: [] }, nonInvites: ['paul@serveur-b.test'] });
    const s = await enregistrer(neuf({ invitees: 'paul@serveur-b.test' }));
    expect(s.avis).toMatch(/introuvable/);
    expect(s.avis).not.toMatch(/clé de chiffrement/);
  });
  it('un événement d’un agenda extérieur reste en clair et ne part pas ailleurs', async () => {
    await enregistrer(neuf({ id: 9, origine: 'google', source: existant({ origine: 'google', distants: [] }) }));
    expect(envois('PATCH')[0].corps).toMatchObject({ title: 'Projet', invitees: [lea.email, dominique.email] });
    expect(envois('PATCH')[0].corps).not.toHaveProperty('distants');
  });
});
