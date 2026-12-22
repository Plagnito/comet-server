import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * BOX MAISON, ÉTAPE 4 — le relais « Ouvert à : moi seul / mes invités » (docs/box-maison.md).
 *
 * « Moi seul » (par défaut) : le relais de la box ne fait qu'une chose, recevoir des dépôts
 * dans les boîtes que la box a ouvertes pour SON propriétaire. Rien d'autre n'y passe.
 *
 * « Mes invités » : le propriétaire remet un CODE D'INVITATION à un proche (typiquement
 * quelqu'un qui n'a qu'un téléphone). Avec ce code, le proche ouvre chez la box ses propres
 * boîtes opaques — une par correspondant, comme la box le fait pour son propriétaire — puis
 * les relève, les vide, en fait tourner les droits ou les ferme, à travers le relais.
 *
 * Ce que la box voit d'un invité : des numéros de boîte, des objets chiffrés pour la clé de
 * l'INVITÉ (pas pour la sienne), leurs tailles et leurs heures, et quelles boîtes relèvent de
 * quelle invitation. Elle ne lit rien. Elle sait en revanche combien de boîtes un invité a
 * ouvertes et quand elles reçoivent : c'est un proche choisi, pas un relais anonyme.
 *
 * Garde-fous, par invitation :
 *  - le code n'est gardé que sous forme d'EMPREINTE (SHA-256) : la base volée ne le livre pas ;
 *  - un plafond d'espace (somme des objets en attente dans toutes ses boîtes) ;
 *  - un nombre maximal de boîtes ouvertes, et la limite quotidienne de création du dépôt ;
 *  - un débit (requêtes par minute) ;
 *  - une échéance facultative pour ouvrir de NOUVELLES boîtes ;
 *  - le retrait : le code ne vaut plus rien, ses boîtes sont fermées et leurs objets effacés.
 *
 * Quotas et débit ne répondent qu'à qui détient déjà un droit sur la boîte : un tiers n'obtient
 * que le 404 uniforme du dépôt (BOX-04, BOX-09).
 *
 * Repasser à « moi seul » ferme la porte aux nouvelles boîtes et aux nouveaux dépôts des
 * invités (les expéditeurs repartent alors par le secours du serveur), mais laisse les invités
 * relever et vider ce qui attend encore. Seul le retrait d'une invitation efface.
 *
 * La SAUVEGARDE d'un invité (décision du 22/11 : « qui n'a qu'un téléphone garde sa sauvegarde
 * chez un proche ») : une boîte par invitation, ouverte avec `garde: true`, où l'appareil de
 * l'invité dépose une copie chiffrée de ce qu'il a reçu. Ses objets n'expirent pas (les autres
 * boîtes sont du transit : 30 jours) et elle peut occuper tout l'espace de l'invitation. La box
 * sait laquelle est la sauvegarde et combien elle pèse ; elle ne lit rien. Retirer l'invitation
 * l'efface comme le reste.
 */

export const OUVERTURES = ['moi', 'invites'];
export const INVITATION_QUOTA_DEFAUT = 200 * 1024 * 1024;
export const INVITATION_BOITES_DEFAUT = 100;
/**
 * Deux façons de partager la place entre invités, au choix du propriétaire (panneau de la box) :
 *  - « individuel » (par défaut) : chaque invitation a son plafond, réglable une à une ;
 *  - « collectif » : un seul espace commun pour tous les invités, quelle que soit l'invitation.
 */
export const MODES_QUOTA = ['individuel', 'collectif'];
export const QUOTA_COLLECTIF_DEFAUT = 1_000_000_000; // en unités décimales, comme l'affichage (1 Gio s'affichait « 1.1 Go »)
export const QUOTA_MIN = 10 * 1024 * 1024;
export const QUOTA_MAX = 1024 ** 4;
/** Objets rendus au plus par une lecture relayée : la réponse traverse le tunnel (16 Mio). */
export const LECTURE_RELAYEE_MAX = 10;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const egal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const entier = (v, defaut, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : defaut; };
const introuvable = () => ({ statut: 404, corps: { error: 'Introuvable.' } });
const presente = (autorisation, nom) => {
  const h = String(autorisation || '');
  return h.startsWith(`${nom} `) ? h.slice(nom.length + 1).trim() : '';
};

