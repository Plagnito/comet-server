// Box maison, étape 4 : le relais « Ouvert à : moi seul / mes invités » (server/box/invites.js).
//
// Le module est éprouvé ici sur une base, sans tunnel : chaque demande a la forme exacte de ce
// que le central fait passer à la box (`{ op, boite, objet, autorisation, corps, query }`).
// Le trajet réel (central → tunnel → box) est dans box-invites-relais.test.js.
//
// Ce que ces tests protègent :
//   • un relais « moi seul » qui laisserait un inconnu ouvrir une boîte ;
//   • un code d'invitation gardé en clair, ou dont l'erreur se distinguerait d'un code faux ;
//   • les boîtes du PROPRIÉTAIRE lues ou gérées à travers le relais ;
//   • un invité qui dépasserait son espace, son nombre de boîtes ou son débit ;
//   • un quota qui répondrait à qui n'a aucun droit sur la boîte (BOX-04, BOX-09) ;
//   • une invitation retirée qui laisserait du courrier ou des droits derrière elle.
import { createHash, randomBytes } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.hoisted(() => { process.env.COMET_DEPOT_OPAQUE = '1'; });

const { db } = await import('../src/db.js');
const depot = await import('../src/services/depot.js');
const { relaisInvites, LECTURE_RELAYEE_MAX } = await import('../box/invites.js');
const { nouvelleBoite, nouvelObjet } = await import('../../client/src/depot.js');

const RELAIS = 'https://central.test/api/box/relais/00112233445566778899aabbccddeeff/depot/v1';
let etat; let horloge; let relais;
const nouveauRelais = (o = {}) => relaisInvites({
  db, depot,
  lireEtat: (k) => etat.get(k) ?? null,
  ecrireEtat: (k, v) => etat.set(k, String(v)),
  adresseRelais: () => RELAIS,
  maintenant: () => horloge,
  debitParMinute: 1000,
  ...o,
});

beforeEach(() => {
  etat = new Map();
  horloge = Date.parse('2026-11-23T12:00:00Z');
  relais = nouveauRelais();
});

const chiffre = (n = 64) => randomBytes(n).toString('base64');
async function boiteInvitee(code, r = relais) {
  const b = await nouvelleBoite();
  const rep = r.traiter({ op: 'creer', autorisation: `Invitation ${code}`, corps: { boite: b.boite, empreintes: b.empreintes } });
  expect(rep.statut, JSON.stringify(rep.corps)).toBe(200);
  return b;
}
const deposerDans = (b, o = {}, r = relais) => r.traiter({
  op: 'deposer', boite: b.boite, autorisation: `Depot ${b.secrets.depot}`,
  corps: { objet: o.objet || nouvelObjet(), chiffre: o.chiffre || chiffre() },
});
const lireDans = (b, query = {}, r = relais) => r.traiter({ op: 'lire', boite: b.boite, autorisation: `Lecture ${b.secrets.lecture}`, query });
const ouvrirAuxInvites = (r = relais) => r.reglerOuverture('invites');
const inviter = (o = {}, r = relais) => r.creerInvitation({ nom: 'Léa', ...o });

describe('« moi seul », le réglage par défaut', () => {
  it('personne n’ouvre de boîte, même avec un vrai code', async () => {
    expect(relais.ouvertA()).toBe('moi');
    const { invitation } = inviter();
    const b = await nouvelleBoite();
    const rep = relais.traiter({ op: 'creer', autorisation: `Invitation ${invitation.code}`, corps: { boite: b.boite, empreintes: b.empreintes } });
    expect(rep).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
    expect(db.prepare('SELECT 1 FROM depot_boites WHERE boite = ?').get(b.boite)).toBeUndefined();
  });

  it('le dépôt dans une boîte du propriétaire passe ; la lire ou la gérer par le relais, jamais', async () => {
    const b = await nouvelleBoite();
    depot.creerBoite({ boite: b.boite, empreintes: b.empreintes });
    expect(deposerDans(b).statut).toBe(200);
    for (const op of ['lire', 'supprimer', 'tourner', 'fermer']) {
      const droit = { lire: 'lecture', supprimer: 'suppression', tourner: 'gestion', fermer: 'gestion' }[op];
      const nom = droit[0].toUpperCase() + droit.slice(1);
      const rep = relais.traiter({ op, boite: b.boite, objet: nouvelObjet(), autorisation: `${nom} ${b.secrets[droit]}`, corps: { empreintes: (await nouvelleBoite()).empreintes } });
      expect(rep, op).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
    }
    expect(depot.lire({ boite: b.boite, secret: b.secrets.lecture }).objets).toHaveLength(1);
  });

  it('une demande sans `op` est un dépôt (la forme qu’envoie un central de l’étape 3)', async () => {
    const b = await nouvelleBoite();
    depot.creerBoite({ boite: b.boite, empreintes: b.empreintes });
    const rep = relais.traiter({ boite: b.boite, autorisation: `Depot ${b.secrets.depot}`, corps: { objet: nouvelObjet(), chiffre: chiffre() } });
    expect(rep.statut).toBe(200);
    expect(rep.corps.deja).toBe(false);
  });
});

