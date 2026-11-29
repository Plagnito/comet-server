// Entreprises créées DANS Crymios (29/11/2026), sans Atlas.
//
// Jusqu'ici, toute organisation venait d'Atlas : users.org_id portait le numéro d'une
// organisation Atlas, réécrit à chaque connexion Atlas. Une entreprise Crymios vit ici, dans
// cette table, et ses numéros commencent à BASE_ENTREPRISES pour ne jamais croiser ceux
// d'Atlas. La synchronisation Atlas ne touche jamais un compte rattaché à l'une d'elles
// (routes/atlas.js applyOrg, services/atlassso.js syncOrgProMail).
//
// Création SUR DEMANDE (décision de Plagnito) : n'importe quel compte la demande, un
// administrateur du serveur l'accepte ; le demandeur en devient le responsable. Le reste est
// le même que pour une organisation Atlas : invitations, adresses pro, domaine .mail (lui
// aussi sur demande, cf. orgmail-demandes.js).
import { db, SYSTEM_EMAIL } from '../db.js';
import { deliverMessage } from './mail.js';
import { AppError } from '../util/errors.js';

export const BASE_ENTREPRISES = 2_000_000_000;

db.exec(`
  CREATE TABLE IF NOT EXISTS entreprises (
    id           INTEGER PRIMARY KEY,
    nom          TEXT NOT NULL,
    motif        TEXT NOT NULL DEFAULT '',
    statut       TEXT NOT NULL DEFAULT 'en_attente',   -- en_attente | active | refusee | annulee | fermee
    demandeur_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decideur_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reponse      TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_entreprises_demandeur ON entreprises(demandeur_id, statut);
`);

