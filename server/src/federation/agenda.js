// Fédération — inviter à un événement une personne d'un autre serveur (docs/agenda-entre-serveurs.md).
//
// L'événement reste chez son organisateur (A), qui pousse son état entier au serveur de chaque
// personne invitée (B). B en garde une copie et renvoie la réponse. Aucun des deux ne lit le titre,
// la description ni le lieu ; la signature de l'organisateur traverse sans être vérifiée ici : c'est
// l'appareil qui en juge.
import { db } from '../db.js';
import { notifyUser } from '../ws.js';
import './schema.js';
import { decouper, estDomaineDistant, DOMAINE_VALIDE, LIMITES } from './config.js';
import { ErreurFederation, appelSigne, saitFaire } from './pairs.js';
import { compteLocal, adresseDe, raisonLisible } from './service.js';
import { membreDistant, texte } from './fichiers.js';
import { AppError } from '../util/errors.js';
import { fuseauConnu, jourExiste as jourValide, msDuMur, murDeMs, occurrencesDe, occurrenceARappeler, instantDe, murIci } from '../services/agenda-occurrences.js';

export const CAPACITE_AGENDA = 'agenda';

const colonne = (table, col, ddl) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
};
colonne('events', 'uid', 'TEXT');                    // tiré par l'appareil : l'identifiant hors de ce serveur
colonne('events', 'fuseau', 'TEXT');
colonne('events', 'signature', 'TEXT');              // JSON { v, cle, sig, le }
colonne('events', 'revision', 'INTEGER NOT NULL DEFAULT 0');
colonne('events', 'revision_horaires', 'INTEGER NOT NULL DEFAULT 0'); // le dernier changement d'horaire
colonne('event_exceptions', 'signature', 'TEXT');
colonne('event_exceptions', 'cles_distantes', 'TEXT'); // JSON { adresse: clé enveloppée }

db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS uq_events_uid ON events(uid) WHERE uid IS NOT NULL;

  -- Chez A : les personnes d'autres serveurs invitées à nos événements. « annule » : à prévenir que
  -- c'est fini, puis à oublier (l'événement n'existe peut-être déjà plus).
  CREATE TABLE IF NOT EXISTS agenda_invites_distants (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id       INTEGER,
    uid            TEXT NOT NULL,
    organisateur   TEXT NOT NULL,              -- son adresse, telle que B la connaît
    adresse        TEXT NOT NULL,
    nom            TEXT,
    domaine        TEXT NOT NULL,
    cle            TEXT NOT NULL,              -- clé de l'événement, enveloppée pour cette personne
    statut         TEXT NOT NULL DEFAULT 'pending',
    parti          INTEGER NOT NULL DEFAULT 0, -- l'a retiré de son agenda : ne plus rien envoyer
    annule         INTEGER NOT NULL DEFAULT 0,
    revision       INTEGER NOT NULL DEFAULT 0, -- de l'annulation
    envoi          TEXT NOT NULL DEFAULT 'attente', -- attente | remis | echec
    jeton          INTEGER NOT NULL DEFAULT 0, -- change à chaque nouvel état à porter
    tentatives     INTEGER NOT NULL DEFAULT 0,
    prochain       INTEGER NOT NULL DEFAULT 0,
    depuis         INTEGER NOT NULL DEFAULT 0,
    raison         TEXT,
    UNIQUE (uid, adresse)
  );
  CREATE INDEX IF NOT EXISTS idx_agenda_invites_event ON agenda_invites_distants(event_id);
  CREATE INDEX IF NOT EXISTS idx_agenda_invites_envoi ON agenda_invites_distants(envoi, prochain);

  -- Quelle que soit la façon dont un événement disparaît (effacé, compte supprimé…), on prévient.
  CREATE TRIGGER IF NOT EXISTS agenda_evenement_efface AFTER DELETE ON events WHEN OLD.uid IS NOT NULL
  BEGIN
    DELETE FROM agenda_invites_distants WHERE event_id = OLD.id AND parti = 1;
    UPDATE agenda_invites_distants SET annule = 1, event_id = NULL, revision = MAX(OLD.revision + 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 999), envoi = 'attente',
      jeton = jeton + 1, tentatives = 0, prochain = 0, depuis = CAST(strftime('%s', 'now') AS INTEGER) * 1000, raison = NULL
      WHERE event_id = OLD.id;
  END;

  -- Chez B : les invitations reçues.
  CREATE TABLE IF NOT EXISTS agenda_invitations (
    membre_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    domaine          TEXT NOT NULL,
    uid              TEXT NOT NULL,
    adresse          TEXT NOT NULL,            -- celle du membre, telle que A la connaît
    organisateur     TEXT NOT NULL,
    organisateur_nom TEXT,
    revision         INTEGER NOT NULL,
    evenement        TEXT NOT NULL,            -- JSON
    fin              TEXT,                     -- NULL si l'événement se répète sans fin
    statut           TEXT NOT NULL DEFAULT 'pending',
    rappel           INTEGER NOT NULL DEFAULT 0,
    rappel_fait      TEXT,                     -- début de la dernière occurrence rappelée
    annule           INTEGER NOT NULL DEFAULT 0,
    reponse          TEXT,                     -- NULL | attente | remise | echec
    partie           INTEGER NOT NULL DEFAULT 0, -- retiré par le membre : à dire à A, puis à oublier
    jeton            INTEGER NOT NULL DEFAULT 0,
    tentatives       INTEGER NOT NULL DEFAULT 0,
    prochain         INTEGER NOT NULL DEFAULT 0,
    depuis           INTEGER NOT NULL DEFAULT 0,
    recu_le          INTEGER NOT NULL,
    PRIMARY KEY (membre_id, domaine, uid)
  );
  CREATE INDEX IF NOT EXISTS idx_agenda_invitations_reponse ON agenda_invitations(reponse, prochain);
