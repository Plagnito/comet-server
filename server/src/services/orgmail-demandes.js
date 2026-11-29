// Demandes de domaine pro (<nom>.mail) : le responsable d'une organisation DEMANDE un domaine,
// un administrateur du serveur l'accepte ou le refuse. Avant (jusqu'au 29/11/2026), le choix
// était immédiat, premier arrivé premier servi : n'importe quel responsable pouvait prendre
// un nom qui en imite un autre. La liste des noms interdits (orgmail.domaineInterdit) écarte
// les cas évidents d'office ; la décision humaine couvre le reste (une marque, un nom
// trompeur que la liste ne connaît pas).
//
// Rappel honnête, affiché à l'utilisateur : « .mail » n'existe pas sur Internet. Ces adresses
// ne servent qu'entre comptes de CE serveur Crymios.
import { db, SYSTEM_EMAIL } from '../db.js';
import { deliverMessage } from './mail.js';
import { AppError } from '../util/errors.js';
import { domaineInterdit, getConfig, setDomain, domaineDisponible } from './orgmail.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS org_mail_demandes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id       INTEGER NOT NULL,
    org_name     TEXT NOT NULL DEFAULT '',
    domain       TEXT NOT NULL,
    motif        TEXT NOT NULL DEFAULT '',
    demandeur_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    statut       TEXT NOT NULL DEFAULT 'en_attente',   -- en_attente | acceptee | refusee | annulee
    reponse      TEXT NOT NULL DEFAULT '',
    decideur_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_org_mail_demandes_org ON org_mail_demandes(org_id, statut);
