// L'écran Agenda, sans React : sur quels jours paraît un événement, ce que le formulaire change ou
// laisse intact, ce qui part au serveur, et ce qui se dit quand il ne répond pas
// (client/src/agenda-jours.js, agenda-lire.js, agenda-enregistrer.js).
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const cases = new Map();
vi.stubGlobal('localStorage', { getItem: (k) => cases.get(k) ?? null, setItem: (k, v) => { cases.set(k, String(v)); }, removeItem: (k) => { cases.delete(k); } });
const monde = { annuaire: [], appels: [], repondre: null };
const appel = (m) => async (chemin, corps) => {
  if (chemin.startsWith('/users/recipients')) return { recipients: structuredClone(monde.annuaire.filter((p) => decodeURIComponent(chemin).includes(p.email))) };
  monde.appels.push({ m, chemin, corps });
  return monde.repondre(m, chemin, corps);
};
vi.mock('../../client/src/api.js', () => ({ api: { get: appel('GET'), post: appel('POST'), patch: appel('PATCH'), del: appel('DELETE') } }));

const cc = await import('../../client/src/crypto.js');
const C = await import('../../client/src/agenda-chiffre.js');
const D = await import('../../client/src/agenda-distant.js');
const E = await import('../../client/src/agenda-enregistrer.js');
const J = await import('../../client/src/agenda-jours.js');
const L = await import('../../client/src/agenda-lire.js');

const personne = async (email) => {
  const kp = await cc.generateKeyPair();
  const identite = await cc.creerIdentiteSignature(kp.privateKey);
  const publicKey = await cc.exportPublicKey(kp);
  return { email, publicKey, privee: kp.privateKey, identite, certificat: await cc.certifierCle(identite, publicKey) };
};
let camille; let lea; let dominique; let serveurB;
beforeAll(async () => {
  [camille, lea, dominique, serveurB] = await Promise.all(['camille@serveur-a.test', 'lea@serveur-a.test', 'dominique@serveur-b.test', 's@x.test'].map(personne));
});
beforeEach(() => { cases.clear(); D.oublierAttestations(); Object.assign(monde, { annuaire: [], appels: [], repondre: () => ({ event: { id: 7, distants: [] } }) }); });

const local = (p) => ({ email: p.email, publicKey: p.publicKey });
async function federe(p) {
  const enr = { adresse: p.email, cle: p.publicKey, date: '2026-01-01T00:00:00Z' };
  const cle = serveurB.identite;
  return {
    email: p.email, publicKey: p.publicKey, federe: {
      domaine: p.email.split('@')[1], nom: '', serveur: { cle: cle.publicKey }, enregistrement: {
        ...enr, signature: await cc.signerTexte(cle, ['comet-cle-v1', enr.adresse, enr.cle, enr.date].join('\n')), cleSignature: p.identite.publicKey, certificat: p.certificat,
        signature2: await cc.signerTexte(cle, ['comet-cle-v2', enr.adresse, enr.cle, p.identite.publicKey, enr.date].join('\n')),
      },
    },
  };
}
const enregistrer = (form) => E.enregistrer(form, { moi: { email: camille.email, publicKey: camille.publicKey }, identite: camille.identite, privateKey: camille.privee });
const ev = (startsAt, endsAt, plus = {}) => ({ id: 7, title: 'Salon', isOwner: true, startsAt, endsAt, color: '#4f46e5', invitees: [], distants: [], recurrence: null, recurrenceUntil: null, ...plus });
const ouvrirForm = (startsAt, endsAt, plus) => E.formulaireDe(ev(startsAt, endsAt, plus));
const corps = () => monde.appels.at(-1)?.corps;