`);

export const DISTANTS_MAX = 50;                 // par événement
const EXCEPTIONS_MAX = 200;
const INVITATIONS_MAX = 1000;                   // par membre, chez B
const INVITATIONS_PAR_DOMAINE = 200;
const INVITATIONS_GARANTIES = 20;
const CONTENU_MAX = 64 * 1024;
const PLACE_PAR_DOMAINE = 8 * 1024 * 1024;      // ce qu'un même serveur occupe chez un membre
const AFFICHE_PAR_DOMAINE = 8 * 1024 * 1024;    // contenus d'invitations sans réponse, par liste rendue
export const REPETITIONS = ['daily', 'weekly', 'monthly'];
const STATUTS = ['pending', 'accepted', 'declined'];

// ── Formes ──────────────────────────────────────────────────────────────────
const b64 = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9+/=:_-]+$/.test(v);
const entier = (v, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && v >= 0 && v <= max;
export const uidValide = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);
const murValide = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v) && jourValide(v.slice(0, 10));
const horaireValide = (d, f) => murValide(d) && murValide(f) && f >= d && msDuMur(f) - msDuMur(d) <= 366 * 86_400_000;
/** Un horaire enregistré, dans l'écriture que signe l'appareil (« 2027-03-10 09:00:00 » → « 2027-03-10T09:00 »). */
export const ecritureSignee = (v) => { const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2}(\.\d+)?)?$/.exec(String(v)); return m ? `${m[1]}T${m[2]}` : v; };
const couleurSure = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null);
export const signatureSure = (s) => (s?.v === 1 && b64(s.cle, 100) && b64(s.sig, 100) && entier(s.le) ? { v: 1, cle: s.cle, sig: s.sig, le: s.le } : null);
const contenuSur = (c) => (c && c.v === 1 && b64(c.ct, CONTENU_MAX) && b64(c.iv, 64) ? { v: 1, ct: c.ct, iv: c.iv } : null);
// Abîmée, une signature est gardée fausse plutôt qu'oubliée : l'appareil doit pouvoir s'en méfier.
const signatureRecue = (s) => (s === undefined || s === null ? null : signatureSure(s) || { v: 0 });
const lire = (json) => { try { return JSON.parse(json); } catch { return null; } };

const refus = (message, code, status = 400, plus = {}) => Object.assign(new AppError(message, { status, code }), { details: plus });

// ═══════════════════════════════ Côté A : l'organisateur ═══════════════════════════════

const distantsDe = (eventId) => db.prepare('SELECT * FROM agenda_invites_distants WHERE event_id = ? AND annule = 0 ORDER BY id').all(eventId);
export const aDesDistants = (eventId) => !!db.prepare('SELECT 1 FROM agenda_invites_distants WHERE event_id = ? AND annule = 0').get(eventId);

export const vueDistants = (eventId, pourOrganisateur) => distantsDe(eventId).map((d) => ({
  email: d.adresse, nom: d.nom || '', domaine: d.domaine, status: d.statut,
  ...(pourOrganisateur ? { envoi: d.parti ? 'remis' : d.envoi, raison: d.raison } : {}),
}));

/** Cette adresse est celle de quelqu'un d'un autre serveur. */
export const estDistante = (adresse) => { const p = decouper(adresse); return !!p && estDomaineDistant(p.domaine); };

/**
 * Contrôle les personnes d'autres serveurs demandées par l'appareil, AVANT d'enregistrer quoi que ce
 * soit. Demande à chaque serveur nouveau s'il sait recevoir une invitation.
 */
export async function preparerDistants(brut, { proprietaire, eventId = null }) {
  if (!Array.isArray(brut) || brut.length > DISTANTS_MAX) throw refus(`Au plus ${DISTANTS_MAX} personnes d’autres serveurs par événement.`, 'distants_invalides');
  if (brut.length && !adresseDe(proprietaire)) throw refus('Votre compte n’a pas d’adresse joignable depuis les autres serveurs.', 'sans_adresse');
  const deja = new Set(eventId ? distantsDe(eventId).map((d) => d.adresse) : []);
  const liste = new Map();
  for (const x of brut) {
    const adresse = decouper(x?.email)?.adresse;
    const m = adresse && membreDistant(adresse);
    if (!m) throw refus(`Aucun membre Crymios connu à l’adresse ${texte(String(x?.email || ''), 120)}.`, 'distant_inconnu', 400, { adresse: texte(String(x?.email || ''), 320) });
    if (!b64(x.cle, 2000)) throw refus('Contenu chiffré : clé invalide.', 'chiffre_invalide');
    liste.set(m.email, { adresse: m.email, nom: texte(m.display_name, 80), domaine: m.distant_domaine, cle: x.cle });
  }
  const nouveaux = new Map([...liste.values()].filter((d) => !deja.has(d.adresse)).map((d) => [d.domaine, d.adresse]));
  await Promise.all([...nouveaux].map(async ([domaine, adresse]) => {
    let sait;
    try { sait = await saitFaire(domaine, CAPACITE_AGENDA); } catch (e) {
      const suspendu = e instanceof ErreurFederation && ['bloque', 'cle_changee'].includes(e.code);
      throw refus(suspendu ? e.message : `Le serveur ${domaine} ne répond pas pour l’instant : réessayez plus tard.`, 'distant_injoignable', 502, { domaine, adresse });
    }
    if (!sait) throw refus(`Le serveur ${domaine} n’est pas encore à jour : il ne sait pas recevoir d’invitation.`, 'distant_ancien', 409, { domaine, adresse });
  }));
  return [...liste.values()];
}

/** Les champs signés par l'appareil, à enregistrer avec l'événement. `demande` : le corps reçu. */
export function champsSignes(demande, { debut, fin, chiffre }) {
  if (!chiffre) throw refus('Un événement partagé avec un autre serveur doit être chiffré.', 'chiffre_requis');
  if (!uidValide(demande.uid)) throw refus('Identifiant d’événement invalide.', 'uid_invalide');
  const signature = signatureSure(demande.signature);
  if (!signature) throw refus('La signature de cet événement est mal formée.', 'signature_invalide');
  if (!horaireValide(debut, fin)) throw refus('Horaire invalide : la fin doit suivre le début.', 'horaire_invalide');
  if (demande.fuseau && !fuseauConnu(demande.fuseau)) throw refus('Fuseau horaire inconnu.', 'horaire_invalide');
  return { uid: demande.uid, fuseau: demande.fuseau || null, signature: JSON.stringify(signature) };
}

const aPorter = `envoi = 'attente', jeton = jeton + 1, tentatives = 0, prochain = 0, raison = NULL`;

/**
 * Après l'enregistrement d'un événement : la liste des personnes d'autres serveurs devient `liste`
 * (`null` : inchangée), et chacune recevra le nouvel état. `horaires` : ils ont changé, la réponse est
 * redemandée. À appeler dans la même tâche que l'enregistrement.
 */
export function enregistrerDistants(eventId, liste, { horaires = false } = {}) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!e?.uid) return;
  const maintenant = Date.now();
  // L'heure, et non un simple compteur : après une base restaurée d'une sauvegarde, le compteur
  // reculerait, et l'autre serveur prendrait chaque changement pour un avis en retard.
  const revision = Math.max(e.revision + 1, maintenant);
  db.prepare('UPDATE events SET revision = ?, revision_horaires = CASE WHEN ? THEN ? ELSE revision_horaires END WHERE id = ?').run(revision, horaires ? 1 : 0, revision, eventId);
  if (liste) {
    const de = adresseDe(db.prepare('SELECT * FROM users WHERE id = ?').get(e.owner_id)) || '';
    const gardees = new Set(liste.map((d) => d.adresse));
    for (const d of distantsDe(eventId)) {
      if (gardees.has(d.adresse)) continue;
      if (d.parti) db.prepare('DELETE FROM agenda_invites_distants WHERE id = ?').run(d.id);
      else db.prepare(`UPDATE agenda_invites_distants SET annule = 1, event_id = NULL, revision = ?, depuis = ?, ${aPorter} WHERE id = ?`).run(revision, maintenant, d.id);
    }
    for (const d of liste) {
      db.prepare(`INSERT INTO agenda_invites_distants (event_id, uid, organisateur, adresse, nom, domaine, cle, depuis) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (uid, adresse) DO UPDATE SET event_id = excluded.event_id, organisateur = excluded.organisateur, nom = excluded.nom, cle = excluded.cle,
          statut = CASE WHEN annule = 1 THEN 'pending' ELSE statut END, annule = 0`)
        .run(eventId, e.uid, de, d.adresse, d.nom || null, d.domaine, d.cle, maintenant);
    }
  }
  if (horaires) db.prepare("UPDATE agenda_invites_distants SET statut = 'pending' WHERE event_id = ? AND parti = 0").run(eventId);
  db.prepare(`UPDATE agenda_invites_distants SET depuis = ?, ${aPorter} WHERE event_id = ? AND parti = 0`).run(maintenant, eventId);
  reveiller();
}

/** Les clés d'une occurrence modifiée, pour les seules personnes invitées à l'événement. */
export function clesDException(eventId, brut) {
  const invites = new Set(distantsDe(eventId).map((d) => d.adresse));
  const cles = {};
  for (const x of Array.isArray(brut) ? brut.slice(0, DISTANTS_MAX) : []) {
    const a = decouper(x?.email)?.adresse;
    if (a && invites.has(a) && b64(x.cle, 2000)) cles[a] = x.cle;
  }
  return JSON.stringify(cles);
}

function etatPour(d) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(d.event_id);
  const c = contenuSur(lire(e?.chiffre));
  if (!e || !c) return null;
  const exceptions = db.prepare('SELECT * FROM event_exceptions WHERE event_id = ? ORDER BY occ_date DESC LIMIT ?').all(e.id, EXCEPTIONS_MAX).map((x) => {
    if (x.cancelled) return { date: x.occ_date, annulee: true };
    const cle = lire(x.cles_distantes)?.[d.adresse] || null;
    return {
      date: x.occ_date, annulee: false, debut: x.starts_at, fin: x.ends_at, couleur: x.color,
      chiffre: cle ? contenuSur(lire(x.chiffre)) : null, cle, signature: lire(x.signature),
    };
  });
  return {
    uid: e.uid, revision: e.revision, debut: e.starts_at, fin: e.ends_at, jour: !!e.all_day, fuseau: e.fuseau, couleur: e.color,
    rappel: e.reminder_minutes || 0, recurrence: e.recurrence || null, jusqua: e.recurrence_until || null,
    chiffre: c, cle: d.cle, signature: lire(e.signature), exceptions,
  };
}

/** B rend la réponse de la personne invitée. */
export function recevoirReponse(emetteur, o) {
  if (o?.v !== 1 || !uidValide(o.uid) || ![...STATUTS, 'partie'].includes(o.statut) || !entier(o.revision)) throw new ErreurFederation('Réponse illisible.', 'requete');
  const de = decouper(o.de);
  if (!de || de.domaine !== emetteur) throw new ErreurFederation(`La réponse doit venir d’une adresse de ${emetteur}.`, 'usurpation', 403);
  const d = db.prepare('SELECT d.*, e.owner_id, e.revision_horaires FROM agenda_invites_distants d JOIN events e ON e.id = d.event_id WHERE d.uid = ? AND d.adresse = ? AND d.annule = 0').get(o.uid, de.adresse);
  const org = compteLocal(o.pour);
  if (!d || !org || org.id !== d.owner_id) throw new ErreurFederation('Invitation introuvable.', 'introuvable', 404);
  if (o.statut === 'partie') db.prepare("UPDATE agenda_invites_distants SET statut = 'declined', parti = 1, envoi = 'remis', jeton = jeton + 1, raison = NULL WHERE id = ?").run(d.id);
  // Réponse à un horaire qui a changé depuis : elle ne vaut plus, la nouvelle demande est en route.
  else if (o.revision < d.revision_horaires || d.parti) return { ok: true, perime: true };
  else db.prepare('UPDATE agenda_invites_distants SET statut = ? WHERE id = ?').run(o.statut, d.id);
  notifyUser(d.owner_id, { type: 'agenda:reponse' });
  return { ok: true };
}

// ═══════════════════════════════ Côté B : la personne invitée ═══════════════════════════════

/** Ce qu'on garde d'un événement reçu : la forme est contrôlée, le contenu reste opaque. Null : à refuser. */
export function evenementSur(v) {
  if (!v || !uidValide(v.uid) || !entier(v.revision) || !horaireValide(v.debut, v.fin)) return null;
  const chiffre = contenuSur(v.chiffre);
  if (!chiffre || !b64(v.cle, 2000)) return null;
  const recurrence = REPETITIONS.includes(v.recurrence) ? v.recurrence : null;
  if (v.exceptions !== undefined && (!Array.isArray(v.exceptions) || v.exceptions.length > EXCEPTIONS_MAX)) return null;
  const exceptions = {};
  for (const x of recurrence ? v.exceptions || [] : []) {
    if (!jourValide(x?.date)) return null;
    if (x.annulee === true) { exceptions[x.date] = { annulee: true }; continue; }
    if (!horaireValide(x.debut, x.fin)) return null;
    const c = contenuSur(x.chiffre);
    exceptions[x.date] = {
      annulee: false, debut: x.debut, fin: x.fin, couleur: couleurSure(x.couleur),
      chiffre: c && b64(x.cle, 2000) ? { ...c, cle: x.cle } : null, signature: signatureRecue(x.signature),
    };
  }
  return {
    debut: v.debut, fin: v.fin, jour: v.jour === true,
    fuseau: typeof v.fuseau === 'string' && /^[A-Za-z0-9_+/-]{1,64}$/.test(v.fuseau) ? v.fuseau : null,
    couleur: couleurSure(v.couleur) || '#4f46e5', recurrence, jusqua: recurrence && jourValide(v.jusqua) ? v.jusqua : null,
    chiffre: { ...chiffre, cle: v.cle }, signature: signatureRecue(v.signature), exceptions,
  };
}
const HORAIRES = ['debut', 'fin', 'jour', 'fuseau', 'recurrence', 'jusqua'];

function membreDe(pour) {
  const u = compteLocal(pour);
  if (!u) throw new ErreurFederation('Compte inconnu sur ce serveur.', 'inconnu', 404);
  return u;
}

function faireDeLaPlace(membreId, domaine) {
  const compter = () => db.prepare('SELECT COUNT(*) AS tous, COALESCE(SUM(domaine = ?), 0) AS siens FROM agenda_invitations WHERE membre_id = ?').get(domaine, membreId);
  const plein = (n) => n.siens >= INVITATIONS_PAR_DOMAINE || (n.tous >= INVITATIONS_MAX && n.siens >= INVITATIONS_GARANTIES);
  if (!plein(compter())) return;
  // Ce qui est annulé, ou passé depuis un mois sans avoir été accepté, ne sert plus à personne.
  const limite = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 16);
  db.prepare("DELETE FROM agenda_invitations WHERE membre_id = ? AND partie = 0 AND (annule = 1 OR (statut <> 'accepted' AND fin IS NOT NULL AND fin < ?))").run(membreId, limite);
  if (plein(compter())) throw new ErreurFederation('Ce compte a reçu trop d’invitations d’autres serveurs.', 'trop', 413);
}

export function recevoirInvitation(emetteur, o) {
  if (o?.v !== 1) throw new ErreurFederation('Invitation illisible.', 'requete');
  const de = decouper(o.de?.adresse);
  if (!de || de.domaine !== emetteur) throw new ErreurFederation(`L’organisateur doit être une adresse de ${emetteur}.`, 'usurpation', 403);
  const ev = evenementSur(o.evenement);
  if (!ev) throw new ErreurFederation('Événement mal formé.', 'requete');
  const u = membreDe(o.pour);
  const { uid, revision } = o.evenement;
  const avant = db.prepare('SELECT * FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid = ?').get(u.id, emetteur, uid);
  if (avant && avant.organisateur !== de.adresse) throw new ErreurFederation('Cet événement a un autre organisateur.', 'usurpation', 403);
  // Doublon, retard, ou événement que la personne vient de retirer : rien à faire.
  if (avant?.partie) return { ok: true };
  if (avant && revision <= avant.revision) return { ok: true, statut: avant.statut };
  if (!avant) faireDeLaPlace(u.id, emetteur);
  const contenu = JSON.stringify(ev);
  const { place } = db.prepare('SELECT COALESCE(SUM(LENGTH(evenement)), 0) AS place FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid <> ?').get(u.id, emetteur, uid);
  if (place + contenu.length > PLACE_PAR_DOMAINE) throw new ErreurFederation('Ce compte a reçu trop d’invitations d’autres serveurs.', 'trop', 413);
  const ancien = avant && lire(avant.evenement);
  const redemander = !avant || avant.annule || HORAIRES.some((k) => ancien?.[k] !== ev[k]);
  const fin = ev.recurrence ? (ev.jusqua ? `${ev.jusqua}T23:59` : null) : ev.fin;
  const nom = texte(o.de?.nom, 80) || null;
  if (!avant) {
    db.prepare(`INSERT INTO agenda_invitations (membre_id, domaine, uid, adresse, organisateur, organisateur_nom, revision, evenement, fin, rappel, recu_le)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(u.id, emetteur, uid, decouper(o.pour).adresse, de.adresse, nom, revision, contenu, fin, rappelSur(o.evenement.rappel), Date.now());
  } else {
    db.prepare(`UPDATE agenda_invitations SET adresse = ?, organisateur_nom = ?, revision = ?, evenement = ?, fin = ?, annule = 0
      ${redemander ? ", statut = 'pending', reponse = NULL, jeton = jeton + 1, rappel_fait = NULL" : ''} WHERE membre_id = ? AND domaine = ? AND uid = ?`)
      .run(decouper(o.pour).adresse, nom, revision, contenu, fin, u.id, emetteur, uid);
  }
  notifyUser(u.id, { type: 'agenda:invitation', ...(redemander ? { de: de.adresse } : {}) });
  return { ok: true, statut: redemander ? 'pending' : avant.statut };
}

