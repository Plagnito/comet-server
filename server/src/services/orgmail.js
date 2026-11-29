import { db } from '../db.js';
import { adresseReservee, DOMAINES_MAISON } from './address-reservation.js';

// Adresses e-mail PRO par organisation : <user>@<org>.mail. Le responsable active un
// domaine pour son org ; chaque membre reçoit une adresse, implémentée comme un ALIAS
// Comet (alias_email → owner_id) → tout courrier vers <user>@<org>.mail arrive au membre.
// Source de l'appartenance : users.org_id (synchronisé depuis Atlas).

// Historique des domaines pro : un domaine reste attaché à la PREMIÈRE organisation qui l'a
// eu, même après un changement ou une désactivation. Sans lui, une autre organisation
// pouvait reprendre « acme.mail » et recevoir le courrier encore adressé aux anciennes
// adresses de la première.
db.exec(`
  CREATE TABLE IF NOT EXISTS org_mail_domaines_historique (
    domain     TEXT PRIMARY KEY,
    org_id     INTEGER NOT NULL,
    depuis     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT OR IGNORE INTO org_mail_domaines_historique (domain, org_id) SELECT domain, org_id FROM org_mail_domains;
`);

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/; // 2 à 30 car.
function normSlug(d) { return String(d || '').trim().toLowerCase().replace(/\.mail$/, ''); }

// Noms qu'aucune organisation ne peut prendre. Avant ce garde-fou, le responsable d'une org
// pouvait choisir « crymios » : ses adresses pro tombaient dans le domaine MAISON, et
// `provisionMember` (partie locale au choix) lui laissait créer securite@crymios.mail ou
// tout autre nom encore libre — une adresse d'apparence officielle, sans contrôle.
// La liste couvre : les domaines maison, l'éditeur, les rôles qu'un lecteur croit officiels,
// et les fournisseurs ou organismes qu'on usurpe d'habitude.
const NOMS_RESERVES = new Set([
  ...DOMAINES_MAISON.map((d) => d.replace(/\.mail$/, '')),
  'plagnito',
  'admin', 'administrateur', 'administration', 'root', 'system', 'systeme', 'support', 'aide', 'help',
  'securite', 'security', 'abuse', 'postmaster', 'hostmaster', 'webmaster', 'noreply', 'no-reply',
  'mail', 'email', 'courrier', 'officiel', 'official', 'equipe', 'team', 'staff', 'verification',
  'google', 'gmail', 'microsoft', 'outlook', 'hotmail', 'live', 'apple', 'icloud', 'yahoo', 'proton',
  'protonmail', 'tutanota', 'amazon', 'facebook', 'meta', 'paypal', 'discord', 'github',
  'gouv', 'gouvernement', 'impots', 'ameli', 'caf', 'urssaf', 'police', 'gendarmerie', 'banque', 'bank',
]);
// Racines qu'un nom ne peut pas CONTENIR (« crymios-support », « equipe-plagnito »).
const RACINES_RESERVEES = ['crymios', 'plagnito'];

// Ramène les sosies à leur forme lisible : chiffres pris pour des lettres, tirets ignorés.
const SOSIES = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b' };
const forme = (slug) => slug.replace(/[0134578]/g, (c) => SOSIES[c]).replace(/-/g, '');

/** Ce nom de domaine pro est-il refusé d'office ? (rend la raison, ou null) */
export function domaineInterdit(rawDomain) {
  const slug = normSlug(rawDomain);
  const lisible = forme(slug);
  if (NOMS_RESERVES.has(slug) || NOMS_RESERVES.has(lisible) || [...NOMS_RESERVES].some((n) => forme(n) === lisible)) {
    return 'Ce nom est réservé : il pourrait passer pour une adresse officielle.';
  }
  if (RACINES_RESERVEES.some((r) => lisible.includes(r))) return 'Ce nom est réservé au service lui-même.';
  return null;
}
function localFromEmail(email) { return String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'user'; }

export function getConfig(orgId) {
  return orgId ? (db.prepare('SELECT * FROM org_mail_domains WHERE org_id = ?').get(orgId) || null) : null;
}
function domainTaken(domain, exceptOrg) {
  const row = db.prepare('SELECT org_id FROM org_mail_domains WHERE domain = ?').get(domain);
  return !!row && row.org_id !== Number(exceptOrg || 0);
}
/** Le domaine a-t-il déjà servi à une AUTRE organisation (même rendu depuis) ? */
function domaineDejaServi(domain, orgId) {
  const row = db.prepare('SELECT org_id FROM org_mail_domaines_historique WHERE domain = ?').get(domain);
  return !!row && row.org_id !== Number(orgId || 0);
}
/** Pourquoi ce domaine n'est pas libre pour cette organisation (ou null s'il l'est). */
export function domaineDisponible(domain, orgId) {
  if (domainTaken(domain, orgId)) return 'Ce domaine est déjà utilisé par une autre organisation.';
  if (domaineDejaServi(domain, orgId)) return 'Ce domaine a déjà servi à une autre organisation : il ne peut pas être réattribué.';
  return null;
}
export function proAddressFor(userId, orgId) {
  const a = db.prepare('SELECT alias_email FROM aliases WHERE owner_id = ? AND org_id = ? AND active = 1').get(userId, orgId);
  return a ? a.alias_email : null;
}

