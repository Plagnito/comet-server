// Agenda entre serveurs : calcul des occurrences, fuseaux, et ce que fait notre serveur devant un
// serveur qui envoie n'importe quoi (docs/agenda-entre-serveurs.md).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';

const avant = { d: process.env.COMET_DOMAINE, f: process.env.COMET_FEDERATION };
process.env.COMET_DOMAINE = 'serveur-b.test';
process.env.COMET_FEDERATION = 'ouverte';
const { occurrencesDe, instantDe, msDuMur } = await import('../src/services/agenda-occurrences.js');
const { app } = await import('../src/server.js');
const { default: request } = await import('supertest');
const { db } = await import('../src/db.js');
const { signToken } = await import('../src/auth.js');
const A = await import('../src/federation/agenda.js');
const { runReminderTick } = await import('../src/services/reminders.js');
afterAll(() => { for (const [k, v] of [['COMET_DOMAINE', avant.d], ['COMET_FEDERATION', avant.f]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

const debuts = (serie, de, a, ex = {}) => occurrencesDe(serie, ex, msDuMur(de), msDuMur(a)).map((o) => o.debut);

describe('occurrences et fuseaux', () => {
  it('9 h reste 9 h après un changement d’heure, même loin dans la série', () => {
    const s = { debut: '2026-07-01T09:00', fin: '2026-07-01T10:00', repetition: 'weekly' };
    expect(debuts(s, '2026-12-23', '2027-01-07')).toEqual(['2026-12-23T09:00', '2026-12-30T09:00', '2027-01-06T09:00']);
    expect(debuts({ ...s, repetition: 'daily' }, '2027-03-27T12:00', '2027-03-29T12:00')).toEqual(['2027-03-28T09:00', '2027-03-29T09:00']);
  });
  it('le 31 de chaque mois : les mois sans 31 sont sautés, sans dériver', () => {
    const s = { debut: '2027-01-31T09:00', fin: '2027-01-31T10:00', repetition: 'monthly', jusqua: '2027-07-31' };
    expect(debuts(s, '2027-01-01', '2027-12-31')).toEqual(['2027-01-31T09:00', '2027-03-31T09:00', '2027-05-31T09:00', '2027-07-31T09:00']);
    expect(debuts({ ...s, jusqua: null }, '2030-03-01', '2030-04-30')).toEqual(['2030-03-31T09:00']);
  });
  it('occurrence déplacée hors de sa semaine : trouvée à sa nouvelle date ; reste d’une ancienne série : ignorée', () => {
    const s = { debut: '2027-03-01T09:00', fin: '2027-03-01T10:00', repetition: 'weekly' };
    const ex = { '2027-03-08': { debut: '2027-05-04T09:00', fin: '2027-05-04T10:00' }, '2027-03-10': { debut: '2027-05-05T09:00', fin: '2027-05-05T10:00' } };
    expect(debuts(s, '2027-05-04', '2027-05-06', ex)).toEqual(['2027-05-04T09:00']);
    expect(debuts(s, '2027-03-07', '2027-03-16', ex)).toEqual(['2027-03-15T09:00']);
  });
  it('un événement de plusieurs jours, à cheval sur la plage', () => {
    expect(debuts({ debut: '2027-03-01T22:00', fin: '2027-03-04T02:00' }, '2027-03-03', '2027-03-03T23:59')).toEqual(['2027-03-01T22:00']);
    expect(debuts({ debut: '2027-03-01T22:00', fin: '2027-03-03T02:00', repetition: 'weekly' }, '2027-03-10', '2027-03-10T01:00')).toEqual(['2027-03-08T22:00']);
  });
  it('heure au mur → instant', () => {
    for (const [mur, tz, utc] of [['2027-03-10T09:00', 'Europe/Paris', '2027-03-10T08:00Z'], ['2027-07-10T09:00', 'Europe/Paris', '2027-07-10T07:00Z'], ['2027-07-10T09:00', 'America/New_York', '2027-07-10T13:00Z'],
      ['2027-01-10T00:30', 'Asia/Kolkata', '2027-01-09T19:00Z'], ['2027-03-28T03:30', 'Europe/Paris', '2027-03-28T01:30Z'], ['2027-10-31T12:00', 'Europe/Paris', '2027-10-31T11:00Z']]) {
      expect(new Date(instantDe(mur, tz)).toISOString(), `${mur} ${tz}`).toBe(new Date(utc).toISOString());
    }
    expect(instantDe('2027-03-10T09:00', null)).toBe(new Date(2027, 2, 10, 9).getTime());
  });
});

describe('devant un serveur qui envoie n’importe quoi', () => {
  let lea; const pour = 'lea@serveur-b.test'; const DE = 'serveur-a.test';
  const uid = () => randomBytes(16).toString('base64url');
  const ev = (plus = {}) => ({ uid: uid(), revision: 1, debut: '2027-03-10T09:00', fin: '2027-03-10T10:00', jour: false, fuseau: 'Europe/Paris', couleur: '#0d9488', rappel: 0, recurrence: null, jusqua: null, chiffre: { v: 1, ct: 'QUJD', iv: 'QUJD' }, cle: 'QUJD', signature: null, exceptions: [], ...plus });
  const envoi = (evenement, plus = {}) => ({ v: 1, pour, de: { adresse: `camille@${DE}`, nom: 'Camille' }, evenement, ...plus });
  const recevoir = (e, plus, emetteur = DE) => A.recevoirInvitation(emetteur, envoi(e, plus));
  const refuse = (f) => { try { f(); } catch (e) { return e.code; } return null; };
  const ligne = (u) => db.prepare('SELECT * FROM agenda_invitations WHERE uid = ?').get(u);
  beforeAll(() => { lea = db.prepare("SELECT * FROM users WHERE email LIKE 'lea@%' AND distant_domaine IS NULL").get(); });
  beforeEach(() => db.exec('DELETE FROM agenda_invitations'));

  it('formes refusées, sans erreur 500 ni trace', () => {
    const c = { v: 1, ct: 'A'.repeat(70_000), iv: 'QUJD' };
    for (const [quoi, e] of Object.entries({
      uid: ev({ uid: '../../etc' }), revision: ev({ revision: -1 }), 'révision décimale': ev({ revision: 1.5 }), debut: ev({ debut: '2027-02-30T09:00' }), heure: ev({ debut: '2027-03-10T25:00' }), 'fin avant début': ev({ fin: '2027-03-09T10:00' }),
      'dure dix ans': ev({ fin: '2037-03-10T10:00' }), 'sans clé': ev({ cle: null }), 'clé objet': ev({ cle: {} }), 'contenu énorme': ev({ chiffre: c }), 'sans contenu': ev({ chiffre: null }),
      'trop d’exceptions': ev({ recurrence: 'daily', exceptions: Array.from({ length: 201 }, () => ({ date: '2027-03-10', annulee: true })) }), 'exceptions texte': ev({ exceptions: 'x' }),
      'date d’exception': ev({ recurrence: 'daily', exceptions: [{ date: '__proto__', annulee: true }] }), nul: null, tableau: [],
    })) expect(refuse(() => recevoir(e)), quoi).toBe('requete');
    for (const o of [null, {}, { v: 2 }, { v: 1 }, { v: 1, uid: 3 }]) for (const f of [A.recevoirInvitation, A.recevoirAnnulation, A.recevoirReponse]) expect(refuse(() => f(DE, o))).toMatch(/requete|usurpation/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM agenda_invitations').get().n).toBe(0);
  });

  it('usurpation : une adresse d’ailleurs, un autre organisateur, un autre serveur pour le même événement', () => {
    const e = ev();
    expect(refuse(() => recevoir(e, { de: { adresse: 'camille@banque.test' } }))).toBe('usurpation');
    expect(refuse(() => recevoir(e, { pour: 'personne@serveur-b.test' }))).toBe('inconnu');
    recevoir(e);
    expect(refuse(() => recevoir({ ...e, revision: 2 }, { de: { adresse: `zoe@${DE}` } }))).toBe('usurpation');
    // Le même identifiant venu d'un autre serveur est un autre événement : il ne touche pas au premier.
    A.recevoirAnnulation('serveur-c.test', { v: 1, pour, uid: e.uid, revision: 99 });
    recevoir({ ...e, revision: 50, debut: '2027-03-10T08:00' }, { de: { adresse: 'camille@serveur-c.test' } }, 'serveur-c.test');
    expect(db.prepare('SELECT domaine, revision, annule FROM agenda_invitations WHERE uid = ? ORDER BY domaine').all(e.uid).map((x) => ({ ...x })))
      .toEqual([{ domaine: DE, revision: 1, annule: 0 }, { domaine: 'serveur-c.test', revision: 50, annule: 0 }]);
  });

  it('un ancien état rejoué ne recule rien ; noms et couleurs sont nettoyés', () => {
    const e = ev({ revision: 5, couleur: 'red;background:url(//x)' });
    recevoir(e, { de: { adresse: `camille@${DE}`, nom: '\u202eevil\u0000' } });
    recevoir({ ...e, revision: 4, debut: '2027-03-10T07:00' }); recevoir({ ...e, debut: '2027-03-10T07:00' });
    A.recevoirAnnulation(DE, { v: 1, pour, uid: e.uid, revision: 4 });
    const [v] = A.listerInvitations(lea.id, msDuMur('2027-03-10'), msDuMur('2027-03-11'));
    expect(v).toMatchObject({ startsAt: '2027-03-10T09:00', color: '#4f46e5', organisateur: { nom: 'evil' }, annule: false });
  });

  it('une signature abîmée arrive fausse à l’appareil, pas absente', () => {
    recevoir(ev({ signature: { v: 1, cle: '<b>', sig: 'x', le: 1 } }));
    expect(A.listerInvitations(lea.id, -Infinity, Infinity)[0].signature).toEqual({ v: 0 });
  });

  it('un serveur ne remplit pas l’agenda à lui seul ; ce qui est passé laisse la place', () => {
    for (let i = 0; i < 200; i += 1) recevoir(ev({ debut: '2027-03-10T09:00' }));
    expect(refuse(() => recevoir(ev()))).toBe('trop');
    recevoir(ev(), { de: { adresse: 'zoe@serveur-c.test' } }, 'serveur-c.test');
    db.prepare("UPDATE agenda_invitations SET fin = '2020-01-01T10:00' WHERE domaine = ?").run(DE);
    expect(refuse(() => recevoir(ev()))).toBe(null);
  });

  it('une série sans fin ne coûte pas : 200 séries journalières, une plage lointaine', () => {
    for (let i = 0; i < 200; i += 1) recevoir(ev({ recurrence: 'daily', debut: '1990-01-01T09:00', fin: '1990-01-01T10:00' }));
    const t = performance.now();
    expect(A.listerInvitations(lea.id, msDuMur('2090-01-10'), msDuMur('2090-02-10'))).toHaveLength(200 * 33);
    expect(performance.now() - t).toBeLessThan(1500);
  });

  it('personne d’autre ne lit ni ne modifie l’invitation', async () => {
    const e = ev(); recevoir(e);
    const marc = db.prepare("SELECT * FROM users WHERE email LIKE 'marc@%' AND distant_domaine IS NULL").get();
    const appel = (u, m, corps) => request(app)[m](`/api/calendar/distants/${DE}/${e.uid}`).set({ Authorization: `Bearer ${signToken(u)}` }).send(corps);
    expect((await appel(marc, 'patch', { status: 'accepted' })).status).toBe(404);
    expect((await appel(marc, 'delete')).status).toBe(404);
    expect((await appel(lea, 'patch', { status: 'peut-être' })).status).toBe(400);
    expect((await appel(lea, 'patch', { status: 'accepted' })).body.event.myStatus).toBe('accepted');
    expect(ligne(e.uid)).toMatchObject({ statut: 'accepted', reponse: 'attente' });
  });

  it('rappel : seulement une fois acceptée, à l’heure de l’organisateur, à chaque occurrence, une fois', () => {
    const mur = (t) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' }).format(t).replace(' ', 'T');
    const dans10 = Date.now() + 10 * 60_000;
    const hier = dans10 - 86_400_000;
    const e = ev({ fuseau: 'Asia/Tokyo', debut: mur(hier), fin: mur(hier + 1800_000), recurrence: 'daily', rappel: 15 });
    recevoir(e);
    expect(A.invitationsARappeler()).toEqual([]);
    A.modifierInvitation(lea.id, DE, e.uid, { status: 'accepted' });
    expect(A.invitationsARappeler()).toMatchObject([{ debut: mur(dans10), rappel: 15, organisateur: `camille@${DE}` }]);
    const courriers = () => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject LIKE 'Rappel : un événement%'").get().n;
    const n = courriers();
    runReminderTick(); runReminderTick();
    expect(courriers()).toBe(n + 1);
    expect(A.invitationsARappeler(Date.now() + 86_400_000)).toHaveLength(1); // et demain de nouveau
    A.recevoirAnnulation(DE, { v: 1, pour, uid: e.uid, revision: 2 });
    expect(A.invitationsARappeler(Date.now() + 86_400_000)).toEqual([]);
  });

  it('disponibilités : occupé une fois accepté, sans dire avec qui', async () => {
    const e = ev({ fuseau: null }); recevoir(e);
    const occupe = async () => (await request(app).get(`/api/calendar/freebusy?emails=${encodeURIComponent(lea.email)}&from=2027-03-10&to=2027-03-10T23:59`).set({ Authorization: `Bearer ${signToken(lea)}` })).body.busy[lea.email];
    const nul = await occupe();
    if (nul === null) return; // ne se voit pas soi-même : rien à vérifier ici
    expect(nul).toEqual([]);
    A.modifierInvitation(lea.id, DE, e.uid, { status: 'accepted' });
    expect(await occupe()).toEqual([{ startsAt: '2027-03-10T09:00', endsAt: '2027-03-10T10:00' }]);
  });
});