export function recevoirAnnulation(emetteur, o) {
  if (o?.v !== 1 || !uidValide(o.uid) || !entier(o.revision)) throw new ErreurFederation('Annulation illisible.', 'requete');
  const u = membreDe(o.pour);
  const cle = [u.id, emetteur, o.uid];
  const r = db.prepare('SELECT * FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid = ?').get(...cle);
  if (!r || o.revision < r.revision) return { ok: true };
  // Acceptée, elle reste visible, barrée : la personne comptait dessus.
  if (r.statut === 'accepted' && !r.partie) db.prepare('UPDATE agenda_invitations SET annule = 1, revision = ?, reponse = NULL, jeton = jeton + 1 WHERE membre_id = ? AND domaine = ? AND uid = ?').run(o.revision, ...cle);
  else db.prepare('DELETE FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid = ?').run(...cle);
  notifyUser(u.id, { type: 'agenda:invitation' });
  return { ok: true };
}

export const rappelSur = (v) => (entier(v, 40_320) ? v : 0);

const vueInvitation = (r, ev, occ = null) => {
  const x = occ?.exception;
  return {
    id: `d:${r.domaine}:${r.uid}`, title: '', description: '', location: '',
    // Occurrence modifiée dont le contenu n'a pas pu être rechiffré pour nous : celui de la série.
    chiffre: x?.chiffre || ev.chiffre, signature: x ? x.signature : ev.signature,
    origine: null, startsAt: occ?.debut || ev.debut, endsAt: occ?.fin || ev.fin, allDay: ev.jour,
    color: x?.couleur || ev.couleur, reminderMinutes: r.rappel, isConference: false, roomId: null, room: null,
    recurrence: ev.recurrence, recurrenceUntil: ev.jusqua, isOccurrence: !!occ?.date,
    ...(occ?.date ? { occurrenceDate: occ.date } : {}), ...(x ? { isException: true, contenuDeSerie: !x.chiffre } : {}),
    seriesStartsAt: ev.debut, seriesEndsAt: ev.fin, ownerId: null, isOwner: false, invitees: [], distants: [],
    myStatus: r.statut, uid: r.uid, fuseau: ev.fuseau, distant: { domaine: r.domaine },
    organisateur: { email: r.organisateur, nom: r.organisateur_nom || '' }, annule: !!r.annule,
  };
};