/**
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} o.db       base de la box
 * @param {object} o.depot                                services/depot.js
 * @param {(k: string) => string|null} o.lireEtat
 * @param {(k: string, v: string) => void} o.ecrireEtat
 * @param {() => string|null} o.adresseRelais             URL publique du relais de la box
 * @param {() => number} [o.maintenant]
 * @param {number} [o.debitParMinute]
 */
export function relaisInvites({ db, depot, lireEtat, ecrireEtat, adresseRelais, maintenant = () => Date.now(),
  debitParMinute = entier(process.env.COMET_BOX_INVITES_DEBIT, 120, 100_000) }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS box_invitations (
      id         TEXT PRIMARY KEY,          -- 8 octets aléatoires : désigne l'invitation au propriétaire
      h_code     TEXT NOT NULL UNIQUE,      -- empreinte du code ; le code lui-même n'est jamais gardé
      nom        TEXT NOT NULL,             -- ce que le propriétaire a écrit (« Léa »), pour s'y retrouver
      quota      INTEGER NOT NULL,          -- octets en attente, toutes boîtes de l'invitation confondues
      boites_max INTEGER NOT NULL,
      expire_a   TEXT,                      -- au-delà : plus de NOUVELLE boîte ; NULL = sans échéance
      cree_a     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS box_boites_invites (
      boite      TEXT PRIMARY KEY,
      invitation TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_box_boites_invites ON box_boites_invites(invitation);
  `);
  if (!db.prepare('PRAGMA table_info(box_boites_invites)').all().some((c) => c.name === 'garde')) {
    db.exec('ALTER TABLE box_boites_invites ADD COLUMN garde INTEGER NOT NULL DEFAULT 0');
  }

  const ouvertA = () => (lireEtat('ouvert_a') === 'invites' ? 'invites' : 'moi');
  function reglerOuverture(v) {
    if (!OUVERTURES.includes(v)) throw new Error('Réglage inconnu (moi ou invites).');
    ecrireEtat('ouvert_a', v);
    return { ouvertA: v };
  }

  const invitationDe = (boite) => (HEX64.test(String(boite))
    ? db.prepare('SELECT i.* FROM box_boites_invites b JOIN box_invitations i ON i.id = b.invitation WHERE b.boite = ?').get(boite)
    : null) || null;
  const boitesOuvertes = (id) => db.prepare(`SELECT COUNT(*) AS n FROM box_boites_invites b
    JOIN depot_boites d ON d.boite = b.boite WHERE b.invitation = ? AND d.revoquee = 0`).get(id).n;
  const espaceUtilise = (id) => db.prepare(`SELECT COALESCE(SUM(d.utilise), 0) AS n FROM box_boites_invites b
    JOIN depot_boites d ON d.boite = b.boite WHERE b.invitation = ?`).get(id).n;
  /** La boîte de sauvegarde encore ouverte de cette invitation, ou undefined. */
  const sauvegardeDe = (id) => db.prepare(`SELECT d.boite, d.utilise FROM box_boites_invites b
    JOIN depot_boites d ON d.boite = b.boite WHERE b.invitation = ? AND b.garde = 1 AND d.revoquee = 0`).get(id);

  // Débit : une fenêtre d'une minute par invitation, en mémoire (une box redémarrée repart à zéro).
  const fenetres = new Map();
  // Le débit se règle aussi depuis le panneau de la box (box_etat 'invites_debit').
  const debit = () => entier(lireEtat('invites_debit'), debitParMinute, 100_000);
  function debitDepasse(id) {
    const minute = Math.floor(maintenant() / 60_000);
    const f = fenetres.get(id);
    if (!f || f.minute !== minute) { fenetres.set(id, { minute, n: 1 }); return false; }
    f.n += 1;
    return f.n > debit();
  }

  // ── Quotas : individuels ou collectif ──────────────────────────────────────
  const modeQuota = () => (lireEtat('quota_mode') === 'collectif' ? 'collectif' : 'individuel');
  const quotaCollectif = () => entier(lireEtat('quota_collectif'), QUOTA_COLLECTIF_DEFAUT, QUOTA_MAX);
  const espaceTousInvites = () => db.prepare(`SELECT COALESCE(SUM(d.utilise), 0) AS n FROM box_boites_invites b
    JOIN depot_boites d ON d.boite = b.boite`).get().n;
  /** La place qu'une invitation peut occuper au plus, selon le mode choisi. */
  const plafond = (inv) => (modeQuota() === 'collectif' ? quotaCollectif() : inv.quota);

  /**
   * Recale le plafond des boîtes déjà ouvertes après un changement de quota : chaque boîte
   * a reçu le sien à sa création, et sans ce recalage, relever le plafond d'une invitation
   * ne servirait à rien tant que l'invité n'ouvre pas de nouvelle boîte. Une boîte ordinaire
   * reste du transit (50 Mo au plus) ; la sauvegarde peut occuper tout le plafond.
   */
  function recalerBoites(id = null) {
    const invs = id ? db.prepare('SELECT * FROM box_invitations WHERE id = ?').all(id) : db.prepare('SELECT * FROM box_invitations').all();
    for (const inv of invs) {
      const max = plafond(inv);
      db.prepare(`UPDATE depot_boites SET quota = CASE WHEN (SELECT garde FROM box_boites_invites WHERE boite = depot_boites.boite) = 1
        THEN ? ELSE ? END WHERE boite IN (SELECT boite FROM box_boites_invites WHERE invitation = ?)`)
        .run(max, Math.min(depot.QUOTA_DEFAUT, max), inv.id);
    }
  }

  function quotas() {
    return { mode: modeQuota(), collectif: quotaCollectif(), utiliseParTous: espaceTousInvites(), debitParMinute: debit() };
  }

  /**
   * Règle le partage de la place. Passer en collectif ne touche à rien de ce qui est déjà
   * déposé : si l'espace commun est plus petit que ce qu'occupent déjà les invités, ils
   * peuvent encore relever et vider, mais plus rien n'entre jusqu'à repasser dessous.
   */
  function reglerQuotas({ mode, collectif, debitParMinute: d } = {}) {
    if (mode != null) {
      if (!MODES_QUOTA.includes(mode)) throw new Error('Mode de quota inconnu (individuel ou collectif).');
      ecrireEtat('quota_mode', mode);
    }
    if (collectif != null) {
      const n = Number(collectif);
      if (!Number.isSafeInteger(n) || n < QUOTA_MIN || n > QUOTA_MAX) throw new Error('Espace commun invalide : entre 10 Mo et 1 To.');
      ecrireEtat('quota_collectif', n);
    }
    if (d != null) {
      const n = Number(d);
      if (!Number.isSafeInteger(n) || n < 10 || n > 100_000) throw new Error('Débit invalide : entre 10 et 100 000 demandes par minute.');
      ecrireEtat('invites_debit', n);
    }
    if (mode != null || collectif != null) recalerBoites();
    return quotas();
  }

  /** Change le plafond, le nombre de boîtes ou le nom d'une invitation existante. */
  function modifierInvitation(reference, { quota, boitesMax, nom } = {}) {
    const id = String(reference || '');
    if (!HEX16.test(id) || !db.prepare('SELECT 1 FROM box_invitations WHERE id = ?').get(id)) throw new Error('Invitation inconnue.');
    if (quota != null) {
      const n = Number(quota);
      if (!Number.isSafeInteger(n) || n < QUOTA_MIN || n > 10 * 1024 ** 3) throw new Error('Plafond invalide : entre 10 Mo et 10 Go.');
      db.prepare('UPDATE box_invitations SET quota = ? WHERE id = ?').run(n, id);
      recalerBoites(id);
    }
    if (boitesMax != null) {
      const n = Number(boitesMax);
      if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) throw new Error('Nombre de boîtes invalide : entre 1 et 10 000.');
      db.prepare('UPDATE box_invitations SET boites_max = ? WHERE id = ?').run(n, id);
    }
    if (nom != null) {
      const libelle = String(nom).trim().slice(0, 80);
      if (!libelle) throw new Error('Le nom ne peut pas être vide.');
      db.prepare('UPDATE box_invitations SET nom = ? WHERE id = ?').run(libelle, id);
    }
    return listerInvitations().find((i) => i.reference === id);
  }

  /** Crée une invitation. Le code n'est rendu QU'ICI : la box n'en garde que l'empreinte. */
  function creerInvitation({ nom, quota, boitesMax, joursValidite } = {}) {
    const relais = adresseRelais();
    if (!relais) throw new Error('La box n\'est pas encore connectée au central.');
    const libelle = String(nom || '').trim().slice(0, 80);
    if (!libelle) throw new Error('Donnez un nom à l\'invitation (à qui elle est destinée).');
    const code = randomBytes(32).toString('hex');
    const id = randomBytes(8).toString('hex');
    const q = entier(quota, INVITATION_QUOTA_DEFAUT, 10 * 1024 ** 3);
    const max = entier(boitesMax, INVITATION_BOITES_DEFAUT, 10_000);
    const jours = Number(joursValidite) > 0 ? Math.min(Math.floor(Number(joursValidite)), 3650) : 0;
    const expire = jours ? new Date(maintenant() + jours * 86_400_000).toISOString() : null;
    db.prepare('INSERT INTO box_invitations (id, h_code, nom, quota, boites_max, expire_a, cree_a) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, sha(Buffer.from(code, 'hex')), libelle, q, max, expire, new Date(maintenant()).toISOString());
    // Ce que l'invité reçoit (en QR ou par message chiffré) : où ouvrir ses boîtes, et le code.
    // `reference`, pas `id` : la réponse du canal porte déjà l'`id` de la requête (box/index.js).
    return { reference: id, nom: libelle, quota: q, boitesMax: max, expire, invitation: { v: 1, relais, code } };
  }

  function listerInvitations() {
    return db.prepare('SELECT * FROM box_invitations ORDER BY cree_a').all().map((i) => ({
      reference: i.id, nom: i.nom, creeLe: i.cree_a, expire: i.expire_a,
      quota: i.quota, utilise: espaceUtilise(i.id), boites: boitesOuvertes(i.id), boitesMax: i.boites_max,
      // Ce que pèse sa sauvegarde (null : il n'en a pas). Le propriétaire le voit avant de retirer.
      sauvegarde: sauvegardeDe(i.id)?.utilise ?? null,
    }));
  }

  /** Retire une invitation : le code ne vaut plus rien, ses boîtes sont fermées, leurs objets effacés. */
  function revoquerInvitation(reference) {
    const id = String(reference || '');
    if (!HEX16.test(String(id))) throw new Error('Invitation inconnue.');
    const boites = db.prepare('SELECT boite FROM box_boites_invites WHERE invitation = ?').all(id).map((r) => r.boite);
    if (!db.prepare('SELECT 1 FROM box_invitations WHERE id = ?').get(id)) throw new Error('Invitation inconnue.');
    for (const b of boites) depot.fermerParHebergeur(b);
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM box_boites_invites WHERE invitation = ?').run(id);
      db.prepare('DELETE FROM box_invitations WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    fenetres.delete(id);
    return { retiree: true, boitesFermees: boites.length };
  }

  /** L'invitation que désigne ce code, si elle vaut encore pour ouvrir une boîte. */
  function invitationDuCode(code) {
    // Comparaison à temps constant contre une empreinte factice quand le code est mal formé.
    const h = HEX64.test(String(code)) ? sha(Buffer.from(code, 'hex')) : 'x'.repeat(64);
    const inv = db.prepare('SELECT * FROM box_invitations WHERE h_code = ?').get(h);
    if (!inv || !egal(inv.h_code, h)) return null;
    if (inv.expire_a && Date.parse(inv.expire_a) <= maintenant()) return null;
    return inv;
  }

  const refus = (e) => (e && Number.isInteger(e.statut)
    ? { statut: e.statut, corps: { error: e.message } }
    : { statut: 500, corps: { error: 'Erreur.' } });

  function creer({ autorisation, corps }) {
    if (ouvertA() !== 'invites') return introuvable();
    const inv = invitationDuCode(presente(autorisation, 'Invitation'));
    if (!inv) return introuvable();
    if (debitDepasse(inv.id)) return { statut: 429, corps: { error: 'Trop de demandes, réessayez dans une minute.' } };
    if (boitesOuvertes(inv.id) >= inv.boites_max) return { statut: 429, corps: { error: 'Cette invitation a ouvert toutes les boîtes permises.' } };
    const garde = corps?.garde === true;
    // Une seule sauvegarde par invitation : une seconde doublerait la place prise sans rien
    // protéger de plus. Pour repartir de zéro, l'invité ferme d'abord l'ancienne.
    if (garde && sauvegardeDe(inv.id)) return { statut: 409, corps: { error: 'Une sauvegarde est déjà ouverte pour cette invitation.' } };
    const max = plafond(inv);
    const quota = garde ? Math.min(Number(corps?.quota) || max, max) : Math.min(Number(corps?.quota) || depot.QUOTA_DEFAUT, max);
    const r = depot.creerBoite({
      boite: corps?.boite, empreintes: corps?.empreintes, quota, createur: `invitation:${inv.id}`,
      ...(garde ? { quotaMax: max } : {}),
    });
    db.prepare('INSERT INTO box_boites_invites (boite, invitation, garde) VALUES (?, ?, ?)').run(r.boite, inv.id, garde ? 1 : 0);
    // `garde: true` dans la réponse : l'appareil sait que cette box connaît la sauvegarde. Une box
    // plus ancienne ignorerait la demande et ouvrirait une boîte de transit (30 jours) — l'appareil
    // la refermerait plutôt que d'y croire sa sauvegarde à l'abri.
    return { statut: 200, corps: { ...r, ...(garde ? { garde: true } : {}) } };
  }

  function deposerChezInvite(inv, { boite, objet, autorisation, corps }) {
    if (ouvertA() !== 'invites') return introuvable();
    const secret = presente(autorisation, 'Depot');
    depot.verifierDroit(boite, 'depot', secret);
    if (debitDepasse(inv.id)) return { statut: 429, corps: { error: 'Trop de demandes, réessayez dans une minute.' } };
    // Un redépôt identique ne prend pas de place : ne pas le refuser parce que l'invitation est pleine.
    const dejaVu = db.prepare(`SELECT 1 FROM depot_objets WHERE boite = ? AND objet = ?
                               UNION ALL SELECT 1 FROM depot_tombes WHERE boite = ? AND objet = ?`).get(boite, objet, boite, objet);
    const taille = Buffer.from(String(corps?.chiffre || ''), 'base64').length;
    if (!dejaVu) {
      if (modeQuota() === 'collectif') {
        if (espaceTousInvites() + taille > quotaCollectif()) return { statut: 507, corps: { error: 'Espace commun des invités plein.' } };
      } else if (espaceUtilise(inv.id) + taille > inv.quota) return { statut: 507, corps: { error: 'Invitation pleine.' } };
    }
    const garde = !!db.prepare('SELECT garde FROM box_boites_invites WHERE boite = ?').get(boite)?.garde;
    return { statut: 200, corps: depot.deposer({ boite, secret, objet, chiffre: corps?.chiffre, sansEcheance: garde }) };
  }

  /**
   * Une demande arrivée par le relais du central. `m.op` absent = un dépôt (forme de l'étape 3,
   * celle qu'envoie un central plus ancien).
   */
  function traiter(m) {
    const op = m.op || 'deposer';
    const boite = String(m.boite || '');
    try {
      if (op === 'creer') return creer(m);
      const inv = invitationDe(boite);
      if (op === 'deposer') {
        const objet = m.objet ?? m.corps?.objet;
        if (inv) return deposerChezInvite(inv, { boite, objet, autorisation: m.autorisation, corps: m.corps });
        // Une boîte du propriétaire : le dépôt, et lui seul, comme à l'étape 3.
        return { statut: 200, corps: depot.deposer({ boite, secret: presente(m.autorisation, 'Depot'), objet, chiffre: m.corps?.chiffre }) };
      }
      // Lire, effacer, tourner, fermer : seulement les boîtes d'un invité. Celles du propriétaire
      // se relèvent chez la box, jamais à travers le relais.
      if (!inv) return introuvable();
      const droit = { lire: 'lecture', supprimer: 'suppression', tourner: 'gestion', fermer: 'gestion' }[op];
      if (!droit) return introuvable();
      const secret = presente(m.autorisation, droit[0].toUpperCase() + droit.slice(1));
      depot.verifierDroit(boite, droit, secret);
      if (debitDepasse(inv.id)) return { statut: 429, corps: { error: 'Trop de demandes, réessayez dans une minute.' } };
      if (op === 'lire') {
        const limite = Math.min(Number(m.query?.limite) || LECTURE_RELAYEE_MAX, LECTURE_RELAYEE_MAX);
        return { statut: 200, corps: depot.lire({ boite, secret, apres: m.query?.apres, limite }) };
      }
      if (op === 'supprimer') return { statut: 200, corps: depot.supprimer({ boite, secret, objet: m.objet }) };
      if (op === 'tourner') return { statut: 200, corps: depot.tourner({ boite, secret, empreintes: m.corps?.empreintes }) };
      return { statut: 200, corps: depot.fermer({ boite, secret }) };
    } catch (e) {
      return refus(e);
    }
  }

  return { ouvertA, reglerOuverture, creerInvitation, listerInvitations, revoquerInvitation, traiter, quotas, reglerQuotas, modifierInvitation };
}