describe('sur quels jours paraît un événement', () => {
  const jours = (startsAt, endsAt, plus) => Object.keys(J.parJour([ev(startsAt, endsAt, plus)], '2026-08-31', '2026-10-11')).sort();
  it('chaque jour couvert ; une fin à minuit pile ne compte pas', () => {
    expect(jours('2026-09-10T22:00', '2026-09-12T06:00')).toEqual(['2026-09-10', '2026-09-11', '2026-09-12']);
    expect(jours('2026-09-10T22:00', '2026-09-12T00:00')).toEqual(['2026-09-10', '2026-09-11']);
    expect(jours('2026-09-10T22:00', '2026-09-11T00:00')).toEqual(['2026-09-10']);
    expect(jours('2026-09-10T00:00', '2026-09-10T00:00')).toEqual(['2026-09-10']);
    expect(jours('2026-09-10T09:00', '2026-09-10T10:00')).toEqual(['2026-09-10']);
  });
  it('journée entière : le dernier jour est compris, écrit en date ou répété à minuit par le serveur', () => {
    expect(jours('2026-09-10', '2026-09-12', { allDay: true })).toEqual(['2026-09-10', '2026-09-11', '2026-09-12']);
    expect(jours('2026-09-10T00:00', '2026-09-12T00:00', { allDay: true })).toEqual(['2026-09-10', '2026-09-11', '2026-09-12']);
    expect(jours('2026-09-10', '2026-09-10', { allDay: true })).toEqual(['2026-09-10']);
  });
  it('seulement les jours affichés, même commencé avant ou sans fin raisonnable', () => {
    expect(jours('2026-08-01T09:00', '2026-09-01T09:00')).toEqual(['2026-08-31', '2026-09-01']);
    expect(jours('2026-10-10T09:00', '9999-12-31T09:00')).toEqual(['2026-10-10', '2026-10-11']);
    expect(jours('2026-09-10T09:00', '2026-09-08T09:00')).toEqual(['2026-09-10']); // ancien événement mal formé
  });
  it('ce qui dure depuis la veille vient d’abord, et se reconnaît', () => {
    const jour = J.parJour([ev('2026-09-11T08:00', '2026-09-11T09:00', { id: 1 }), ev('2026-09-10T22:00', '2026-09-11T10:00', { id: 2 })], '2026-09-01', '2026-09-30')['2026-09-11'];
    expect(jour.map((x) => [x.ev.id, x.suite])).toEqual([[2, true], [1, false]]);
    expect(jour.map(J.reperes)).toEqual(['→ ', '08:00 ']);
    expect(J.reperes({ ev: ev('2026-09-10', '2026-09-10', { allDay: true }), suite: false })).toBe('');
  });
  it('en toutes lettres : le jour de fin est dit', () => {
    expect(J.quand(ev('2026-09-10T22:00', '2026-09-12T06:00'))).toMatch(/10 .*22:00 – .*12 .*06:00/);
    expect(J.quand(ev('2026-09-10', '2026-09-12', { allDay: true }))).toMatch(/10 .*12 .*toute la journée/);
  });
});

