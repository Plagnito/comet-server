// Box maison : le panneau d'administration — quotas des invités (individuels ou collectif),
// santé de l'appareil et contrôles d'intégrité (server/box/invites.js, server/box/systeme.js).
//
// Ce que ces tests protègent :
//   • un espace commun qui laisserait les invités, ensemble, dépasser la place choisie ;
//   • un plafond individuel modifié qui ne s'appliquerait pas aux dépôts suivants ;
//   • une température lue de travers (millièmes / degrés), ou inventée hors Linux ;
//   • un contrôle d'intégrité qui dirait « sain » d'un objet altéré ou d'un fichier amputé.
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.hoisted(() => { process.env.COMET_DEPOT_OPAQUE = '1'; });

const { db } = await import('../src/db.js');
const depot = await import('../src/services/depot.js');
const { relaisInvites } = await import('../box/invites.js');
const systeme = await import('../box/systeme.js');
const { nouvelleBoite, nouvelObjet } = await import('../../client/src/depot.js');

const RELAIS = 'https://central.test/api/box/relais/00112233445566778899aabbccddeeff/depot/v1';
let etat; let relais;
beforeEach(() => {
  etat = new Map();
  // Le module vit sur la base partagée de la suite : on repart d'aucune invitation.
  relais = relaisInvites({
    db, depot, lireEtat: (k) => etat.get(k) ?? null, ecrireEtat: (k, v) => etat.set(k, String(v)),
    adresseRelais: () => RELAIS, debitParMinute: 1000,
  });
  db.exec('DELETE FROM box_boites_invites; DELETE FROM box_invitations;');
  relais.reglerOuverture('invites');
});

const chiffre = (n) => randomBytes(n).toString('base64');
async function boiteInvitee(code) {
  const b = await nouvelleBoite();
  const rep = relais.traiter({ op: 'creer', autorisation: `Invitation ${code}`, corps: { boite: b.boite, empreintes: b.empreintes } });
  expect(rep.statut, JSON.stringify(rep.corps)).toBe(200);
  return b;
}
const deposer = (b, n) => relais.traiter({ op: 'deposer', boite: b.boite, autorisation: `Depot ${b.secrets.depot}`, corps: { objet: nouvelObjet(), chiffre: chiffre(n) } });