describe('« mes invités »', () => {
  it('un invité ouvre sa boîte avec le code, y reçoit, la relève, la vide, la renouvelle, la ferme', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    expect(invitation).toEqual({ v: 1, relais: RELAIS, code: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const b = await boiteInvitee(invitation.code);

    const objet = nouvelObjet();
    expect(deposerDans(b, { objet }).statut).toBe(200);
    const lu = lireDans(b);
    expect(lu.statut).toBe(200);
    expect(lu.corps.objets.map((o) => o.objet)).toEqual([objet]);

    expect(relais.traiter({ op: 'supprimer', boite: b.boite, objet, autorisation: `Suppression ${b.secrets.suppression}` }).corps).toEqual({ supprime: true });
    expect(lireDans(b).corps.objets).toEqual([]);

    const neuve = await nouvelleBoite();
    const t = relais.traiter({ op: 'tourner', boite: b.boite, autorisation: `Gestion ${b.secrets.gestion}`, corps: { empreintes: neuve.empreintes } });
    expect(t.statut).toBe(200);
    expect(lireDans(b).statut).toBe(404); // l'ancien droit de lecture ne vaut plus
    expect(relais.traiter({ op: 'fermer', boite: b.boite, autorisation: `Gestion ${neuve.secrets.gestion}` }).corps).toEqual({ fermee: true });
  });

  it('code absent, faux, mal formé ou d’un autre nom de droit : la même réponse', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    const b = await nouvelleBoite();
    const essais = ['', 'Invitation ', `Invitation ${randomBytes(32).toString('hex')}`, 'Invitation pas-un-code',
      `Depot ${invitation.code}`, `Bearer ${invitation.code}`];
    for (const autorisation of essais) {
      expect(relais.traiter({ op: 'creer', autorisation, corps: { boite: b.boite, empreintes: b.empreintes } }), autorisation)
        .toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
    }
  });

  it('le code n’est gardé que sous forme d’empreinte', () => {
    const { invitation, reference } = inviter();
    const ligne = db.prepare('SELECT * FROM box_invitations WHERE id = ?').get(reference);
    expect(JSON.stringify(ligne)).not.toContain(invitation.code);
    expect(ligne.h_code).toBe(createHash('sha256').update(Buffer.from(invitation.code, 'hex')).digest('hex'));
    expect(JSON.stringify(relais.listerInvitations())).not.toContain(invitation.code);
  });

  it('les boîtes du propriétaire restent hors de portée d’un invité', async () => {
    ouvrirAuxInvites();
    inviter();
    const proprio = await nouvelleBoite();
    depot.creerBoite({ boite: proprio.boite, empreintes: proprio.empreintes });
    expect(lireDans(proprio).statut).toBe(404);
  });

  it('l’espace d’une invitation se partage entre toutes ses boîtes ; un redépôt identique passe toujours', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter({ quota: 3000 });
    const a = await boiteInvitee(invitation.code);
    const b = await boiteInvitee(invitation.code);
    const premier = { objet: nouvelObjet(), chiffre: chiffre(2000) };
    expect(deposerDans(a, premier).statut).toBe(200);
    expect(deposerDans(b, { chiffre: chiffre(1500) })).toEqual({ statut: 507, corps: { error: 'Invitation pleine.' } });
    expect(deposerDans(b, { chiffre: chiffre(900) }).statut).toBe(200);
    // Plein, mais le même objet rejoué ne prend aucune place : ce n'est pas un refus.
    expect(deposerDans(a, premier).corps).toEqual({ objet: premier.objet, deja: true });
    expect(relais.listerInvitations().find((i) => i.nom === 'Léa' && i.quota === 3000)).toMatchObject({ quota: 3000, utilise: 2900, boites: 2 });
  });

  it('« invitation pleine » ne répond qu’à qui détient le droit de dépôt', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter({ quota: 1500 });
    const b = await boiteInvitee(invitation.code);
    expect(deposerDans(b, { chiffre: chiffre(1400) }).statut).toBe(200);
    const sansDroit = relais.traiter({ op: 'deposer', boite: b.boite, autorisation: `Depot ${randomBytes(32).toString('hex')}`, corps: { objet: nouvelObjet(), chiffre: chiffre(1400) } });
    expect(sansDroit).toEqual({ statut: 404, corps: { error: 'Introuvable.' } });
  });

  it('nombre de boîtes plafonné par invitation', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter({ boitesMax: 2 });
    const a = await boiteInvitee(invitation.code);
    await boiteInvitee(invitation.code);
    const c = await nouvelleBoite();
    const rep = relais.traiter({ op: 'creer', autorisation: `Invitation ${invitation.code}`, corps: { boite: c.boite, empreintes: c.empreintes } });
    expect(rep.statut).toBe(429);
    // Une boîte fermée rend sa place.
    relais.traiter({ op: 'fermer', boite: a.boite, autorisation: `Gestion ${a.secrets.gestion}` });
    await boiteInvitee(invitation.code);
  });

  it('débit plafonné par minute et par invitation ; il repart la minute suivante', async () => {
    const r = nouveauRelais({ debitParMinute: 3 });
    ouvrirAuxInvites(r);
    const { invitation } = inviter({}, r);
    const b = await boiteInvitee(invitation.code, r); // 1
    expect(deposerDans(b, {}, r).statut).toBe(200); // 2
    expect(lireDans(b, {}, r).statut).toBe(200); // 3
    expect(deposerDans(b, {}, r).statut).toBe(429);
    // Sans droit : toujours 404, pas 429.
    expect(r.traiter({ op: 'lire', boite: b.boite, autorisation: 'Lecture 00' }).statut).toBe(404);
    // Une autre invitation n'est pas touchée.
    const autre = inviter({ nom: 'Sam' }, r);
    await boiteInvitee(autre.invitation.code, r);
    horloge += 60_000;
    expect(deposerDans(b, {}, r).statut).toBe(200);
  });

  it('une invitation échue n’ouvre plus de boîte ; celles déjà ouvertes continuent', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter({ joursValidite: 7 });
    const b = await boiteInvitee(invitation.code);
    horloge += 8 * 86_400_000;
    const c = await nouvelleBoite();
    expect(relais.traiter({ op: 'creer', autorisation: `Invitation ${invitation.code}`, corps: { boite: c.boite, empreintes: c.empreintes } }).statut).toBe(404);
    expect(deposerDans(b).statut).toBe(200);
  });

  it('une lecture relayée rend au plus LECTURE_RELAYEE_MAX objets (la réponse traverse le tunnel)', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    const b = await boiteInvitee(invitation.code);
    for (let i = 0; i < LECTURE_RELAYEE_MAX + 3; i += 1) deposerDans(b);
    const lu = lireDans(b, { limite: '500' });
    expect(lu.corps.objets).toHaveLength(LECTURE_RELAYEE_MAX);
    expect(lu.corps.encore).toBe(true);
    expect(lireDans(b, { apres: lu.corps.curseur }).corps.objets).toHaveLength(3);
  });
});