describe('le formulaire', () => {
  const h = (f) => [f.date, f.start, f.dateFin, f.end];
  it('déplacer le début garde la durée, d’un jour à l’autre compris', () => {
    const f = ouvrirForm('2026-09-10T22:00', '2026-09-12T06:00');
    expect(h(f)).toEqual(['2026-09-10', '22:00', '2026-09-12', '06:00']);
    expect(h(J.changerDebut(f, { date: '2026-09-30' }))).toEqual(['2026-09-30', '22:00', '2026-10-02', '06:00']);
    expect(h(J.changerDebut(f, { start: '16:30' }))).toEqual(['2026-09-10', '16:30', '2026-09-12', '00:30']);
    expect(h(J.changerDebut(ouvrirForm('2026-09-10T09:00', '2026-09-10T10:00'), { start: '23:30' }))).toEqual(['2026-09-10', '23:30', '2026-09-11', '00:30']);
    expect(h(J.changerDebut(ouvrirForm('2026-09-10', '2026-09-12', { allDay: true }), { date: '2026-09-20' }))).toEqual(['2026-09-20', '', '2026-09-22', '']);
  });
  it('un champ vidé puis retapé ne perd pas la durée ; une fin choisie entre-temps reste', () => {
    let f = J.changerDebut(ouvrirForm('2026-09-10T22:00', '2026-09-12T06:00'), { date: '' });
    f = J.changerDebut(f, { date: '0002-09-15' }); // l'année en cours de frappe
    expect(h(J.changerDebut(f, { date: '2026-09-15' }))).toEqual(['2026-09-15', '22:00', '2026-09-17', '06:00']);
    f = J.changerDebut(ouvrirForm('2026-09-10T09:00', '2026-09-10T10:00'), { start: '' });
    f = J.changerFin(f, { end: '18:00' });
    expect(h(J.changerDebut(f, { start: '08:00' }))).toEqual(['2026-09-10', '08:00', '2026-09-10', '18:00']);
  });
  it('la fin saisie d’abord, le début ensuite : la fin ne recule pas avec lui', () => {
    const f = J.changerFin(ouvrirForm('2026-09-10T09:00', '2026-09-10T10:00'), { end: '08:00' });
    expect(h(J.changerDebut(f, { start: '07:00' }))).toEqual(['2026-09-10', '07:00', '2026-09-10', '08:00']);
  });

  it('changer le titre d’un événement de plusieurs jours ne touche pas à son horaire', async () => {
    for (const x of [ev('2026-09-10T22:00', '2026-09-12T06:00'), ev('2026-09-10', '2026-09-12', { allDay: true, origine: 'google' }), ev('2026-09-10T08:00:00.000Z', '2026-09-10T09:00:00.000Z', { origine: 'google' })]) {
      expect(await enregistrer({ ...E.formulaireDe(x), title: 'Bis' })).toMatchObject({ ok: true });
      expect(corps()).not.toHaveProperty('startsAt');
      expect(corps()).not.toHaveProperty('endsAt');
    }
  });
  it('l’horaire changé part en entier, avec sa date de fin ; une journée entière reste en dates', async () => {
    await enregistrer(J.changerDebut(ouvrirForm('2026-09-10T22:00', '2026-09-12T06:00'), { date: '2026-09-11' }));
    expect(corps()).toMatchObject({ startsAt: '2026-09-11T22:00', endsAt: '2026-09-13T06:00' });
    await enregistrer(J.changerFin(ouvrirForm('2026-09-10', '2026-09-12', { allDay: true }), { dateFin: '2026-09-14' }));
    expect(corps()).toMatchObject({ startsAt: '2026-09-10', endsAt: '2026-09-14' });
  });
  it('une occurrence de plusieurs jours garde sa fin', async () => {
    await enregistrer({ ...ouvrirForm('2026-09-17T22:00', '2026-09-18T06:00', { recurrence: 'weekly', occurrenceDate: '2026-09-17', seriesStartsAt: '2026-09-10T22:00', seriesEndsAt: '2026-09-11T06:00' }), title: 'Bis' });
    expect(corps()).toMatchObject({ date: '2026-09-17', startsAt: '2026-09-17T22:00', endsAt: '2026-09-18T06:00' });
  });

  it('la fin avant le début, ou un horaire incomplet : refusé avec une phrase, rien ne part', async () => {
    const f = ouvrirForm('2026-09-10T09:00', '2026-09-10T10:00');
    for (const [champs, phrase] of [[{ end: '08:00' }, /fin doit suivre/], [{ dateFin: '2026-09-09' }, /fin doit suivre/], [{ end: '' }, /complet/], [{ dateFin: '2026-09-31' }, /complet/]]) {
      for (const form of [{ ...f, ...champs }, { ...f, ...champs, id: null, source: null }]) {
        expect(await enregistrer(form)).toMatchObject({ ok: false, erreur: expect.stringMatching(phrase) });
      }
    }
    expect(monde.appels).toHaveLength(0);
    expect(J.defautHoraire({ ...f, end: '09:00' })).toBe('');
  });
  it('« toute la série » : l’horaire montré n’est pas enregistré, il ne bloque pas', async () => {
    const f = { ...ouvrirForm('2026-09-17T09:00', '2026-09-17T08:00', { recurrence: 'weekly', occurrenceDate: '2026-09-17' }), scope: 'series', title: 'Bis' };
    expect(E.horaireFige(f)).toBe(true);
    expect(E.horaireFige({ ...f, scope: 'occurrence' })).toBe(false);
    expect(E.horaireFige({ ...f, recurrence: '' })).toBe(false);
    expect(await enregistrer(f)).toMatchObject({ ok: true });
    expect(corps()).not.toHaveProperty('startsAt');
  });
});