// (Re)provisionne l'adresse pro d'un membre. desiredLocal optionnel (sinon part locale
// de son adresse Comet). Unicité globale de l'alias (suffixe numérique si besoin).
export function provisionMember(orgId, userId, desiredLocal) {
  const cfg = getConfig(orgId);
  if (!cfg || !cfg.enabled) return { ok: false, error: 'Domaine pro non activé.' };
  const u = db.prepare('SELECT id, email, org_id FROM users WHERE id = ?').get(userId);
  if (!u || u.org_id !== Number(orgId)) return { ok: false, error: 'Membre introuvable dans cette organisation.' };
  db.prepare('DELETE FROM aliases WHERE owner_id = ? AND org_id = ?').run(u.id, orgId); // un seul pro/membre
  const base = (desiredLocal ? String(desiredLocal).toLowerCase().replace(/[^a-z0-9._-]/g, '') : localFromEmail(u.email)) || 'user';
  let email = `${base}@${cfg.domain}`, n = 1;
  while (adresseReservee(email)) {
    email = `${base}${++n}@${cfg.domain}`;
  }
  db.prepare('INSERT INTO aliases (owner_id, alias_email, label, org_id) VALUES (?, ?, ?, ?)').run(u.id, email, 'Adresse pro', orgId);
  return { ok: true, email };
}

// Provisionne tous les membres de l'org qui n'ont pas encore d'adresse au bon domaine.
export function provisionAll(orgId) {
  const cfg = getConfig(orgId);
  if (!cfg || !cfg.enabled) return;
  for (const m of db.prepare('SELECT id FROM users WHERE org_id = ? AND is_system = 0 AND is_box = 0').all(orgId)) {
    const ex = db.prepare('SELECT alias_email FROM aliases WHERE owner_id = ? AND org_id = ?').get(m.id, orgId);
    if (ex && ex.alias_email.endsWith('@' + cfg.domain)) continue;
    provisionMember(orgId, m.id);
  }
}

// Active (ou change) le domaine pro de l'org, puis provisionne les membres.
export function setDomain(orgId, rawDomain) {
  const slug = normSlug(rawDomain);
  if (!SLUG_RE.test(slug)) return { ok: false, error: 'Domaine invalide : 2 à 30 caractères (lettres, chiffres, tiret), bornes alphanumériques.' };
  const interdit = domaineInterdit(slug);
  if (interdit) return { ok: false, error: interdit };
  const domain = slug + '.mail';
  if (domainTaken(domain, orgId)) return { ok: false, error: 'Ce domaine est déjà utilisé par une autre organisation.' };
  if (domaineDejaServi(domain, orgId)) return { ok: false, error: 'Ce domaine a déjà servi à une autre organisation : il ne peut pas être réattribué.' };
  db.prepare('INSERT OR IGNORE INTO org_mail_domaines_historique (domain, org_id) VALUES (?, ?)').run(domain, orgId);
  db.prepare(`INSERT INTO org_mail_domains (org_id, domain, enabled) VALUES (?, ?, 1)
    ON CONFLICT(org_id) DO UPDATE SET domain = excluded.domain, enabled = 1`).run(orgId, domain);
  // domaine changé : on retire les alias pro qui ne sont plus au bon domaine.
  for (const a of db.prepare('SELECT id, alias_email FROM aliases WHERE org_id = ?').all(orgId)) {
    if (!a.alias_email.endsWith('@' + domain)) db.prepare('DELETE FROM aliases WHERE id = ?').run(a.id);
  }
  provisionAll(orgId);
  return { ok: true, ...summary(orgId) };
}

export function disable(orgId) {
  db.prepare('DELETE FROM aliases WHERE org_id = ?').run(orgId);
  db.prepare('UPDATE org_mail_domains SET enabled = 0 WHERE org_id = ?').run(orgId);
  return { ok: true, domain: null, enabled: false, members: summary(orgId).members };
}

export function summary(orgId) {
  const cfg = getConfig(orgId);
  const members = db.prepare('SELECT id, email, display_name FROM users WHERE org_id = ? AND is_system = 0 AND is_box = 0 ORDER BY display_name').all(orgId)
    .map((m) => ({ id: m.id, name: m.display_name, email: m.email, proEmail: proAddressFor(m.id, orgId) }));
  return { domain: cfg && cfg.enabled ? cfg.domain : null, enabled: !!(cfg && cfg.enabled), members };
}


// Rattrapage au démarrage : un domaine pro pris AVANT ce garde-fou.
//  • S'il usurpe le service lui-même (domaine maison, « crymios », « plagnito ») : désactivé et
//    ses adresses retirées, exactement comme par le responsable. Ces adresses se faisaient
//    passer pour des adresses officielles de Crymios ; les garder serait garder la faille.
//  • Sinon (nom réservé mais pas usurpant le service, ex. « support ») : laissé en place, et
//    signalé dans le journal pour qu'un administrateur tranche — couper sans prévenir la
//    messagerie d'une vraie organisation ferait plus de mal que le nom lui-même.
function usurpeLeService(domain) {
  const lisible = forme(normSlug(domain));
  return DOMAINES_MAISON.some((d) => forme(normSlug(d)) === lisible) || RACINES_RESERVEES.some((r) => lisible.includes(r));
}
export function rattraperDomainesInterdits() {
  const faits = [];
  for (const row of db.prepare('SELECT org_id, domain FROM org_mail_domains WHERE enabled = 1').all()) {
    if (usurpeLeService(row.domain)) {
      disable(row.org_id);
      console.warn(`[org-mail] domaine pro « ${row.domain} » (org #${row.org_id}) désactivé : il usurpait le domaine du service ; ses adresses ont été retirées.`);
      faits.push(row.domain);
    } else if (domaineInterdit(row.domain)) {
      console.warn(`[org-mail] domaine pro « ${row.domain} » (org #${row.org_id}) porte un nom désormais réservé : à examiner.`);
    }
  }
  return faits;
}
rattraperDomainesInterdits();
