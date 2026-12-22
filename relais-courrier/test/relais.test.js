import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { courriel, lancerRelais, personne, relever } from './banc.js';
import { ouvrirMessageRelais } from '../../client/src/relais-courrier.js';

let lea; let paul; let intrus; let relais; let pc;
beforeAll(async () => {
  [lea, paul, intrus] = await Promise.all([personne(), personne(), personne()]);
  relais = await lancerRelais({ CODE_INSTALLATION: lea.code });
  pc = relais.appareil(lea);
  await pc.inscrireAppareil('PC de Léa');
});
afterAll(() => relais?.arreter());

describe('du courrier brut à l’appareil', () => {
  it('le message arrive entier, à l’octet près, avec son enveloppe', async () => {
    const brut = courriel({ objet: 'Été', corps: 'Accents : é à ü, et un œuf.' });
    expect((await relais.livrer({ brut })).status).toBe(200);
    const [m, ...reste] = await relever(pc, lea, { accuser: true });
    expect(reste).toEqual([]);
    expect(m.texte).toBe(brut);
    expect([m.de, m.vers]).toEqual(['zoe@exemple.org', 'lea@acme.test']);
    // « Le domaine reçoit » doit rester vrai une fois tout relevé.
    expect(await pc.etat()).toMatchObject({ enAttente: 0, dernier: expect.any(Number) });
  });

  it('une grosse pièce jointe (8 Mo, plusieurs morceaux) revient intacte', async () => {
    const brut = courriel({ corps: randomBytes(6e6).toString('base64').replace(/.{76}/g, '$&\r\n') });
    expect((await relais.livrer({ brut })).status).toBe(200);
    const [m] = await relever(pc, lea, { accuser: true });
    expect(m.texte === brut).toBe(true);
  });

  it('ce que rend le relais est illisible sans la clé, et n’est pas échangeable entre messages', async () => {
    await relais.livrer({ brut: courriel({ objet: 'SECRET-REPERE' }) });
    await relais.livrer({ brut: courriel({ objet: 'autre' }) });
    const { messages: [a, b] } = await pc.lister();
    const octets = Buffer.from(await pc.telecharger(a.id));
    expect(octets.includes('SECRET-REPERE')).toBe(false);
    expect(JSON.stringify(a)).not.toMatch(/SECRET|exemple\.org|acme/);
    await expect(ouvrirMessageRelais(a, octets, intrus.privee)).rejects.toThrow();
    await expect(ouvrirMessageRelais({ ...a, id: b.id }, octets, lea.privee)).rejects.toThrow();
    await pc.accuser([a.id, b.id]);
  });

  it('un réessai de l’expéditeur ne fait pas de doublon ; sans Message-ID, rien n’est jeté', async () => {
    const id = '<reessai@exemple.org>';
    await relais.livrer({ brut: courriel({ id, recu: 'Received: from a by b; essai 1\r\n' }) });
    await relais.livrer({ brut: courriel({ id, recu: 'Received: from a by b; essai 2\r\n' }) });
    expect(await relever(pc, lea, { accuser: true })).toHaveLength(1);
    await relais.livrer({ brut: courriel({ id }) }); // même après la relève
    expect(await relever(pc, lea)).toHaveLength(0);
  });
});

describe('les appareils', () => {
  it('le relais garde un message tant qu’un des appareils ne l’a pas accusé', async () => {
    const tel = relais.appareil(lea);
    await tel.inscrireAppareil('Téléphone');
    await relais.livrer({ brut: courriel({ objet: 'pour les deux' }) });
    expect(await relever(pc, lea, { accuser: true })).toHaveLength(1);
    expect((await pc.etat()).enAttente).toBe(1);
    expect(await relever(pc, lea)).toHaveLength(0); // pas redonné à celui qui l'a
    expect(await relever(tel, lea, { accuser: true })).toHaveLength(1);
    expect((await pc.etat()).enAttente).toBe(0);

    await relais.livrer({ brut: courriel() });
    await relever(pc, lea, { accuser: true });
    await pc.oublierAppareil(tel.id); // téléphone perdu : on ne l'attend plus
    expect((await pc.etat()).enAttente).toBe(0);
  });

  it('un message que personne n’a copié ne part jamais, même sans aucun appareil', async () => {
    await relais.livrer({ brut: courriel({ objet: 'orphelin' }) });
    await pc.oublierAppareil(pc.id);
    await expect(pc.lister()).rejects.toMatchObject({ raison: 'appareil_inconnu' });
    await pc.inscrireAppareil('PC de Léa');
    expect(await relever(pc, lea, { accuser: true })).toHaveLength(1);
  });
});