`);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const texte = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);

const vue = (d) => d && ({
  id: d.id, orgId: d.org_id, orgName: d.org_name, domain: d.domain, motif: d.motif, statut: d.statut,
  reponse: d.reponse, creee: d.created_at, decidee: d.decided_at,
  demandeur: d.demandeur_email ? { email: d.demandeur_email, nom: d.demandeur_nom } : undefined,
});

// Message interne envoyé par « Équipe Crymios » (jamais bloquant : la demande compte plus).
function prevenir(destinataires, subject, body) {
  try {
    const systeme = db.prepare('SELECT id FROM users WHERE email = ?').get(SYSTEM_EMAIL);
    const to = [...new Set(destinataires.filter(Boolean))];
    if (systeme && to.length) deliverMessage({ senderId: systeme.id, to, subject, body, copyToSender: false });
  } catch (e) { console.error('[org-mail] message non envoyé :', e.message); }
}

/** La dernière demande de l'organisation (en attente, ou la plus récente décidée). */
export function derniereDemande(orgId) {
  return vue(db.prepare(`SELECT * FROM org_mail_demandes WHERE org_id = ? AND statut <> 'annulee'
    ORDER BY (statut = 'en_attente') DESC, id DESC LIMIT 1`).get(orgId));
}

/** Le responsable demande un domaine. Une seule demande en attente par organisation. */
export function demanderDomaine(user, rawDomain, rawMotif) {
  const slug = String(rawDomain || '').trim().toLowerCase().replace(/\.mail$/, '');
  if (!SLUG_RE.test(slug)) throw new AppError('Domaine invalide : 2 à 30 caractères (lettres, chiffres, tiret), bornes alphanumériques.');
  const interdit = domaineInterdit(slug);
  if (interdit) throw new AppError(interdit, { code: 'domaine_reserve' });
  const domain = `${slug}.mail`;
  const motif = texte(rawMotif, 500);
  if (motif.length < 10) throw new AppError('Expliquez en une phrase à quoi correspond ce nom (votre entreprise, votre association…).', { code: 'motif_requis' });
  if (getConfig(user.org_id)?.enabled && getConfig(user.org_id).domain === domain) throw new AppError('Ce domaine est déjà celui de votre organisation.', { status: 409 });
  const pris = domaineDisponible(domain, user.org_id);
  if (pris) throw new AppError(pris, { status: 409, code: 'domaine_pris' });
  if (db.prepare("SELECT 1 FROM org_mail_demandes WHERE domain = ? AND statut = 'en_attente' AND org_id <> ?").get(domain, user.org_id)) {
    throw new AppError('Une autre organisation a déjà demandé ce domaine.', { status: 409, code: 'domaine_pris' });
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE org_mail_demandes SET statut = 'annulee', decided_at = datetime('now') WHERE org_id = ? AND statut = 'en_attente'").run(user.org_id);
    db.prepare('INSERT INTO org_mail_demandes (org_id, org_name, domain, motif, demandeur_id) VALUES (?, ?, ?, ?, ?)')
      .run(user.org_id, texte(user.org_name, 120), domain, motif, user.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const admins = db.prepare('SELECT id FROM users WHERE is_admin = 1 AND is_system = 0').all().map((u) => u.id);
  prevenir(admins, `Demande de domaine : ${domain}`,
    `${user.display_name || user.email} (${user.org_name || `organisation #${user.org_id}`}) demande le domaine ${domain}.\n\n`
    + `Raison donnée : « ${motif} »\n\nÀ accepter ou refuser dans Administration → Domaines des organisations.`);
  return derniereDemande(user.org_id);
}

export function annulerDemande(orgId) {
  const n = db.prepare("UPDATE org_mail_demandes SET statut = 'annulee', decided_at = datetime('now') WHERE org_id = ? AND statut = 'en_attente'").run(orgId).changes;
  if (!n) throw new AppError('Aucune demande en attente.', { status: 404 });
}

export function listerDemandes() {
  return db.prepare(`SELECT d.*, u.email AS demandeur_email, u.display_name AS demandeur_nom
    FROM org_mail_demandes d LEFT JOIN users u ON u.id = d.demandeur_id
    WHERE d.statut = 'en_attente' OR d.decided_at >= datetime('now', '-30 days')
    ORDER BY (d.statut = 'en_attente') DESC, d.id DESC LIMIT 200`).all().map(vue);
}

/** Un administrateur accepte (le domaine est activé et les adresses créées) ou refuse. */
export function deciderDemande(id, admin, accepter, rawReponse) {
  const d = db.prepare('SELECT * FROM org_mail_demandes WHERE id = ?').get(Number(id));
  if (!d) throw new AppError('Demande introuvable.', { status: 404 });
  if (d.statut !== 'en_attente') throw new AppError('Cette demande a déjà été traitée.', { status: 409 });
  const reponse = texte(rawReponse, 500);
  if (!accepter && reponse.length < 3) throw new AppError('Donnez la raison du refus : le demandeur la recevra.', { code: 'raison_requise' });
  if (accepter) {
    // Revérifié à la décision : la liste a pu changer, une autre org a pu prendre le nom.
    const r = setDomain(d.org_id, d.domain);
    if (!r.ok) throw new AppError(r.error, { status: 409 });
  }
  db.prepare("UPDATE org_mail_demandes SET statut = ?, reponse = ?, decideur_id = ?, decided_at = datetime('now') WHERE id = ?")
    .run(accepter ? 'acceptee' : 'refusee', reponse, admin.id, d.id);
  prevenir([d.demandeur_id], accepter ? `Domaine accepté : ${d.domain}` : `Domaine refusé : ${d.domain}`, accepter
    ? `Votre demande du domaine ${d.domain} est acceptée. Chaque membre de votre organisation a maintenant une adresse à ce domaine (Annuaire → Adresses pro).${reponse ? `\n\nMot de l'administrateur : « ${reponse} »` : ''}\n\nCes adresses fonctionnent entre comptes Crymios de ce serveur ; elles ne reçoivent pas de courrier d'Internet.`
    : `Votre demande du domaine ${d.domain} est refusée.\n\nRaison : « ${reponse} »\n\nVous pouvez demander un autre nom depuis l'Annuaire.`);
  return { ...vue(db.prepare('SELECT * FROM org_mail_demandes WHERE id = ?').get(d.id)), orgId: d.org_id };
}