const texte = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const cle = (nom) => texte(nom, 80).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Ce numéro d'organisation est-il celui d'une entreprise Crymios (et non d'Atlas) ? */
export function estEntrepriseCrymios(orgId) {
  return Number(orgId) >= BASE_ENTREPRISES && !!db.prepare('SELECT 1 FROM entreprises WHERE id = ?').get(Number(orgId));
}

function prevenir(destinataires, subject, body) {
  try {
    const systeme = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
    const to = [...new Set(destinataires.filter(Boolean))];
    if (systeme && to.length) deliverMessage({ senderId: systeme.id, to, subject, body, copyToSender: false });
  } catch (e) { console.error('[entreprises] message non envoyé :', e.message); }
}

const vue = (e) => e && ({
  id: e.id, nom: e.nom, motif: e.motif, statut: e.statut, reponse: e.reponse, creee: e.created_at, decidee: e.decided_at,
  demandeur: e.demandeur_email ? { email: e.demandeur_email, nom: e.demandeur_nom } : undefined,
});

/** La dernière demande de ce compte (en attente d'abord). Les annulées ne s'affichent pas. */
export function maDemande(userId) {
  return vue(db.prepare(`SELECT * FROM entreprises WHERE demandeur_id = ? AND statut IN ('en_attente', 'refusee')
    ORDER BY (statut = 'en_attente') DESC, id DESC LIMIT 1`).get(userId));
}

export function demanderEntreprise(user, rawNom, rawMotif) {
  if (user.org_id) throw new AppError('Vous faites déjà partie d’une organisation. Quittez-la d’abord pour en créer une.', { status: 409, code: 'deja_membre' });
  const nom = texte(rawNom, 60);
  const motif = texte(rawMotif, 500);
  if (nom.length < 2) throw new AppError('Donnez le nom de l’entreprise (2 caractères au moins).');
  if (/crymios|plagnito/.test(cle(nom))) throw new AppError('Ce nom est réservé au service lui-même.', { code: 'nom_reserve' });
  if (motif.length < 10) throw new AppError('Expliquez en une phrase ce qu’est cette entreprise (son activité, qui en fait partie…).', { code: 'motif_requis' });
  const homonyme = db.prepare("SELECT nom FROM entreprises WHERE statut IN ('en_attente', 'active')").all().some((e) => cle(e.nom) === cle(nom));
  if (homonyme) throw new AppError('Une entreprise porte déjà ce nom sur ce serveur.', { status: 409, code: 'nom_pris' });
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE entreprises SET statut = 'annulee', decided_at = datetime('now') WHERE demandeur_id = ? AND statut = 'en_attente'").run(user.id);
    const max = Number(db.prepare('SELECT MAX(id) AS m FROM entreprises').get().m || 0);
    db.prepare('INSERT INTO entreprises (id, nom, motif, demandeur_id) VALUES (?, ?, ?, ?)').run(Math.max(BASE_ENTREPRISES, max + 1), nom, motif, user.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const admins = db.prepare('SELECT id FROM users WHERE is_admin = 1 AND is_system = 0').all().map((u) => u.id);
  prevenir(admins, `Demande d’entreprise : ${nom}`,
    `${user.display_name || user.email} demande à créer l’entreprise « ${nom} ».\n\nPrésentation : « ${motif} »\n\n`
    + 'À accepter ou refuser dans Administration → Entreprises.');
  return maDemande(user.id);
}

export function annulerDemande(userId) {
  const n = db.prepare("UPDATE entreprises SET statut = 'annulee', decided_at = datetime('now') WHERE demandeur_id = ? AND statut = 'en_attente'").run(userId).changes;
  if (!n) throw new AppError('Aucune demande en attente.', { status: 404 });
}

export function listerDemandes() {
  return db.prepare(`SELECT e.*, u.email AS demandeur_email, u.display_name AS demandeur_nom
    FROM entreprises e LEFT JOIN users u ON u.id = e.demandeur_id
    WHERE e.statut = 'en_attente' OR (e.statut <> 'annulee' AND e.decided_at >= datetime('now', '-30 days'))
    ORDER BY (e.statut = 'en_attente') DESC, e.id DESC LIMIT 200`).all().map(vue);
}

/** Un administrateur accepte (le demandeur devient responsable) ou refuse (avec la raison). */
export function deciderDemande(id, admin, accepter, rawReponse) {
  const e = db.prepare('SELECT * FROM entreprises WHERE id = ?').get(Number(id));
  if (!e) throw new AppError('Demande introuvable.', { status: 404 });
  if (e.statut !== 'en_attente') throw new AppError('Cette demande a déjà été traitée.', { status: 409 });
  const reponse = texte(rawReponse, 500);
  if (!accepter && reponse.length < 3) throw new AppError('Donnez la raison du refus : le demandeur la recevra.', { code: 'raison_requise' });
  db.exec('BEGIN IMMEDIATE');
  try {
    if (accepter) {
      const demandeur = db.prepare('SELECT id, org_id FROM users WHERE id = ?').get(e.demandeur_id);
      if (!demandeur) throw new AppError('Le compte qui a fait la demande n’existe plus.', { status: 409 });
      if (demandeur.org_id) throw new AppError('Le demandeur a rejoint une autre organisation entre-temps.', { status: 409 });
      db.prepare("UPDATE users SET org_id = ?, org_name = ?, org_role = 'manager' WHERE id = ?").run(e.id, e.nom, demandeur.id);
    }
    db.prepare("UPDATE entreprises SET statut = ?, reponse = ?, decideur_id = ?, decided_at = datetime('now') WHERE id = ?")
      .run(accepter ? 'active' : 'refusee', reponse, admin.id, e.id);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  prevenir([e.demandeur_id], accepter ? `Entreprise créée : ${e.nom}` : `Entreprise refusée : ${e.nom}`, accepter
    ? `Votre entreprise « ${e.nom} » est créée, et vous en êtes le responsable.${reponse ? `\n\nMot de l’administrateur : « ${reponse} »` : ''}\n\n`
      + 'Depuis l’Annuaire, vous pouvez inviter vos collègues par leur adresse Crymios, et demander un domaine pour les adresses de l’équipe.'
    : `Votre demande de création de l’entreprise « ${e.nom} » est refusée.\n\nRaison : « ${reponse} »`);
  return vue(db.prepare('SELECT * FROM entreprises WHERE id = ?').get(e.id));
}

/** L'entreprise Crymios du compte, avec ses membres (vus par le responsable). */
export function monEntreprise(user) {
  if (!estEntrepriseCrymios(user.org_id)) return null;
  const e = db.prepare('SELECT * FROM entreprises WHERE id = ?').get(user.org_id);
  const out = { id: e.id, nom: e.nom, role: user.org_role || 'member' };
  if (user.org_role === 'manager') {
    out.membres = db.prepare('SELECT id, email, display_name, org_role FROM users WHERE org_id = ? AND is_system = 0 AND is_box = 0 ORDER BY display_name')
      .all(e.id).map((m) => ({ id: m.id, email: m.email, nom: m.display_name, role: m.org_role || 'member' }));
  }
  return out;
}

// Un départ suspend l'adresse pro sans la libérer (comme un départ Atlas, atlaspeople.js) :
// libérée, elle pourrait passer à quelqu'un d'autre qui recevrait le courrier de l'ancien.
function detacher(userId, orgId) {
  db.prepare('UPDATE aliases SET active = 0 WHERE owner_id = ? AND org_id = ?').run(userId, orgId);
  db.prepare('UPDATE users SET org_id = NULL, org_name = NULL, org_role = NULL WHERE id = ? AND org_id = ?').run(userId, orgId);
}

/** Quitter son entreprise. Le responsable ne part pas en laissant des membres sans responsable. */
export function quitterEntreprise(user) {
  if (!estEntrepriseCrymios(user.org_id)) throw new AppError('Vous ne faites partie d’aucune entreprise Crymios.', { status: 404 });
  const orgId = user.org_id;
  const autres = db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND id <> ? AND is_system = 0').get(orgId, user.id).n;
  if (user.org_role === 'manager' && autres) {
    const autresResponsables = db.prepare("SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND id <> ? AND org_role = 'manager'").get(orgId, user.id).n;
    if (!autresResponsables) throw new AppError('Vous êtes le seul responsable : retirez d’abord les autres membres, ou confiez-leur la responsabilité.', { status: 409, code: 'dernier_responsable' });
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    detacher(user.id, orgId);
    if (!autres) {
      // Plus personne : l'entreprise est fermée. Son numéro et son domaine .mail restent
      // réservés (historique des domaines), rien n'est réattribué.
      db.prepare("UPDATE entreprises SET statut = 'fermee', decided_at = datetime('now') WHERE id = ?").run(orgId);
      db.prepare("UPDATE org_invites SET status = 'revoked', resolved_at = datetime('now') WHERE org_id = ? AND status = 'pending'").run(orgId);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ferme: !autres };
}

/** Le responsable retire un membre. */
export function retirerMembre(manager, membreId) {
  if (!estEntrepriseCrymios(manager.org_id) || manager.org_role !== 'manager') throw new AppError('Réservé au responsable de l’entreprise.', { status: 403 });
  const m = db.prepare('SELECT id, org_id FROM users WHERE id = ?').get(Number(membreId));
  if (!m || m.org_id !== manager.org_id) throw new AppError('Ce compte ne fait pas partie de votre entreprise.', { status: 404 });
  if (m.id === manager.id) throw new AppError('Pour partir vous-même, utilisez « Quitter l’entreprise ».');
  detacher(m.id, manager.org_id);
  prevenir([m.id], `Vous ne faites plus partie de ${manager.org_name || 'l’entreprise'}`,
    `${manager.display_name || manager.email} vous a retiré de l’entreprise « ${manager.org_name || ''} ». Votre compte Crymios et votre courrier restent les vôtres ; votre adresse d’équipe est suspendue.`);
}

/** Rejoindre une entreprise Crymios en acceptant une invitation (sans Atlas). */
export function rejoindre(user, invitation) {
  if (user.org_id && user.org_id !== invitation.org_id) {
    throw new AppError('Vous faites déjà partie d’une organisation : quittez-la d’abord.', { status: 409, code: 'deja_membre' });
  }
  const e = db.prepare("SELECT * FROM entreprises WHERE id = ? AND statut = 'active'").get(invitation.org_id);
  if (!e) throw new AppError('Cette entreprise n’existe plus.', { status: 410 });
  db.prepare('UPDATE users SET org_id = ?, org_name = ?, org_role = ? WHERE id = ?').run(e.id, e.nom, invitation.role || 'member', user.id);
  return { id: e.id, name: e.nom, role: invitation.role || 'member' };
}

/** Le responsable confie aussi la responsabilité à un membre (pour pouvoir partir, par ex.). */
export function nommerResponsable(manager, membreId) {
  if (!estEntrepriseCrymios(manager.org_id) || manager.org_role !== 'manager') throw new AppError('Réservé au responsable de l’entreprise.', { status: 403 });
  const n = db.prepare("UPDATE users SET org_role = 'manager' WHERE id = ? AND org_id = ?").run(Number(membreId), manager.org_id).changes;
  if (!n) throw new AppError('Ce compte ne fait pas partie de votre entreprise.', { status: 404 });
}