const JOUR = 86_400_000;
/** Les invitations de `userId` qui touchent [de, a] (ms au mur), à un jour près : l'appareil convertit les fuseaux. */
export function listerInvitations(userId, de, a) {
  const out = [];
  const affiche = new Map(); // domaine → taille de ce qui est déjà rendu, tel qu'il partira
  for (const r of db.prepare('SELECT * FROM agenda_invitations WHERE membre_id = ? AND partie = 0 ORDER BY recu_le, rowid').all(userId)) {
    const ev = lire(r.evenement);
    if (!ev) continue;
    // Tout est répété à chaque occurrence, pas seulement le contenu : un serveur qui remplit l'agenda
    // de séries (chaque jour, un an chacune) rendrait la liste impossible à envoyer. On compte donc
    // l'élément entier, un par un. Ce que la personne a accepté est toujours rendu.
    let taille = affiche.get(r.domaine) || 0;
    const vues = [];
    for (const occ of occurrencesDe({ ...ev, repetition: ev.recurrence }, ev.exceptions, de - JOUR, a + JOUR)) {
      const v = vueInvitation(r, ev, occ);
      if (r.statut !== 'accepted') { taille += JSON.stringify(v).length; if (taille > AFFICHE_PAR_DOMAINE) break; }
      vues.push(v);
    }
    if (r.statut !== 'accepted') { if (taille > AFFICHE_PAR_DOMAINE) continue; affiche.set(r.domaine, taille); }
    out.push(...vues);
  }
  return out;
}

