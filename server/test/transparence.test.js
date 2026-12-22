// Journal de transparence des clés (chantier C2, docs/transparence-cles.md) : l'arbre de
// Merkle, le journal tenu par le serveur, et les trois contrôles faits par l'appareil.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';
import { verifier } from '../src/federation/signature.js';
import { signerAvecIdentite, identite } from '../src/federation/identite.js';
import { sign as signerNode } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../../client/src/transparence.js';
import { suivreTete, verifierDestinatairesJournal, surveillerMesCles, comparerTeteRecue, teteAPartager } from '../../client/src/transparence-client.js';
import { memeCleRsa, clePubliqueDe } from '../../client/src/crypto.js';

const cleRsa = () => generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const cleEd = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const pub = (p) => p.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const LE = '2026-12-10T12:00:00.000Z';
/** Une tête signée par le serveur de ce test (comme il le ferait pour mentir). */
const signee = (t) => { const x = { taille: t.taille, racine: t.racine, le: t.le || LE }; return { ...x, signature: signerAvecIdentite(M.texteTete(x)), cleServeur: identite().clePublique }; };
/** Une tête signée par une autre paire Ed25519. */
const signeePar = (paire, t) => { const x = { taille: t.taille, racine: t.racine, le: t.le || LE }; return { ...x, signature: signerNode(null, Buffer.from(M.texteTete(x)), paire.privateKey).toString('base64'), cleServeur: pub(paire) }; };

function compte(prefixe, { sign = true, ...autres } = {}) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const pk = cleRsa();
  const sk = sign ? cleEd() : null;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key, sign_public_key) VALUES (?, ?, ?, ?, 'env', ?)")
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!'), pk, sk).lastInsertRowid);
  for (const [col, v] of Object.entries(autres)) db.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).run(v, id);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, pk, sk, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const memoire = () => { let v = null; return { lire: () => v, ecrire: (t) => { v = t; } }; };
const via = (u) => ({
  obtenirPreuve: async (email) => {
    const r = await request(app).get(`/api/transparence/preuve?email=${encodeURIComponent(email)}`).set(auth(u));
    if (r.status !== 200) throw new Error(String(r.status));
    return r.body;
  },
  obtenirCoherence: async (de, a) => (await request(app).get(`/api/transparence/coherence?de=${de}&a=${a}`)).body.preuve,
});