describe('Quotas des invités', () => {
  it('par défaut, chaque invitation a son plafond', async () => {
    expect(relais.quotas()).toMatchObject({ mode: 'individuel', utiliseParTous: 0 });
    const lea = await boiteInvitee(relais.creerInvitation({ nom: 'Léa', quota: 3000 }).invitation.code);
    const tom = await boiteInvitee(relais.creerInvitation({ nom: 'Tom', quota: 3000 }).invitation.code);
    expect(deposer(lea, 2500).statut).toBe(200);
    expect(deposer(lea, 1000)).toEqual({ statut: 507, corps: { error: 'Invitation pleine.' } });
    // L'autre invitation n'est pas touchée par le plein de la première.
    expect(deposer(tom, 2500).statut).toBe(200);
    expect(relais.quotas().utiliseParTous).toBe(5000);
  });

  it('un plafond relevé vaut dès le dépôt suivant ; nom et boîtes se modifient aussi', async () => {
    const { reference, invitation } = relais.creerInvitation({ nom: 'Léa', quota: 3000 });
    const b = await boiteInvitee(invitation.code);
    expect(deposer(b, 2500).statut).toBe(200);
    expect(deposer(b, 1000).statut).toBe(507);
    const modifiee = relais.modifierInvitation(reference, { quota: 20 * 1024 * 1024, boitesMax: 3, nom: 'Léa (téléphone)' });
    expect(modifiee).toMatchObject({ nom: 'Léa (téléphone)', quota: 20 * 1024 * 1024, boitesMax: 3, utilise: 2500 });
    expect(deposer(b, 1000).statut).toBe(200);
  });

  it('en collectif, tous les invités partagent un seul espace, quel que soit leur plafond propre', async () => {
    etat.set('quota_mode', 'collectif');
    etat.set('quota_collectif', '6000'); // en dessous du minimum de l'interface : réglé à la main pour le test
    const lea = await boiteInvitee(relais.creerInvitation({ nom: 'Léa', quota: 2000 }).invitation.code);
    const tom = await boiteInvitee(relais.creerInvitation({ nom: 'Tom', quota: 2000 }).invitation.code);
    // Le plafond individuel (2000) ne compte plus : Léa prend 4000 de l'espace commun.
    expect(deposer(lea, 4000).statut).toBe(200);
    expect(deposer(tom, 2500)).toEqual({ statut: 507, corps: { error: 'Espace commun des invités plein.' } });
    expect(deposer(tom, 1500).statut).toBe(200);
    expect(relais.quotas()).toMatchObject({ mode: 'collectif', collectif: 6000, utiliseParTous: 5500 });
  });

  it('repasser en individuel rend à chacun son plafond', async () => {
    etat.set('quota_mode', 'collectif');
    etat.set('quota_collectif', '100000');
    const lea = await boiteInvitee(relais.creerInvitation({ nom: 'Léa', quota: 2000 }).invitation.code);
    expect(deposer(lea, 3000).statut).toBe(200);
    relais.reglerQuotas({ mode: 'individuel' });
    expect(deposer(lea, 100)).toEqual({ statut: 507, corps: { error: 'Invitation pleine.' } });
  });

  it('valeurs refusées : mode inconnu, espace hors bornes, plafond trop petit, invitation inconnue', () => {
    expect(() => relais.reglerQuotas({ mode: 'partage' })).toThrow(/individuel ou collectif/);
    expect(() => relais.reglerQuotas({ collectif: 1000 })).toThrow(/10 Mo et 1 To/);
    expect(() => relais.reglerQuotas({ debitParMinute: 1 })).toThrow(/Débit invalide/);
    const { reference } = relais.creerInvitation({ nom: 'Léa' });
    expect(() => relais.modifierInvitation(reference, { quota: 5 })).toThrow(/10 Mo et 10 Go/);
    expect(() => relais.modifierInvitation(reference, { nom: '   ' })).toThrow(/vide/);
    expect(() => relais.modifierInvitation('0011223344556677', { quota: 20 * 1024 * 1024 })).toThrow(/inconnue/);
    expect(relais.reglerQuotas({ mode: 'collectif', collectif: 2 * 1024 ** 3, debitParMinute: 60 }))
      .toMatchObject({ mode: 'collectif', collectif: 2 * 1024 ** 3, debitParMinute: 60 });
  });
});