const invitation = (userId, domaine, uid) => (DOMAINE_VALIDE.test(String(domaine)) && uidValide(uid)
  ? db.prepare('SELECT * FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid = ? AND partie = 0').get(userId, domaine, uid) : null);

/** Répondre, ou choisir son rappel. Null : introuvable. */
export function modifierInvitation(userId, domaine, uid, { status, reminderMinutes, vu }) {
  const r = invitation(userId, domaine, uid);
  if (!r) return null;
  const cle = [userId, domaine, uid];
  if (status !== undefined) {
    if (!STATUTS.includes(status)) throw refus('Statut invalide', 'statut_invalide');
    if (r.annule) throw new AppError('Cet événement a été annulé par son organisateur.', { status: 409, code: 'annule' });
    // `vu` : l'horaire que la personne avait sous les yeux. Il a pu changer depuis.
    const ev = vu && lire(r.evenement);
    if (ev && [[vu.startsAt, ev.debut], [vu.endsAt, ev.fin], [vu.recurrence, ev.recurrence], [vu.recurrenceUntil, ev.jusqua]].some(([x, y]) => (x || null) !== (y || null))) {
      throw new AppError('L’horaire de cette invitation vient de changer : vérifiez-le, puis répondez de nouveau.', { status: 409, code: 'horaire_change' });
    }
    if (status !== r.statut || r.reponse === 'echec') {
      db.prepare("UPDATE agenda_invitations SET statut = ?, reponse = 'attente', jeton = jeton + 1, tentatives = 0, prochain = 0, depuis = ? WHERE membre_id = ? AND domaine = ? AND uid = ?").run(status, Date.now(), ...cle);
      reveiller();
    }
  }
  if (reminderMinutes !== undefined) db.prepare('UPDATE agenda_invitations SET rappel = ?, rappel_fait = NULL WHERE membre_id = ? AND domaine = ? AND uid = ?').run(rappelSur(reminderMinutes), ...cle);
  const apres = invitation(...cle);
  return vueInvitation(apres, lire(apres.evenement));
}