describe('fermer la porte', () => {
  it('repasser à « moi seul » : plus de boîte ni de dépôt d’invité, mais l’invité vide ce qui attend', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    const b = await boiteInvitee(invitation.code);
    expect(deposerDans(b).statut).toBe(200);
    relais.reglerOuverture('moi');
    const c = await nouvelleBoite();
    expect(relais.traiter({ op: 'creer', autorisation: `Invitation ${invitation.code}`, corps: { boite: c.boite, empreintes: c.empreintes } }).statut).toBe(404);
    expect(deposerDans(b).statut).toBe(404); // l'expéditeur repart par le secours du serveur
    expect(lireDans(b).corps.objets).toHaveLength(1);
  });

  it('retirer une invitation : code mort, boîtes fermées, objets effacés, rien ne reste', async () => {
    ouvrirAuxInvites();
    const { invitation, reference: id } = inviter();
    const a = await boiteInvitee(invitation.code);
    const b = await boiteInvitee(invitation.code);
    deposerDans(a); deposerDans(b);
    expect(relais.revoquerInvitation(id)).toEqual({ retiree: true, boitesFermees: 2 });
    for (const x of [a, b]) {
      expect(deposerDans(x).statut).toBe(404);
      expect(lireDans(x).statut).toBe(404);
      expect(db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE boite = ?').get(x.boite).n).toBe(0);
    }
    const c = await nouvelleBoite();
    expect(relais.traiter({ op: 'creer', autorisation: `Invitation ${invitation.code}`, corps: { boite: c.boite, empreintes: c.empreintes } }).statut).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM box_boites_invites WHERE invitation = ?').get(id).n).toBe(0);
    expect(relais.listerInvitations().some((i) => i.reference === id)).toBe(false);
  });

  it('réglage inconnu refusé ; invitation sans nom refusée', () => {
    expect(() => relais.reglerOuverture('tout-le-monde')).toThrow();
    expect(() => relais.creerInvitation({ nom: '  ' })).toThrow();
  });
});