describe('lieu et description', () => {
  const secret = { title: 'Salon', location: 'Quai 2', description: 'Apporter le badge\net les clés' };
  it('chiffrés avec le titre : invités d’ici et d’ailleurs les lisent, aucun serveur', async () => {
    monde.annuaire = [local(lea), await federe(dominique)];
    const neuf = { id: null, ...secret, date: '2026-09-10', start: '22:00', dateFin: '2026-09-12', end: '06:00', color: '#4f46e5', invitees: `${lea.email}, ${dominique.email}`, uid: D.nouvelUid(), source: null };
    expect(await enregistrer(neuf)).toMatchObject({ ok: true });
    const serie = ouvrirForm('2026-09-17T09:00', '2026-09-17T10:00', { recurrence: 'weekly', occurrenceDate: '2026-09-17', invitees: [{ email: lea.email }] });
    await enregistrer({ ...serie, ...secret });
    await enregistrer({ ...ouvrirForm('2026-09-17T09:00', '2026-09-17T10:00', { invitees: [{ email: lea.email }] }), ...secret });
    expect(monde.appels.map((a) => a.m)).toEqual(['POST', 'POST', 'PATCH']);
    for (const { corps: c } of monde.appels) {
      expect(JSON.stringify(c)).not.toMatch(/Quai|badge|Salon/);
      for (const k of ['title', 'location', 'description']) expect(c).not.toHaveProperty(k);
      expect(await C.ouvrir({ ...c.chiffre, cle: c.chiffre.cles[lea.email] }, lea.privee)).toEqual(secret);
    }
    const c = monde.appels[0].corps;
    expect(await C.ouvrir({ ...c.chiffre, cle: c.distants[0].cle }, dominique.privee)).toEqual(secret);
    // Le texte signé dit la vraie fin, dans la forme que les autres versions vérifient.
    const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${c.chiffre.iv}.${c.chiffre.ct}`)))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const texte = ['crymios-evenement-v1', c.uid, '', '2026-09-10T22:00', '2026-09-12T06:00', '0', c.fuseau, '', '', c.signature.le, h].join('\n');
    expect(await cc.verifierEd25519(camille.identite.publicKey, texte, c.signature.sig)).toBe(true);
  });
  it('un événement d’un agenda extérieur, déjà en clair, les envoie en clair', async () => {
    await enregistrer({ ...ouvrirForm('2026-09-10T09:00', '2026-09-10T10:00', { origine: 'google' }), ...secret });
    expect(corps()).toMatchObject(secret);
    expect(corps()).not.toHaveProperty('chiffre');
  });
  it('une journée entière partagée ailleurs part avec des heures, dernier jour compris', async () => {
    monde.annuaire = [await federe(dominique)];
    await enregistrer({ ...ouvrirForm('2026-09-10', '2026-09-12', { allDay: true }), invitees: dominique.email });
    expect(corps()).toMatchObject({ startsAt: '2026-09-10T00:00', endsAt: '2026-09-12T23:59' });
    expect(J.dernierJour({ startsAt: corps().startsAt, endsAt: corps().endsAt, allDay: true })).toBe('2026-09-12');
  });
});

describe('charger, supprimer', () => {
  const plage = { de: '2026-08-31', a: '2026-10-11' };
  it('une panne se dit, une réponse illisible aussi ; jamais une grille vide sans un mot', async () => {
    monde.repondre = () => { throw new TypeError('Failed to fetch'); };
    expect(await L.lireAgenda(plage, null)).toEqual({ panne: expect.stringMatching(/ne répond pas/) });
    monde.repondre = () => { throw Object.assign(new Error('Erreur 502'), { status: 502 }); };
    expect(await L.lireAgenda(plage, null)).toEqual({ panne: 'Erreur 502' });
    monde.repondre = () => '<html>';
    expect((await L.lireAgenda(plage, null)).panne).toBeTruthy();
    monde.repondre = () => ({ events: [ev('2026-09-10T09:00', '2026-09-10T10:00')] });
    const r = await L.lireAgenda(plage, null);
    expect(r.panne).toBeUndefined();
    expect(r.evenements.map((x) => x.title)).toEqual(['Salon']);
    expect(monde.appels.at(-1).chemin).toBe('/calendar?from=2026-08-31&to=2026-10-11T23:59');
  });
  it('mois jamais lu : ses jours sont inconnus ; mois déjà lu : ce qui s’affiche est daté', () => {
    const panne = { plage: 'sept', raison: 'Erreur 502' };
    expect(L.etatAgenda({ plage: 'sept', lue: null, panne: null })).toEqual({ inconnu: true, attente: true, texte: '' });
    expect(L.etatAgenda({ plage: 'sept', lue: 'août', panne })).toMatchObject({ inconnu: true, attente: false, texte: expect.stringMatching(/jour vide.*Erreur 502/) });
    expect(L.etatAgenda({ plage: 'sept', lue: 'sept', panne })).toMatchObject({ inconnu: false, texte: expect.stringMatching(/dernier chargement.*Erreur 502/) });
    expect(L.etatAgenda({ plage: 'oct', lue: 'sept', panne })).toEqual({ inconnu: true, attente: true, texte: '' });
    expect(L.etatAgenda({ plage: 'sept', lue: 'sept', panne: null })).toEqual({ inconnu: false, attente: false, texte: '' });
  });
  it('ce que le serveur dit d’une suppression arrive à l’écran', async () => {
    monde.repondre = () => ({ ok: true, note: 'Il reviendra.' });
    expect(await L.supprimerEvenement(7)).toBe('Il reviendra.');
    monde.repondre = () => ({ ok: true });
    expect(await L.supprimerEvenement(7)).toBe('');
    expect(monde.appels.at(-1)).toMatchObject({ m: 'DELETE', chemin: '/calendar/7' });
  });
});