export function retirerInvitation(userId, domaine, uid) {
  const r = invitation(userId, domaine, uid);
  if (!r) return false;
  const cle = [userId, domaine, uid];
  if (r.annule) db.prepare('DELETE FROM agenda_invitations WHERE membre_id = ? AND domaine = ? AND uid = ?').run(...cle);
  else {
    db.prepare("UPDATE agenda_invitations SET partie = 1, statut = 'declined', reponse = 'attente', jeton = jeton + 1, tentatives = 0, prochain = 0, depuis = ? WHERE membre_id = ? AND domaine = ? AND uid = ?").run(Date.now(), ...cle);
    reveiller();
  }
  return true;
}

/** Les rappels dus : { membreId, domaine, uid, debut, jour, fuseau (s'il n'est pas celui d'ici), rappel, organisateur }. */
export function invitationsARappeler(maintenant = Date.now()) {
  const dus = [];
  for (const r of db.prepare("SELECT * FROM agenda_invitations WHERE statut = 'accepted' AND annule = 0 AND partie = 0 AND rappel > 0").all()) {
    const ev = lire(r.evenement);
    if (!ev) continue;
    const fuseau = ev.jour ? null : ev.fuseau;
    const o = occurrenceARappeler({ ...ev, repetition: ev.recurrence }, ev.exceptions, { rappel: r.rappel, fait: r.rappel_fait, fuseau, maintenant });
    if (!o) continue;
    const memeHeure = !fuseau || murIci(instantDe(o.debut, fuseau)) === o.debut;
    dus.push({ membreId: r.membre_id, domaine: r.domaine, uid: r.uid, debut: o.debut, jour: ev.jour, fuseau: memeHeure ? null : ev.fuseau, rappel: r.rappel, organisateur: r.organisateur });
  }
  return dus;
}
export const marquerRappel = (r) => db.prepare('UPDATE agenda_invitations SET rappel_fait = ? WHERE membre_id = ? AND domaine = ? AND uid = ?').run(r.debut, r.membreId, r.domaine, r.uid);