describe('arbre de Merkle (RFC 9162)', () => {
  it('chaque preuve d’inclusion et de cohérence se vérifie, et rien d’autre', async () => {
    const tout = [];
    for (let i = 0; i < 17; i++) tout.push(await M.hacheFeuille(`feuille ${i}`));
    for (let n = 1; n <= tout.length; n++) {
      const f = tout.slice(0, n);
      const r = await M.racine(f);
      for (let i = 0; i < n; i++) {
        const chemin = await M.preuveInclusion(i, f);
        expect(await M.verifierInclusion({ index: i, taille: n, feuille: f[i], chemin, racine: r })).toBe(true);
        expect(await M.verifierInclusion({ index: i, taille: n, feuille: f[(i + 1) % n === i ? 0 : (i + 1) % n], chemin, racine: r })).toBe(n === 1);
      }
      for (let m = 0; m <= n; m++) {
        const preuve = await M.preuveCoherence(m, f);
        const ancienne = await M.racine(f.slice(0, m));
        expect(await M.verifierCoherence({ ancienneTaille: m, nouvelleTaille: n, ancienneRacine: ancienne, nouvelleRacine: r, preuve })).toBe(true);
        if (m > 0 && m < n) {
          // Un passé réécrit : la feuille 0 change, la nouvelle racine aussi.
          const faux = [await M.hacheFeuille('réécrite'), ...f.slice(1)];
          expect(await M.verifierCoherence({ ancienneTaille: m, nouvelleTaille: n, ancienneRacine: ancienne, nouvelleRacine: await M.racine(faux), preuve: await M.preuveCoherence(m, faux) })).toBe(false);
        }
      }
    }
  });

  it('l’arbre vide a la racine de la chaîne vide', async () => {
    expect(await M.racine([])).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('le journal du serveur', () => {
  it('journalise chaque compte local, signe sa tête et prouve l’entrée', async () => {
    const lea = compte('lea');
    const t = (await request(app).get('/api/transparence/tete')).body;
    expect(t.taille).toBeGreaterThan(0);
    expect(verifier(t.cleServeur, M.texteTete(t), t.signature)).toBe(true);
    const r = await request(app).get(`/api/transparence/preuve?email=${encodeURIComponent(lea.email)}`).set(auth(lea));
    expect(r.status).toBe(200);
    const f = M.lireFeuille(r.body.entree.contenu);
    expect(f.adresse).toBe(await M.empreinteAdresse(lea.email));
    expect(f.rsa).toBe(await M.empreinteCle(lea.pk));
    expect(f.sign).toBe(await M.empreinteCle(lea.sk));
    expect(await M.verifierInclusion({ index: r.body.entree.index, taille: r.body.tete.taille, feuille: await M.hacheFeuille(r.body.entree.contenu), chemin: r.body.entree.chemin, racine: r.body.tete.racine })).toBe(true);
    // Les feuilles publiques ne portent aucune adresse en clair.
    const tout = (await request(app).get('/api/transparence/entrees?debut=0')).body.entrees.map((e) => e.contenu).join('\n');
    expect(tout).not.toContain(lea.email);
  });

  it('un changement de clé ajoute une feuille, et la nouvelle tête prolonge l’ancienne', async () => {
    const tom = compte('tom');
    const avant = (await request(app).get('/api/transparence/tete')).body;
    const nouvelle = cleRsa();
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(nouvelle, tom.id);
    const apres = (await request(app).get('/api/transparence/tete')).body;
    expect(apres.taille).toBe(avant.taille + 1);
    const { preuve } = (await request(app).get(`/api/transparence/coherence?de=${avant.taille}&a=${apres.taille}`)).body;
    expect(await M.verifierCoherence({ ancienneTaille: avant.taille, nouvelleTaille: apres.taille, ancienneRacine: avant.racine, nouvelleRacine: apres.racine, preuve })).toBe(true);
    const moi = (await request(app).get('/api/transparence/moi').set(auth(tom))).body;
    expect(moi.entrees.map((e) => M.lireFeuille(e.contenu).rsa)).toEqual([await M.empreinteCle(tom.pk), await M.empreinteCle(nouvelle)]);
    // Une modification sans effet sur les clés n'ajoute rien.
    db.prepare("UPDATE users SET display_name = 'Tom' WHERE id = ?").run(tom.id);
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(nouvelle, tom.id);
    expect((await request(app).get('/api/transparence/tete')).body.taille).toBe(apres.taille);
  });

  it('ni les comptes système ni les contacts d’autres serveurs ne sont journalisés', async () => {
    const sys = compte('systeme', { is_system: 1 });
    const loin = compte('loin', { distant_domaine: 'ailleurs.example' });
    const lea = compte('lea2');
    for (const c of [sys, loin]) {
      const r = await request(app).get(`/api/transparence/preuve?email=${encodeURIComponent(c.email)}`).set(auth(lea));
      expect(r.body.entree).toBe(null);
    }
  });

  it('un alias prouve la feuille de son titulaire sans le nommer', async () => {
    const lea = compte('lea3');
    const alias = `alias-${randomUUID().slice(0, 8)}@comet.mail`;
    db.prepare('INSERT INTO aliases (owner_id, alias_email) VALUES (?, ?)').run(lea.id, alias);
    const r = await request(app).get(`/api/transparence/preuve?email=${encodeURIComponent(alias)}`).set(auth(lea));
    expect(r.body.alias).toBe(true);
    expect(M.lireFeuille(r.body.entree.contenu).rsa).toBe(await M.empreinteCle(lea.pk));
    expect(JSON.stringify(r.body)).not.toContain(lea.email);
  });

  it('refuse les tailles hors du journal, et la preuve exige un compte', async () => {
    const t = (await request(app).get('/api/transparence/tete')).body;
    expect((await request(app).get(`/api/transparence/coherence?de=${t.taille + 1}&a=${t.taille + 2}`)).status).toBe(400);
    expect((await request(app).get('/api/transparence/coherence?de=3&a=2')).status).toBe(400);
    expect((await request(app).get('/api/transparence/preuve?email=x@comet.mail')).status).toBe(401);
  });
});

describe('ce que vérifie l’appareil avant d’envoyer', () => {
  it('la bonne clé passe ; une clé substituée ou hors journal bloque', async () => {
    const lea = compte('lea4'); const tom = compte('tom4');
    const mem = memoire();
    const bon = await verifierDestinatairesJournal([{ email: tom.email, publicKey: tom.pk, signPublicKey: tom.sk }], { ...via(lea), memoire: mem });
    expect(bon).toEqual({ erreurs: [], confirmations: [], nonVerifies: [], preuves: [] });
    const substituee = await verifierDestinatairesJournal([{ email: tom.email, publicKey: cleRsa(), signPublicKey: tom.sk }], { ...via(lea), memoire: mem });
    expect(substituee.erreurs.join()).toMatch(/pas celle de son journal/);
    const horsJournal = await verifierDestinatairesJournal([{ email: `inconnu-${randomUUID().slice(0, 6)}@comet.mail`, publicKey: cleRsa() }], { ...via(lea), memoire: mem });
    // Lot 2 : sur un serveur qui tient un journal, une clé absente du journal bloque.
    expect(horsJournal.erreurs.join()).toMatch(/n’apparaît pas dans son journal public. Envoi bloqué/);
    expect(horsJournal.confirmations).toEqual([]);
    // L'entrée d'une AUTRE adresse, présentée comme celle de Tom : bloqué.
    const autre = await verifierDestinatairesJournal([{ email: tom.email, publicKey: lea.pk }], {
      ...via(lea), memoire: mem, obtenirPreuve: async () => via(lea).obtenirPreuve(lea.email),
    });
    expect(autre.erreurs.join()).toMatch(/autre adresse/);
    // Un correspondant d'un autre serveur n'est pas contrôlé ici (son attestation l'est).
    expect((await verifierDestinatairesJournal([{ email: 'x@ailleurs.example', publicKey: 'k', federe: {} }], { ...via(lea), memoire: mem })).nonVerifies).toEqual([]);
  });

  it('un serveur sans journal (404) ou injoignable ne bloque pas : le contrôle le dit', async () => {
    const r = await verifierDestinatairesJournal([{ email: 'a@comet.mail', publicKey: 'k' }], {
      obtenirPreuve: async () => { throw new Error('404'); }, obtenirCoherence: async () => [], memoire: memoire(),
    });
    expect(r).toEqual({ erreurs: [], confirmations: [], nonVerifies: ['a@comet.mail'], preuves: [] });
  });

  it('une preuve d’inclusion fausse bloque', async () => {
    const lea = compte('lea5'); const tom = compte('tom5');
    const r = await verifierDestinatairesJournal([{ email: tom.email, publicKey: tom.pk }], {
      ...via(lea), memoire: memoire(),
      obtenirPreuve: async (e) => { const p = await via(lea).obtenirPreuve(e); p.entree.chemin = p.entree.chemin.map(() => '00'.repeat(32)); if (!p.entree.chemin.length) p.entree.index += 1; return p; },
    });
    expect(r.erreurs.join()).toMatch(/preuve que cette clé figure au journal est fausse/);
  });
});

describe('suivi de la tête', () => {
  it('accepte une tête qui prolonge, refuse un journal rétréci ou réécrit', async () => {
    const mem = memoire();
    const obtenirCoherence = via(null).obtenirCoherence;
    const t1 = (await request(app).get('/api/transparence/tete')).body;
    expect(await suivreTete(t1, { obtenirCoherence, memoire: mem })).toEqual({ ok: true });
    compte('pousse');
    const t2 = (await request(app).get('/api/transparence/tete')).body;
    expect((await suivreTete(t2, { obtenirCoherence, memoire: mem })).ok).toBe(true);
    expect(mem.lire().taille).toBe(t2.taille);
    // Les têtes truquées sont SIGNÉES par le serveur : c'est ce qu'il ferait pour mentir.
    const retreci = await suivreTete(signee({ ...t2, taille: t2.taille - 1 }), { obtenirCoherence, memoire: mem });
    expect(retreci.alerte).toMatch(/rétréci/);
    expect(retreci.preuve.tetes.map((t) => t.taille)).toEqual([t2.taille, t2.taille - 1]); // deux têtes signées : la preuve
    expect((await suivreTete(signee({ ...t2, racine: 'ab'.repeat(32) }), { obtenirCoherence, memoire: mem })).alerte).toMatch(/réécrit/);
    // Une tête plus grande dont la racine ne prolonge pas l'ancienne.
    compte('pousse2');
    const t3 = (await request(app).get('/api/transparence/tete')).body;
    expect((await suivreTete(signee({ ...t3, racine: 'cd'.repeat(32) }), { obtenirCoherence, memoire: mem })).alerte).toMatch(/ne prolonge pas/);
    expect(mem.lire().taille).toBe(t2.taille); // la référence n'a pas bougé
  });

  it('lot 2 : une tête sans signature valable, ou signée par une autre clé, est refusée', async () => {
    const obtenirCoherence = via(null).obtenirCoherence;
    const t = (await request(app).get('/api/transparence/tete')).body;
    expect(t.signature && t.cleServeur).toBeTruthy();
    expect(Array.isArray(t.rotations)).toBe(true);
    expect((await suivreTete({ ...t, signature: null }, { obtenirCoherence, memoire: memoire() })).alerte).toMatch(/sans signature valable/);
    expect((await suivreTete({ ...t, taille: t.taille + 1 }, { obtenirCoherence, memoire: memoire() })).alerte).toMatch(/sans signature valable/);
    // Un autre serveur (ou quelqu'un qui se fait passer pour lui) signe une tête : sa clé n'est pas celle retenue.
    const mem = memoire();
    await suivreTete(t, { obtenirCoherence, memoire: mem });
    const intrus = generateKeyPairSync('ed25519');
    const autre = signeePar(intrus, { ...t });
    expect((await suivreTete(autre, { obtenirCoherence, memoire: mem })).alerte).toMatch(/sans rotation signée/);
    expect(mem.lire().cleServeur).toBe(t.cleServeur);
  });

  it('lot 2 : un changement de clé passe par une chaîne de rotations signées', async () => {
    const domaine = 'serveur-essai.example';
    const v1 = generateKeyPairSync('ed25519'); const v2 = generateKeyPairSync('ed25519');
    const rotation = { ancienne: pub(v1), nouvelle: pub(v2), date: new Date().toISOString() };
    rotation.signature = signerNode(null, Buffer.from(['comet-rotation-v1', domaine, rotation.nouvelle, rotation.date].join('\n')), v1.privateKey).toString('base64');
    const racine0 = await M.racine([]);
    const mem = memoire();
    const coherence = async () => [];
    expect((await suivreTete(signeePar(v1, { taille: 0, racine: racine0 }), { obtenirCoherence: coherence, memoire: mem })).ok).toBe(true);
    const apres = { ...signeePar(v2, { taille: 0, racine: racine0 }), domaine, rotations: [rotation] };
    expect((await suivreTete(apres, { obtenirCoherence: coherence, memoire: mem })).ok).toBe(true);
    expect(mem.lire().cleServeur).toBe(pub(v2));
    // La même rotation pour un AUTRE domaine ne vaut rien.
    const mem2 = memoire();
    await suivreTete(signeePar(v1, { taille: 0, racine: racine0 }), { obtenirCoherence: coherence, memoire: mem2 });
    expect((await suivreTete({ ...apres, domaine: 'ailleurs.example' }, { obtenirCoherence: coherence, memoire: mem2 })).ok).toBe(false);
  });
});

describe('lot 2 : les têtes voyagent dans les messages', () => {
  const obtenirCoherence = async (de, a) => {
    const r = await request(app).get(`/api/transparence/coherence?de=${de}&a=${a}`);
    if (r.status !== 200) { const e = new Error(String(r.status)); e.status = r.status; throw e; }
    return r.body.preuve;
  };
  const vue = async () => { const mem = memoire(); await suivreTete((await request(app).get('/api/transparence/tete')).body, { obtenirCoherence, memoire: mem }); return mem; };

  it('une tête reçue cohérente passe, et une plus récente devient la référence', async () => {
    const moi = await vue();
    compte('gossip1');
    const correspondant = await vue();
    const recue = teteAPartager(correspondant);
    expect(recue.taille).toBeGreaterThan(moi.lire().taille);
    expect(await comparerTeteRecue(teteAPartager(moi), { obtenirCoherence, memoire: correspondant })).toEqual({ statut: 'coherente' });
    expect(await comparerTeteRecue(recue, { obtenirCoherence, memoire: moi })).toEqual({ statut: 'coherente' });
    expect(moi.lire().taille).toBe(recue.taille);
  });

  it('deux journaux différents montrés à deux personnes : la preuve se voit', async () => {
    const moi = await vue();
    const t = moi.lire();
    // Même taille, autre racine, signée par le serveur : ce qu'il aurait montré à quelqu'un d'autre.
    const memeTaille = await comparerTeteRecue(signee({ taille: t.taille, racine: 'ef'.repeat(32), le: t.le }), { obtenirCoherence, memoire: moi });
    expect(memeTaille.statut).toBe('equivoque');
    expect(memeTaille.preuve.type).toBe('crymios-equivoque-v1');
    // Plus grande, mais qui ne prolonge pas la nôtre.
    compte('gossip2');
    const vraie = (await request(app).get('/api/transparence/tete')).body;
    expect((await comparerTeteRecue(signee({ ...vraie, racine: '12'.repeat(32) }), { obtenirCoherence, memoire: moi })).statut).toBe('equivoque');
    // Signée pour une taille que le serveur refuse aujourd'hui : il a raccourci son journal.
    expect((await comparerTeteRecue(signee({ ...vraie, taille: vraie.taille + 500 }), { obtenirCoherence, memoire: moi })).statut).toBe('equivoque');
    expect(moi.lire().taille).toBe(t.taille); // la référence n'a pas bougé
  });

  it('une tête d’un autre serveur, ou mal signée, est ignorée', async () => {
    const moi = await vue();
    const t = moi.lire();
    expect((await comparerTeteRecue(signeePar(generateKeyPairSync('ed25519'), { taille: t.taille, racine: '34'.repeat(32) }), { obtenirCoherence, memoire: moi })).statut).toBe('ignoree');
    expect((await comparerTeteRecue({ ...t, racine: '56'.repeat(32) }, { obtenirCoherence, memoire: moi })).statut).toBe('ignoree');
    expect((await comparerTeteRecue(null, { obtenirCoherence, memoire: moi })).statut).toBe('ignoree');
  });

  it('le témoin revérifie une preuve copiée depuis l’application', async () => {
    const moi = await vue();
    const t = moi.lire();
    const preuve = (await comparerTeteRecue(signee({ taille: t.taille, racine: '78'.repeat(32), le: t.le }), { obtenirCoherence, memoire: moi })).preuve;
    const dossier = mkdtempSync(join(tmpdir(), 'preuve-'));
    const temoin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'temoin-transparence.mjs');
    const lancer = (fichier, ...args) => { try { execFileSync(process.execPath, [temoin, '--preuve', fichier, ...args], { stdio: 'pipe' }); return 0; } catch (e) { return e.status; } };
    writeFileSync(join(dossier, 'equivoque.json'), JSON.stringify(preuve));
    expect(lancer(join(dossier, 'equivoque.json'))).toBe(2);
    writeFileSync(join(dossier, 'identiques.json'), JSON.stringify({ ...preuve, tetes: [preuve.tetes[0], preuve.tetes[0]] }));
    expect(lancer(join(dossier, 'identiques.json'))).toBe(0);
    // Une tête trafiquée après coup : la signature ne tient plus, rien n'est prouvé (code 1).
    writeFileSync(join(dossier, 'fausse.json'), JSON.stringify({ ...preuve, tetes: [preuve.tetes[0], { ...preuve.tetes[1], taille: 3 }] }));
    expect(lancer(join(dossier, 'fausse.json'))).toBe(1);
    // Tailles différentes : il faut le serveur, qui prouve ici que tout est cohérent.
    compte('gossip3');
    const plus = (await request(app).get('/api/transparence/tete')).body;
    const serveur = app.listen(0, '127.0.0.1');
    await new Promise((ok) => serveur.once('listening', ok));
    try {
      writeFileSync(join(dossier, 'coherentes.json'), JSON.stringify({ ...preuve, tetes: [t, plus] }));
      const code = await new Promise((ok) => {
        import('node:child_process').then(({ execFile }) => execFile(process.execPath, [temoin, '--preuve', join(dossier, 'coherentes.json'), `http://127.0.0.1:${serveur.address().port}`], (e) => ok(e ? e.code : 0)));
      });
      expect(code).toBe(0);
    } finally { serveur.close(); }
  });
});

describe('l’appareil ne certifie que SA clé', () => {
  it('memeCleRsa reconnaît sa clé (même écrite autrement) et refuse une autre', async () => {
    const paire = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', paire.publicKey)).toString('base64');
    expect(await memeCleRsa(paire.privateKey, spki)).toBe(true);
    expect(await memeCleRsa(paire.privateKey, spki.replace(/(.{64})/g, '$1\n'))).toBe(true); // base64 à la ligne (Android)
    expect(await clePubliqueDe(paire.privateKey)).toBe(spki);
    expect(await memeCleRsa(paire.privateKey, cleRsa())).toBe(false);
    expect(await memeCleRsa(paire.privateKey, 'pas une clé')).toBe(false);
  });
});

describe('surveillance de ses propres clés', () => {
  it('ses clés ne font aucune alerte ; une clé ajoutée par le serveur en fait une', async () => {
    const lea = compte('lea6');
    const mem = memoire();
    const { obtenirCoherence } = via(lea);
    const moi = async () => (await request(app).get('/api/transparence/moi').set(auth(lea))).body;
    const premier = await surveillerMesCles(await moi(), { mesCles: { rsa: [lea.pk], sign: [lea.sk] }, obtenirCoherence, memoire: mem });
    expect(premier.alertes).toEqual([]);
    // Le serveur publie une fausse clé de chiffrement pour Léa (pour lire ce qu'on lui écrit).
    db.prepare('UPDATE users SET public_key = ? WHERE id = ?').run(cleRsa(), lea.id);
    const second = await surveillerMesCles(await moi(), { mesCles: { rsa: [lea.pk], sign: [lea.sk] }, depuis: premier.jusqua, obtenirCoherence, memoire: mem });
    expect(second.alertes.length).toBe(1);
    expect(second.alertes[0]).toMatch(/ne connaît pas/);
    expect(second.jusqua).toBeGreaterThan(premier.jusqua);
    // Déjà contrôlée : elle ne revient pas d'elle-même (l'appareil garde l'alerte jusqu'à l'acquittement).
    expect((await surveillerMesCles(await moi(), { mesCles: { rsa: [lea.pk], sign: [lea.sk] }, depuis: second.jusqua, obtenirCoherence, memoire: mem })).alertes).toEqual([]);
  });

  it('une famille de clés que l’appareil n’a pas encore ouverte n’est pas jugée', async () => {
    const lea = compte('lea7');
    const r = await surveillerMesCles((await request(app).get('/api/transparence/moi').set(auth(lea))).body, {
      mesCles: { rsa: [lea.pk], sign: [] }, obtenirCoherence: via(lea).obtenirCoherence, memoire: memoire(),
    });
    expect(r.alertes).toEqual([]);
  });
});