// La sauvegarde d'un invité (décision du 22/11) : une boîte « à garder » par invitation.
describe('la sauvegarde d’un invité', () => {
  const expireDe = (b, objet) => db.prepare('SELECT expire_a FROM depot_objets WHERE boite = ? AND objet = ?').get(b.boite, objet)?.expire_a;
  async function sauvegardeInvitee(code, corps = {}) {
    const b = await nouvelleBoite();
    const rep = relais.traiter({ op: 'creer', autorisation: `Invitation ${code}`, corps: { boite: b.boite, empreintes: b.empreintes, garde: true, ...corps } });
    return { b, rep };
  }

  it('ses objets n’expirent pas, ceux d’une boîte ordinaire restent du transit (30 jours)', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    const { b: s, rep } = await sauvegardeInvitee(invitation.code);
    expect(rep.statut).toBe(200);
    expect(rep.corps.garde).toBe(true); // l'appareil sait que cette box connaît la sauvegarde
    const t = await boiteInvitee(invitation.code);
    const os = nouvelObjet(); const ot = nouvelObjet();
    expect(deposerDans(s, { objet: os }).statut).toBe(200);
    expect(deposerDans(t, { objet: ot }).statut).toBe(200);
    expect(expireDe(s, os)).toBe(depot.SANS_ECHEANCE);
    expect(Date.parse(`${expireDe(t, ot).replace(' ', 'T')}Z`) - Date.now()).toBeLessThanOrEqual(depot.JOURS_TRANSIT * 86_400_000 + 60_000);

    // Le balayage emporte le transit échu, jamais la sauvegarde.
    db.prepare("UPDATE depot_objets SET expire_a = datetime('now', '-1 minute') WHERE objet = ?").run(ot);
    depot.purgerDepot();
    expect(expireDe(t, ot)).toBeUndefined();
    expect(expireDe(s, os)).toBe(depot.SANS_ECHEANCE);
    expect(lireDans(s).corps.objets.map((o) => o.objet)).toEqual([os]);
  });

  it('une boîte ordinaire reste à 50 Mo ; la sauvegarde peut prendre tout l’espace de l’invitation', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter({ quota: 300 * 1024 * 1024 });
    const t = await boiteInvitee(invitation.code);
    const { b: s } = await sauvegardeInvitee(invitation.code);
    const quota = (b) => db.prepare('SELECT quota FROM depot_boites WHERE boite = ?').get(b.boite).quota;
    expect(quota(t)).toBe(depot.QUOTA_DEFAUT);
    expect(quota(s)).toBe(300 * 1024 * 1024);
    // Le plafond commun de l'invitation tient toujours, sauvegarde comprise.
    const { invitation: petite } = inviter({ quota: 2048 });
    const { b: s2 } = await sauvegardeInvitee(petite.code);
    expect(deposerDans(s2, { chiffre: chiffre(1500) }).statut).toBe(200);
    expect(deposerDans(s2, { chiffre: chiffre(1500) }).statut).toBe(507);
  });

  it('une seule sauvegarde ouverte par invitation ; fermée, on peut en rouvrir une', async () => {
    ouvrirAuxInvites();
    const { invitation } = inviter();
    const { b: s } = await sauvegardeInvitee(invitation.code);
    expect((await sauvegardeInvitee(invitation.code)).rep.statut).toBe(409);
    expect(relais.traiter({ op: 'fermer', boite: s.boite, autorisation: `Gestion ${s.secrets.gestion}` }).statut).toBe(200);
    expect((await sauvegardeInvitee(invitation.code)).rep.statut).toBe(200);
  });

  it('le propriétaire voit ce que pèse la sauvegarde ; retirer l’invitation l’efface', async () => {
    ouvrirAuxInvites();
    const { invitation, reference } = inviter();
    expect(relais.listerInvitations().find((i) => i.reference === reference).sauvegarde).toBeNull();
    const { b: s } = await sauvegardeInvitee(invitation.code);
    deposerDans(s, { chiffre: chiffre(100) });
    expect(relais.listerInvitations().find((i) => i.reference === reference).sauvegarde).toBe(100);
    relais.revoquerInvitation(reference);
    expect(lireDans(s).statut).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM depot_objets WHERE boite = ?').get(s.boite).n).toBe(0);
  });

  it('sans code valide, pas de sauvegarde (même 404 qu’une boîte ordinaire)', async () => {
    ouvrirAuxInvites();
    inviter();
    expect((await sauvegardeInvitee('ab'.repeat(32))).rep.statut).toBe(404);
    relais.reglerOuverture('moi');
    const { invitation } = inviter();
    expect((await sauvegardeInvitee(invitation.code)).rep.statut).toBe(404);
  });

  it('le dépôt du central ne connaît pas `sansEcheance` par ses routes, et plafonne toujours à 50 Mo', async () => {
    const b = await nouvelleBoite();
    expect(depot.creerBoite({ boite: b.boite, empreintes: b.empreintes, quota: 10 ** 12 }).quota).toBe(depot.QUOTA_DEFAUT);
  });
});