describe('Santé de l’appareil', () => {
  it('lit les capteurs du noyau, en millièmes comme en degrés, et ignore l’illisible', () => {
    const racine = mkdtempSync(join(tmpdir(), 'thermal-'));
    try {
      const zone = (n, temp, type) => { mkdirSync(join(racine, `thermal_zone${n}`)); writeFileSync(join(racine, `thermal_zone${n}`, 'temp'), temp); if (type) writeFileSync(join(racine, `thermal_zone${n}`, 'type'), type); };
      zone(0, '61234\n', 'cpu-thermal');
      zone(1, '45\n', 'gpu');
      zone(2, 'n/a\n');
      zone(10, '72000', 'soc');
      expect(systeme.lireTemperatures({ racine, plateforme: 'linux' })).toEqual([
        { capteur: 'cpu-thermal', celsius: 61.2 }, { capteur: 'gpu', celsius: 45 }, { capteur: 'soc', celsius: 72 },
      ]);
      // Hors Linux, rien d'inventé.
      expect(systeme.lireTemperatures({ racine, plateforme: 'win32' })).toEqual([]);
    } finally { rmSync(racine, { recursive: true, force: true }); }
  });

  it('décode la sous-tension et le bridage du Raspberry Pi', () => {
    expect(systeme.decoderBridage('throttled=0x0')).toMatchObject({ sousTension: false, sousTensionDepuisDemarrage: false });
    expect(systeme.decoderBridage('throttled=0x50005')).toMatchObject({
      sousTension: true, frequenceBridee: false, bridageThermique: true, sousTensionDepuisDemarrage: true, bridageThermiqueDepuisDemarrage: true,
    });
    expect(systeme.decoderBridage('commande inconnue')).toBeNull();
  });

  it('résume la machine et lève les alertes utiles', async () => {
    const s = await systeme.sante({
      demarreeLe: new Date(Date.now() - 90_000).toISOString(),
      espace: { libre: 100 * 1024 * 1024, total: 32 * 1024 ** 3 },
      temperatures: () => [{ capteur: 'cpu', celsius: 83.5 }],
      bridage: async () => systeme.decoderBridage('throttled=0x1'),
    });
    expect(s.temperature).toMatchObject({ max: 83.5, niveau: 'critique', mesurable: true });
    expect(s.disponibilite.box).toBeGreaterThanOrEqual(89);
    expect(s.alertes.join(' ')).toMatch(/critique/);
    expect(s.alertes.join(' ')).toMatch(/Sous-tension/);
    expect(s.alertes.join(' ')).toMatch(/presque plein/);
    const calme = await systeme.sante({ demarreeLe: new Date().toISOString(), temperatures: () => [], bridage: async () => null });
    expect(calme.temperature).toMatchObject({ max: null, niveau: null, mesurable: false });
  });
});