// ═══════════════════════════════ La file ═══════════════════════════════
// Pas de copie de ce qui doit partir : chaque ligne dit qu'elle a quelque chose à porter, et c'est
// son état du moment qui part. Un changement pendant l'envoi (`jeton`) la garde en file.
const delaiApres = (n) => Math.min(30_000 * 2 ** n, 3600_000);
const enCours = new Map(); // domaine → sa file en train d'avancer
const FILES_MAX = 20;
const DEFINITIFS = [400, 403, 404, 413];

const reveiller = () => { setImmediate(() => { traiterAgenda().catch((e) => console.error('[federation] agenda :', e.message)); }); };

export function traiterAgenda() {
  const t = Date.now();
  const dus = db.prepare(`SELECT domaine, MIN(prochain) AS quand FROM (
      SELECT domaine, prochain FROM agenda_invites_distants WHERE envoi = 'attente' AND prochain <= ?
      UNION ALL SELECT domaine, prochain FROM agenda_invitations WHERE reponse = 'attente' AND prochain <= ?
    ) GROUP BY domaine ORDER BY quand`).all(t, t);
  for (const { domaine } of dus) {
    if (enCours.size >= FILES_MAX) break;
    if (!enCours.has(domaine)) enCours.set(domaine, porterTous(domaine).finally(() => enCours.delete(domaine)));
  }
  return Promise.all(enCours.values());
}

async function porterTous(domaine) {
  for (;;) {
    const t = Date.now();
    const d = db.prepare("SELECT * FROM agenda_invites_distants WHERE domaine = ? AND envoi = 'attente' AND prochain <= ? ORDER BY prochain, id LIMIT 1").get(domaine, t);
    if (d) { await porterEtat(d); continue; }
    const r = db.prepare("SELECT * FROM agenda_invitations WHERE domaine = ? AND reponse = 'attente' AND prochain <= ? ORDER BY prochain, recu_le LIMIT 1").get(domaine, t);
    if (!r) return;
    await porterReponse(r);
  }
}