describe('qui a le droit', () => {
  it('sans signature, avec une autre identité ou une signature d’ailleurs : refusé', async () => {
    expect((await fetch(`${relais.url}/v1/etat`)).status).toBe(401);
    await expect(relais.appareil(intrus).etat()).rejects.toMatchObject({ statut: 403 });
    let captee;
    const espion = (await import('../../client/src/relais-courrier.js')).relaisCourrier({
      url: relais.url, identite: lea.identite, appareil: pc.id, fetch: (u, o) => { captee = { u, o }; return fetch(u, o); },
    });
    await espion.accuser([]);
    expect((await fetch(captee.u, captee.o)).status).toBe(409); // rejouée
    expect((await fetch(captee.u, { ...captee.o, body: JSON.stringify({ appareil: pc.id, ids: ['x'] }) })).status).toBe(401); // corps changé
    expect((await fetch(new URL('/v1/comptes', relais.url), captee.o)).status).toBe(401); // chemin changé
  });

  it('un PC dont l’heure est fausse relève quand même', async () => {
    const vrai = Date.now;
    const decale = relais.appareil(lea, pc.id);
    try { Date.now = () => vrai() - 3 * 3_600_000; expect((await decale.etat()).proprietaire).toBe(true); } finally { Date.now = vrai; }
  });

  it('plusieurs personnes sur le domaine : chacune son courrier, le propriétaire gère', async () => {
    const { id } = await pc.ajouterCompte(paul.code, 'Paul');
    await pc.donnerAdresse('Paul@acme.test', id);
    const tel = relais.appareil(paul);
    await tel.inscrireAppareil('Téléphone de Paul');
    await relais.livrer({ vers: 'paul+achats@acme.test', brut: courriel({ objet: 'pour Paul' }) });
    expect(await relever(pc, lea)).toHaveLength(0);
    const [m] = (await tel.lister()).messages;
    await expect(pc.telecharger(m.id)).rejects.toMatchObject({ statut: 404 }); // même le propriétaire
    await pc.accuser([m.id]); // n'accuse que le sien
    await expect(pc.retirerCompte(id)).rejects.toMatchObject({ raison: 'courrier_en_attente' });
    expect((await relever(tel, paul, { accuser: true }))[0].texte).toContain('pour Paul');
    await expect(tel.donnerAdresse('lea@acme.test', id)).rejects.toMatchObject({ statut: 403 });
    await pc.retirerCompte(id);
    await expect(tel.etat()).rejects.toMatchObject({ statut: 403 });
  });

  it('sans « toutes les adresses », une adresse inconnue est refusée à l’expéditeur', async () => {
    const moi = (await pc.etat()).comptes.find((c) => c.proprietaire).id;
    await expect(pc.retirerAdresse('*')).rejects.toMatchObject({ raison: 'derniere_adresse' });
    await pc.donnerAdresse('lea@acme.test', moi);
    await pc.retirerAdresse('*');
    const r = await relais.livrer({ vers: 'inconnu@acme.test', brut: courriel() });
    expect([r.status, await r.text()]).toEqual([400, expect.stringContaining('Adresse inconnue')]);
    expect((await relais.livrer({ brut: courriel() })).status).toBe(200);
    expect(await relever(pc, lea, { accuser: true })).toHaveLength(1);
  });
});

it('le code du relais ne nomme aucun serveur Crymios', () => {
  const src = new URL('../src/', import.meta.url);
  for (const f of readdirSync(src)) expect(readFileSync(new URL(f, src), 'utf8')).not.toMatch(/https?:\/\//);
});