describe('Contrôles d’intégrité', () => {
  function baseDepot() {
    const b = new DatabaseSync(':memory:');
    b.exec(`CREATE TABLE depot_boites (boite TEXT PRIMARY KEY, utilise INTEGER NOT NULL DEFAULT 0, revoquee INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE depot_objets (seq INTEGER PRIMARY KEY, boite TEXT, objet TEXT, empreinte TEXT, chiffre BLOB, taille INTEGER);`);
    for (const boite of ['a', 'b']) {
      let total = 0;
      for (let i = 0; i < 3; i++) {
        const octets = randomBytes(100 + i);
        total += octets.length;
        b.prepare('INSERT INTO depot_objets (boite, objet, empreinte, chiffre, taille) VALUES (?, ?, ?, ?, ?)')
          .run(boite, `o${i}`, createHash('sha256').update(octets).digest('hex'), octets, octets.length);
      }
      b.prepare('INSERT INTO depot_boites (boite, utilise) VALUES (?, ?)').run(boite, total);
    }
    return b;
  }

  it('un dépôt intact passe ; un objet altéré est signalé ; un compteur décalé est à surveiller', () => {
    const b = baseDepot();
    expect(systeme.controleDepot(b)).toMatchObject({ ok: true, niveau: 'ok', mesures: { objets: 6, abimes: 0, compteursDecales: 0 } });
    b.exec("UPDATE depot_boites SET utilise = utilise + 7 WHERE boite = 'a'");
    expect(systeme.controleDepot(b)).toMatchObject({ ok: true, niveau: 'attention', mesures: { compteursDecales: 1 } });
    b.prepare("UPDATE depot_objets SET chiffre = ? WHERE objet = 'o1' AND boite = 'b'").run(randomBytes(101));
    expect(systeme.controleDepot(b)).toMatchObject({ ok: false, niveau: 'erreur', mesures: { abimes: 1 } });
  });

  it('la base : quick_check et integrity_check rendent « sain » sur une base saine', () => {
    expect(systeme.controleBase(baseDepot())).toMatchObject({ ok: true });
    expect(systeme.controleBase(baseDepot(), true).detail).toMatch(/Chaque page/);
  });

  it('le support : écrit, relit à l’identique, mesure les débits, et ne laisse rien derrière lui', () => {
    const dossier = mkdtempSync(join(tmpdir(), 'support-'));
    try {
      const r = systeme.controleEcriture(dossier, 256 * 1024);
      expect(r.ok).toBe(true);
      expect(r.mesures.ecritureMoS).toBeGreaterThan(0);
      expect(r.mesures.lectureMoS).toBeGreaterThan(0);
      expect(readdirSync(dossier)).toEqual([]);
    } finally { rmSync(dossier, { recursive: true, force: true }); }
  });

  it('les fichiers partagés : un morceau manquant ou tronqué est signalé', () => {
    const racine = mkdtempSync(join(tmpdir(), 'fichiers-'));
    try {
      const b = new DatabaseSync(':memory:');
      b.exec('CREATE TABLE box_fichiers (id TEXT, taille INTEGER, morceaux INTEGER, complet INTEGER)');
      const MORCEAU = 1000; const SURCOUT = 28;
      const ecrire = (id, taille) => {
        const n = Math.ceil(taille / MORCEAU);
        b.prepare('INSERT INTO box_fichiers VALUES (?, ?, ?, 1)').run(id, taille, n);
        mkdirSync(join(racine, id));
        for (let k = 0; k < n; k++) writeFileSync(join(racine, id, String(k)), Buffer.alloc(Math.min(MORCEAU, taille - k * MORCEAU) + SURCOUT));
      };
      ecrire('f1', 2500);
      ecrire('f2', 900);
      expect(systeme.controleFichiers(b, racine, { morceau: MORCEAU, surcout: SURCOUT })).toMatchObject({ ok: true, mesures: { fichiers: 2, incomplets: 0 } });
      writeFileSync(join(racine, 'f1', '2'), Buffer.alloc(10)); // dernier morceau tronqué
      rmSync(join(racine, 'f2', '0'));
      expect(systeme.controleFichiers(b, racine, { morceau: MORCEAU, surcout: SURCOUT })).toMatchObject({ ok: false, mesures: { incomplets: 2 } });
    } finally { rmSync(racine, { recursive: true, force: true }); }
  });

  it('l’heure, la sauvegarde, et le résultat d’ensemble prend le pire', async () => {
    expect(systeme.controleHorloge(5_000)).toMatchObject({ ok: true, niveau: 'ok' });
    expect(systeme.controleHorloge(-45_000)).toMatchObject({ ok: true, niveau: 'attention' });
    expect(systeme.controleHorloge(600_000)).toMatchObject({ ok: false, niveau: 'erreur' });
    expect(systeme.controleSauvegarde({ volume: null })).toMatchObject({ ok: true, niveau: 'attention' });
    expect(systeme.controleSauvegarde({ volume: '/media/cle', derniere: new Date(Date.now() - 3 * 86_400_000).toISOString() })).toMatchObject({ ok: false });
    expect(systeme.controleSauvegarde({ volume: '/media/cle', derniere: new Date().toISOString(), lireEntete: () => null })).toMatchObject({ ok: false });
    expect(systeme.controleSauvegarde({ volume: '/media/cle', derniere: new Date().toISOString(), lireEntete: () => ({ format: 'x' }) })).toMatchObject({ ok: true });

    const dossier = mkdtempSync(join(tmpdir(), 'integrite-'));
    try {
      const sain = await systeme.verifierIntegrite({ db: baseDepot(), dossier, ecartHorloge: async () => 1000 });
      expect(sain.resultat).toBe('ok');
      expect(sain.controles.map((c) => c.id)).toEqual(['base', 'support', 'depot', 'horloge']);
      const b = baseDepot();
      b.prepare("UPDATE depot_objets SET empreinte = 'faux' WHERE objet = 'o0' AND boite = 'a'").run();
      const abime = await systeme.verifierIntegrite({ db: b, dossier, ecartHorloge: async () => null });
      expect(abime.resultat).toBe('erreur');
      expect(abime.controles.find((c) => c.id === 'depot').ok).toBe(false);
    } finally { rmSync(dossier, { recursive: true, force: true }); }
  });
});