// { remis } | { echec: raison } | { plusTard: raison }
async function porter(domaine, chemin, charge, depuis) {
  try {
    if (Buffer.byteLength(JSON.stringify(charge)) > LIMITES.corpsMax - 1024) return { echec: 'Cet événement est trop volumineux pour être envoyé à un autre serveur.' };
    const { statut, json } = await appelSigne(domaine, chemin, charge);
    if (statut === 200) return { remis: true, statut: json?.statut };
    if (DEFINITIFS.includes(statut)) {
      return { echec: json?.code === 'inconnu' ? `Aucun compte à cette adresse sur ${domaine}.`
        : json?.code === 'inconnue' ? `Le serveur ${domaine} n’est pas encore à jour : il ne sait pas recevoir d’invitation.`
          : json?.code === 'trop' ? 'L’agenda de cette personne a reçu trop d’invitations.' : `Le serveur ${domaine} a refusé cette invitation.` };
    }
    throw new ErreurFederation(`Le serveur ${domaine} ne répond pas pour l’instant.`, 'injoignable', 502);
  } catch (e) {
    if (e instanceof ErreurFederation && e.code === 'bloque') return { echec: e.message };
    if (Date.now() - depuis > LIMITES.essaisPendant) return { echec: raisonLisible(e, domaine, { essaisEpuises: true }) };
    const suspendu = e instanceof ErreurFederation && e.code === 'cle_changee';
    return { plusTard: suspendu ? e.message : `Le serveur ${domaine} ne répond pas pour l’instant : nouvel essai automatique.` };
  }
}

async function porterEtat(d) {
  let r;
  if (d.annule) r = await porter(d.domaine, '/v1/agenda/annulation', { v: 1, pour: d.adresse, uid: d.uid, revision: d.revision }, d.depuis);
  else {
    const evenement = etatPour(d);
    const nom = db.prepare('SELECT u.display_name AS nom FROM events e JOIN users u ON u.id = e.owner_id WHERE e.id = ?').get(d.event_id)?.nom || '';
    r = evenement ? await porter(d.domaine, '/v1/agenda/invitation', { v: 1, pour: d.adresse, de: { adresse: d.organisateur, nom }, evenement }, d.depuis)
      : { echec: 'Cet événement n’est plus chiffré : il ne peut pas être envoyé.' };
  }
  const si = 'WHERE id = ? AND jeton = ?';
  if (d.annule && !r.plusTard) { db.prepare(`DELETE FROM agenda_invites_distants ${si}`).run(d.id, d.jeton); return; }
  if (r.plusTard) {
    db.prepare(`UPDATE agenda_invites_distants SET tentatives = tentatives + 1, prochain = ?, raison = ? ${si}`).run(Date.now() + delaiApres(d.tentatives + 1), r.plusTard, d.id, d.jeton);
    return;
  }
  const change = db.prepare(`UPDATE agenda_invites_distants SET envoi = ?, raison = ? ${si}`).run(r.remis ? 'remis' : 'echec', r.echec || null, d.id, d.jeton);
  // Ce que B a vraiment gardé fait foi (personne retirée puis remise avant que l'avis ne parte…), sauf
  // si sa réponse est arrivée entre-temps.
  if (r.remis && STATUTS.includes(r.statut)) db.prepare(`UPDATE agenda_invites_distants SET statut = ? ${si} AND statut = ?`).run(r.statut, d.id, d.jeton, d.statut);
  const proprietaire = change.changes && db.prepare('SELECT owner_id FROM events WHERE id = ?').get(d.event_id)?.owner_id;
  if (proprietaire) notifyUser(proprietaire, { type: 'agenda:reponse' });
}

async function porterReponse(r) {
  const res = await porter(r.domaine, '/v1/agenda/reponse', { v: 1, pour: r.organisateur, de: r.adresse, uid: r.uid, statut: r.partie ? 'partie' : r.statut, revision: r.revision }, r.depuis);
  const si = 'WHERE membre_id = ? AND domaine = ? AND uid = ? AND jeton = ?';
  const cle = [r.membre_id, r.domaine, r.uid, r.jeton];
  if (r.partie && !res.plusTard) db.prepare(`DELETE FROM agenda_invitations ${si}`).run(...cle);
  else if (res.plusTard) db.prepare(`UPDATE agenda_invitations SET tentatives = tentatives + 1, prochain = ? ${si}`).run(Date.now() + delaiApres(r.tentatives + 1), ...cle);
  else db.prepare(`UPDATE agenda_invitations SET reponse = ? ${si}`).run(res.remis ? 'remise' : 'echec', ...cle);
}

let minuterie = null;
export function demarrerAgenda(intervalleMs = 15_000) {
  if (minuterie) return;
  minuterie = setInterval(() => { traiterAgenda().catch((e) => console.error('[federation] agenda :', e.message)); }, intervalleMs);
  minuterie.unref?.();
}
