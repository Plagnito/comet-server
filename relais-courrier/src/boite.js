// La boîte : le courrier scellé en attente, les appareils et ce qu'ils ont accusé.
//
// Règles d'effacement, les mêmes que la remise directe (docs/remise-directe.md) :
//   - un message part quand TOUS les appareils actifs du compte l'ont accusé ;
//   - un appareil muet depuis 30 jours n'est plus attendu ;
//   - un message qu'AUCUN appareil n'a copié ne part jamais tout seul.
import { DurableObject } from 'cloudflare:workers';
import { lireCode } from './format.js';

const JOUR = 86_400_000;
const APPAREIL_MUET = 30 * JOUR;
const MEMOIRE_DOUBLONS = 8 * JOUR; // plus long que les réessais d'un expéditeur
const MEMOIRE_NONCES = 15 * 60_000;
const MORCEAU = 1024 * 1024;
const ADRESSE = /^[^\s@<>",;]{1,64}@[a-z0-9.-]{1,253}$/;
const APPAREIL = /^[0-9a-f]{32}$/;
const refus = (statut, raison) => ({ statut, corps: { erreur: raison } });
const bien = (corps = { ok: true }) => ({ statut: 200, corps });

export class Boite extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS comptes (id INTEGER PRIMARY KEY AUTOINCREMENT, sign TEXT UNIQUE NOT NULL, rsa TEXT NOT NULL,
        nom TEXT NOT NULL DEFAULT '', proprietaire INTEGER NOT NULL DEFAULT 0, dernier INTEGER);
      CREATE TABLE IF NOT EXISTS adresses (adresse TEXT PRIMARY KEY, compte INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS appareils (compte INTEGER NOT NULL, id TEXT NOT NULL, nom TEXT NOT NULL, vu INTEGER NOT NULL, PRIMARY KEY (compte, id));
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, compte INTEGER NOT NULL,
        recu INTEGER NOT NULL, taille INTEGER NOT NULL, cle TEXT NOT NULL, iv TEXT NOT NULL, iv_enveloppe TEXT NOT NULL, enveloppe TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS morceaux (message TEXT NOT NULL, n INTEGER NOT NULL, octets BLOB NOT NULL, PRIMARY KEY (message, n));
      CREATE TABLE IF NOT EXISTS accuses (message TEXT NOT NULL, appareil TEXT NOT NULL, PRIMARY KEY (message, appareil));
      CREATE TABLE IF NOT EXISTS vus (empreinte TEXT PRIMARY KEY, le INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, le INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_compte ON messages (compte, seq);
    `);
  }

  un(requete, ...v) { return this.sql.exec(requete, ...v).toArray()[0] || null; }
  tous(requete, ...v) { return this.sql.exec(requete, ...v).toArray(); }

  /** Le compte du code d'installation est le propriétaire. Un code changé change le propriétaire. */
  async pret() {
    const code = this.env.CODE_INSTALLATION;
    if (this.codeLu !== code) {
      const c = await lireCode(code);
      if (c) this.ctx.storage.transactionSync(() => {
        this.sql.exec('UPDATE comptes SET proprietaire = 0 WHERE sign <> ?', c.sign);
        this.sql.exec('INSERT INTO comptes (sign, rsa, proprietaire) VALUES (?, ?, 1) ON CONFLICT (sign) DO UPDATE SET rsa = excluded.rsa, proprietaire = 1', c.sign, c.rsa);
        // Première installation : toutes les adresses du domaine arrivent au propriétaire.
        if (!this.un('SELECT 1 FROM adresses')) this.sql.exec('INSERT INTO adresses SELECT \'*\', id FROM comptes WHERE proprietaire = 1');
      });
      this.codeLu = code;
    }
    return !!this.un('SELECT 1 FROM comptes WHERE proprietaire = 1');
  }

  // ── Arrivée du courrier ────────────────────────────────────────────────────

  /** À qui est cette adresse ? Exacte, puis sans « +étiquette », puis « * ». */
  compteDe(adresse) {
    const a = String(adresse).trim().toLowerCase();
    const [local, domaine] = [a.slice(0, a.lastIndexOf('@')), a.slice(a.lastIndexOf('@') + 1)];
    for (const essai of [a, `${local.split('+')[0]}@${domaine}`, '*']) {
      const c = this.un('SELECT c.id, c.rsa FROM adresses a JOIN comptes c ON c.id = a.compte WHERE a.adresse = ?', essai);
      if (c) return c;
    }
    return null;
  }

  occupe() { return this.un('SELECT COALESCE(SUM(taille), 0) AS t FROM messages').t; }

  async preparer({ vers, taille, empreinte }) {
    if (!(await this.pret())) return { attendre: 'code_installation' };
    const compte = this.compteDe(vers);
    if (!compte) return { inconnue: true };
    if (empreinte && this.un('SELECT 1 FROM vus WHERE empreinte = ?', empreinte)) return { doublon: true };
    const place = Number(this.env.PLACE_MAX_MO || 4000) * 1e6;
    if (this.occupe() + taille > place) {
      this.effacerCopies();
      if (this.occupe() + taille > place) return { attendre: 'boite_pleine' };
    }
    return { compte: compte.id, rsa: compte.rsa };
  }

  ranger({ compte, empreinte, scelle }) {
    const maintenant = Date.now();
    this.ctx.storage.transactionSync(() => {
      // Le même message a pu arriver par deux connexions pendant qu'on le chiffrait.
      if (empreinte) {
        if (this.un('SELECT 1 FROM vus WHERE empreinte = ?', empreinte)) return;
        this.sql.exec('INSERT INTO vus VALUES (?, ?)', empreinte, maintenant);
      }
      this.sql.exec('INSERT INTO messages (id, compte, recu, taille, cle, iv, iv_enveloppe, enveloppe) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        scelle.id, compte, maintenant, scelle.octets.byteLength, scelle.cle, scelle.iv, scelle.ivEnveloppe, scelle.enveloppe);
      this.sql.exec('UPDATE comptes SET dernier = ? WHERE id = ?', maintenant, compte);
      for (let n = 0; n * MORCEAU < scelle.octets.byteLength; n++) {
        this.sql.exec('INSERT INTO morceaux VALUES (?, ?, ?)', scelle.id, n, scelle.octets.slice(n * MORCEAU, (n + 1) * MORCEAU));
      }
      this.sql.exec('DELETE FROM vus WHERE le < ?', maintenant - MEMOIRE_DOUBLONS);
    });
  }

  // ── Effacement ─────────────────────────────────────────────────────────────

  effacerCopies() {
    const partis = this.tous(`
      SELECT m.id FROM messages m
      WHERE EXISTS (SELECT 1 FROM accuses x WHERE x.message = m.id)
        AND NOT EXISTS (SELECT 1 FROM appareils a WHERE a.compte = m.compte AND a.vu > ?
          AND NOT EXISTS (SELECT 1 FROM accuses x WHERE x.message = m.id AND x.appareil = a.id))`, Date.now() - APPAREIL_MUET);
    this.ctx.storage.transactionSync(() => {
      for (const { id } of partis) {
        this.sql.exec('DELETE FROM morceaux WHERE message = ?', id);
        this.sql.exec('DELETE FROM accuses WHERE message = ?', id);
        this.sql.exec('DELETE FROM messages WHERE id = ?', id);
      }
    });
    return partis.length;
  }

  // ── Requêtes des appareils (identité déjà vérifiée par la signature) ────────

  async requete({ sign, nonce, methode, chemin, params, corps }) {
    if (!(await this.pret())) return refus(503, 'code_installation');
    const moi = this.un('SELECT * FROM comptes WHERE sign = ?', sign);
    if (!moi) return refus(403, 'compte_inconnu');
    if (methode !== 'GET') { // une écriture captée ne se rejoue pas
      const maintenant = Date.now();
      if (this.un('SELECT 1 FROM nonces WHERE nonce = ?', nonce)) return refus(409, 'deja_recue');
      this.sql.exec('INSERT INTO nonces VALUES (?, ?)', nonce, maintenant);
      this.sql.exec('DELETE FROM nonces WHERE le < ?', maintenant - MEMOIRE_NONCES);
    }
    let quoi; let cible; // /v1/<quoi>/<cible>
    try { [quoi, cible] = chemin.split('/').slice(2).map(decodeURIComponent); } catch { return refus(400, 'chemin_invalide'); }
    switch (`${methode} ${quoi}`) {
      case 'GET etat': return bien(this.etat(moi));
      case 'PUT appareils': return this.noterAppareil(moi, cible, corps);
      case 'DELETE appareils': return this.oublierAppareil(moi, cible);
      case 'GET messages': return cible ? this.lireMessage(moi, cible) : this.lister(moi, params);
      case 'POST accuses': return this.accuser(moi, corps);
      default:
    }
    if (['comptes', 'adresses'].includes(quoi) && !moi.proprietaire) return refus(403, 'reserve_au_proprietaire');
    switch (`${methode} ${quoi}`) {
      case 'POST comptes': return this.ajouterCompte(corps);
      case 'DELETE comptes': return this.retirerCompte(cible);
      case 'PUT adresses': return this.donnerAdresse(cible, corps);
      case 'DELETE adresses': return this.retirerAdresse(cible);
      default: return refus(404, 'route_inconnue');
    }
  }

  etat(moi) {
    const m = this.un('SELECT COUNT(*) AS n, COALESCE(SUM(taille), 0) AS octets FROM messages WHERE compte = ?', moi.id);
    const etat = {
      version: 1, cle: moi.rsa, proprietaire: !!moi.proprietaire, enAttente: m.n, octets: m.octets, dernier: moi.dernier,
      appareils: this.tous('SELECT id, nom, vu FROM appareils WHERE compte = ? ORDER BY nom', moi.id),
      adresses: this.tous('SELECT adresse FROM adresses WHERE compte = ? ORDER BY adresse', moi.id).map((a) => a.adresse),
    };
    if (moi.proprietaire) {
      etat.place = { occupe: this.occupe(), max: Number(this.env.PLACE_MAX_MO || 4000) * 1e6 };
      etat.comptes = this.tous('SELECT id, nom, sign, proprietaire FROM comptes ORDER BY id')
        .map((c) => ({ ...c, proprietaire: !!c.proprietaire, adresses: this.tous('SELECT adresse FROM adresses WHERE compte = ? ORDER BY adresse', c.id).map((a) => a.adresse) }));
    }
    return etat;
  }

  noterAppareil(moi, id, corps) {
    if (!APPAREIL.test(id || '')) return refus(400, 'appareil_invalide');
    const nom = String(corps?.nom || 'Appareil').slice(0, 80);
    this.sql.exec('INSERT INTO appareils VALUES (?, ?, ?, ?) ON CONFLICT (compte, id) DO UPDATE SET nom = excluded.nom, vu = excluded.vu', moi.id, id, nom, Date.now());
    return bien();
  }

  oublierAppareil(moi, id) {
    this.sql.exec('DELETE FROM appareils WHERE compte = ? AND id = ?', moi.id, id || '');
    this.effacerCopies(); // on ne l'attend plus
    return bien();
  }

  appareilConnu(moi, id) {
    const a = this.un('SELECT vu FROM appareils WHERE compte = ? AND id = ?', moi.id, id || '');
    if (a && Date.now() - a.vu > 3_600_000) this.sql.exec('UPDATE appareils SET vu = ? WHERE compte = ? AND id = ?', Date.now(), moi.id, id);
    return !!a;
  }

  lister(moi, { appareil, apres, limite }) {
    if (!this.appareilConnu(moi, appareil)) return refus(409, 'appareil_inconnu');
    const n = Math.min(Math.max(Number(limite) || 50, 1), 200);
    const messages = this.tous(`
      SELECT seq, id, recu, taille, cle, iv, iv_enveloppe AS ivEnveloppe, enveloppe FROM messages m
      WHERE compte = ? AND seq > ? AND NOT EXISTS (SELECT 1 FROM accuses x WHERE x.message = m.id AND x.appareil = ?)
      ORDER BY seq LIMIT ?`, moi.id, Number(apres) || 0, appareil, n + 1);
    return bien({ messages: messages.slice(0, n), suite: messages.length > n });
  }

  lireMessage(moi, id) {
    const m = this.un('SELECT taille FROM messages WHERE id = ? AND compte = ?', id, moi.id);
    if (!m) return refus(404, 'message_inconnu');
    const octets = new Uint8Array(m.taille);
    let i = 0;
    for (const { octets: o } of this.sql.exec('SELECT octets FROM morceaux WHERE message = ? ORDER BY n', id)) { octets.set(new Uint8Array(o), i); i += o.byteLength; }
    if (i !== m.taille) return refus(500, 'message_incomplet');
    return { statut: 200, octets: octets.buffer };
  }

  accuser(moi, corps) {
    const ids = Array.isArray(corps?.ids) ? corps.ids.slice(0, 200) : [];
    if (!this.appareilConnu(moi, corps?.appareil)) return refus(409, 'appareil_inconnu');
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        this.sql.exec('INSERT OR IGNORE INTO accuses SELECT id, ? FROM messages WHERE id = ? AND compte = ?', corps.appareil, String(id), moi.id);
      }
    });
    return bien({ ok: true, effaces: this.effacerCopies() });
  }

  // ── Réservé au propriétaire : les autres comptes du domaine ─────────────────

  async ajouterCompte(corps) {
    const c = await lireCode(corps?.code);
    if (!c) return refus(400, 'code_invalide');
    const nom = String(corps.nom || '').slice(0, 80);
    this.sql.exec('INSERT INTO comptes (sign, rsa, nom) VALUES (?, ?, ?) ON CONFLICT (sign) DO UPDATE SET rsa = excluded.rsa, nom = excluded.nom', c.sign, c.rsa, nom);
    return bien({ ok: true, id: this.un('SELECT id FROM comptes WHERE sign = ?', c.sign).id });
  }

  retirerCompte(id) {
    const c = this.un('SELECT id, proprietaire FROM comptes WHERE id = ?', Number(id));
    if (!c) return refus(404, 'compte_inconnu');
    if (c.proprietaire) return refus(409, 'proprietaire');
    // Du courrier que cette personne n'a pas encore relevé : on ne le détruit pas d'un clic.
    if (this.un('SELECT 1 FROM messages WHERE compte = ?', c.id)) return refus(409, 'courrier_en_attente');
    this.ctx.storage.transactionSync(() => {
      for (const t of ['adresses', 'appareils']) this.sql.exec(`DELETE FROM ${t} WHERE compte = ?`, c.id);
      this.sql.exec('DELETE FROM comptes WHERE id = ?', c.id);
    });
    return bien();
  }

  donnerAdresse(adresse, corps) {
    const a = String(adresse || '').toLowerCase();
    if (a !== '*' && !ADRESSE.test(a)) return refus(400, 'courriel_invalide');
    const c = this.un('SELECT id FROM comptes WHERE id = ?', Number(corps?.compte));
    if (!c) return refus(404, 'compte_inconnu');
    this.sql.exec('INSERT INTO adresses VALUES (?, ?) ON CONFLICT (adresse) DO UPDATE SET compte = excluded.compte', a, c.id);
    return bien();
  }

  retirerAdresse(adresse) {
    const a = String(adresse || '').toLowerCase();
    // Sans aucune adresse, le relais refuserait tout le courrier du domaine.
    if (this.un('SELECT COUNT(*) AS n FROM adresses WHERE adresse <> ?', a).n === 0) return refus(409, 'derniere_adresse');
    this.sql.exec('DELETE FROM adresses WHERE adresse = ?', a);
    return bien();
  }
}
