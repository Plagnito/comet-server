// =============================================================================
//  Journal de transparence des clés (chantier C2) — ce que fait l'appareil
// -----------------------------------------------------------------------------
//  Trois contrôles, tous faits ICI, sur des preuves que le serveur ne peut pas forger :
//
//   1. avant d'envoyer : la clé que le serveur donne pour un destinataire doit figurer
//      dans son journal (preuve d'inclusion dans la tête signée). Une clé servie mais
//      absente du journal, ou différente de celle du journal, bloque l'envoi ;
//   2. à chaque tête vue : elle doit être SIGNÉE par la clé du serveur que cet appareil a
//      retenue (ou par une clé qui lui succède par rotations signées), et PROLONGER la
//      dernière que cet appareil a vue (preuve de cohérence). Un journal qui rétrécit ou
//      qui réécrit son passé est signalé ;
//   3. pour son propre compte : chaque clé journalisée à son adresse doit être l'une des
//      siennes. Une clé que l'on n'a pas publiée, c'est le serveur qui l'a ajoutée.
//
//  Lot 2 — contre l'ÉQUIVOQUE CIBLÉE (un journal pour la victime, un autre pour le reste du
//  monde) : chaque message chiffré emporte la dernière tête signée vue par son auteur, et le
//  lecteur la compare à la sienne. Deux têtes signées par le même serveur qui ne se
//  prolongent pas sont la PREUVE qu'il a montré deux journaux : l'appareil la garde, et
//  n'importe qui peut la revérifier (scripts/temoin-transparence.mjs --preuve).
//
//  Toutes les fonctions reçoivent leurs accès (réseau, mémoire) en paramètre : elles se
//  testent sans navigateur et sans serveur.
// =============================================================================

import { empreinteAdresse, empreinteCle, hacheFeuille, lireFeuille, verifierInclusion, verifierCoherence, texteTete } from './transparence.js';
import { verifierEd25519, suivreRotationsServeur } from './crypto.js';
import { tr as trd } from './i18n.js';

export const CLE_TETE = 'comet.transparence.tete';
export const CLE_ALERTES = 'comet.transparence.alertes';
export const CLE_PREUVES = 'comet.transparence.preuves';
export const EVENEMENT = 'comet:journal-des-cles';

const lireLocal = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? d; } catch { return d; } };
const ecrireLocal = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage plein ou interdit */ } };

/** Mémoire de la dernière tête vue, dans le localStorage du navigateur (une origine = un serveur). */
export const memoireNavigateur = {
  lire() { return lireLocal(CLE_TETE, null); },
  ecrire(t) { ecrireLocal(CLE_TETE, t); },
};

const teteValide = (t) => !!t && Number.isInteger(t.taille) && t.taille >= 0 && typeof t.racine === 'string' && /^[0-9a-f]{64}$/.test(t.racine);
const teteSignee = (t) => teteValide(t) && typeof t.le === 'string' && typeof t.signature === 'string' && typeof t.cleServeur === 'string';

/** Ce que l'appareil retient (et partage) d'une tête : de quoi en revérifier la signature. */
export const teteRetenue = (t) => ({ taille: t.taille, racine: t.racine, le: t.le, signature: t.signature, cleServeur: t.cleServeur });

/** La tête est-elle signée par la clé qu'elle annonce ? (La clé elle-même se juge à part.) */
export async function signatureTeteValide(t) {
  return teteSignee(t) && verifierEd25519(t.cleServeur, texteTete(t), t.signature);
}

/** Deux têtes signées par le même serveur qui ne peuvent pas venir du même journal. */
const preuveEquivoque = (a, b) => ({ type: 'crymios-equivoque-v1', cleServeur: a.cleServeur, tetes: [teteRetenue(a), teteRetenue(b)] });

const ALERTE_EQUIVOQUE = trd("Le serveur a montré deux journaux des clés incompatibles : celui que voit cet appareil et celui qu’a vu un de vos correspondants. Il peut présenter de fausses clés à certaines personnes. Les deux têtes du journal, signées par le serveur lui-même, en sont la preuve.");

/**
 * La tête reçue prolonge-t-elle la dernière vue ? `obtenirCoherence(de, a)` rend la preuve.
 * @returns {Promise<{ ok: boolean, alerte?: string, preuve?: object, nonVerifie?: boolean }>}
 *   En cas d'alerte, la mémoire n'est pas mise à jour : la prochaine tête sera comparée à la
 *   même référence. `preuve` accompagne une alerte quand les deux têtes sont signées.
 */
export async function suivreTete(tete, { obtenirCoherence, memoire = memoireNavigateur }) {
  if (!teteValide(tete)) return { ok: false, alerte: trd("Le serveur a renvoyé une tête de journal illisible.") };
  if (!(await signatureTeteValide(tete))) {
    return { ok: false, alerte: trd("Le serveur a renvoyé une tête du journal des clés sans signature valable : rien de ce qu’il affirme ne peut être prouvé.") };
  }
  const avant = memoire.lire();
  if (!teteValide(avant)) { memoire.ecrire(teteRetenue(tete)); return { ok: true }; }
  // La clé du serveur est retenue à la première tête signée ; une autre n'est acceptée que si
  // une chaîne de rotations, chacune signée par la clé précédente, y mène.
  if (avant.cleServeur && avant.cleServeur !== tete.cleServeur
    && (await suivreRotationsServeur(tete.domaine, avant.cleServeur, tete.cleServeur, tete.rotations)) < 0) {
    return { ok: false, alerte: trd("La clé qui signe le journal des clés a changé sans rotation signée par l’ancienne : ce serveur ne peut plus être reconnu.") };
  }
  const prouvable = teteSignee(avant) && avant.cleServeur === tete.cleServeur;
  const alerte = (texte) => ({ ok: false, alerte: texte, ...(prouvable ? { preuve: preuveEquivoque(avant, tete) } : {}) });
  if (tete.taille < avant.taille) {
    return alerte(trd("Le journal des clés a rétréci ({taille} entrées vues, {taille2} aujourd’hui) : le serveur a effacé une partie de son historique.", { taille: avant.taille, taille2: tete.taille }));
  }
  if (tete.taille === avant.taille) {
    if (tete.racine !== avant.racine) return alerte(trd("Le journal des clés a été réécrit : même taille qu’à la dernière visite, contenu différent."));
    // Même journal : une mémoire de l'ancien format (sans signature) est complétée.
    if (!teteSignee(avant) || avant.cleServeur !== tete.cleServeur) memoire.ecrire(teteRetenue(tete));
    return { ok: true };
  }
  let preuve;
  try { preuve = await obtenirCoherence(avant.taille, tete.taille); }
  catch { return { ok: true, nonVerifie: true }; }
  let bon = false;
  try {
    bon = Array.isArray(preuve) && await verifierCoherence({
      ancienneTaille: avant.taille, nouvelleTaille: tete.taille, ancienneRacine: avant.racine, nouvelleRacine: tete.racine, preuve,
    });
  } catch { bon = false; }
  if (!bon) return alerte(trd("Le journal des clés ne prolonge pas celui vu à la dernière visite : le serveur a modifié des entrées passées."));
  memoire.ecrire(teteRetenue(tete));
  return { ok: true };
}

/** La tête que cet appareil met dans ses messages : la dernière vue, si elle est signée. */
export function teteAPartager(memoire = memoireNavigateur) {
  const t = memoire.lire();
  return teteSignee(t) ? teteRetenue(t) : null;
}

/**
 * Lot 2 : une tête reçue d'un correspondant, dans un message chiffré. Le serveur ne peut ni
 * l'ôter ni la changer (elle est dans le contenu chiffré et signé par l'auteur), et elle est
 * signée par le serveur lui-même : si elle ne prolonge pas la nôtre (ou l'inverse), il a
 * montré deux journaux différents.
 *
 * N'est comparée qu'une tête du même serveur, signée par la clé que cet appareil a retenue.
 * Une tête cohérente et plus récente que la nôtre devient la référence : la prochaine tête
 * servie devra la prolonger.
 * @returns {Promise<{ statut: 'ignoree'|'coherente'|'equivoque'|'non_verifiee', alerte?: string, preuve?: object }>}
 */
export async function comparerTeteRecue(recue, { obtenirCoherence, memoire = memoireNavigateur }) {
  const mienne = memoire.lire();
  if (!teteSignee(recue) || !teteSignee(mienne) || recue.cleServeur !== mienne.cleServeur) return { statut: 'ignoree' };
  if (!(await signatureTeteValide(recue))) return { statut: 'ignoree' };
  const equivoque = () => ({ statut: 'equivoque', alerte: ALERTE_EQUIVOQUE, preuve: preuveEquivoque(mienne, recue) });
  if (recue.taille === mienne.taille) return recue.racine === mienne.racine ? { statut: 'coherente' } : equivoque();
  const [petite, grande] = recue.taille < mienne.taille ? [recue, mienne] : [mienne, recue];
  let preuve;
  try { preuve = await obtenirCoherence(petite.taille, grande.taille); } catch (e) {
    // 400 : « taille hors du journal ». Le serveur a signé une tête plus grande que le
    // journal qu'il nous montre aujourd'hui : il a effacé une partie de son historique.
    if (e?.status === 400) return equivoque();
    return { statut: 'non_verifiee' };
  }
  let bon = false;
  try {
    bon = Array.isArray(preuve) && await verifierCoherence({
      ancienneTaille: petite.taille, nouvelleTaille: grande.taille, ancienneRacine: petite.racine, nouvelleRacine: grande.racine, preuve,
    });
  } catch { bon = false; }
  if (!bon) return equivoque();
  if (grande === recue) memoire.ecrire(teteRetenue(recue));
  return { statut: 'coherente' };
}

/** Une entrée et sa preuve d'inclusion dans `tete` : la feuille rendue (ou null si fausse). */
async function entreeProuvee(entree, tete) {
  if (!entree || typeof entree.contenu !== 'string' || !Array.isArray(entree.chemin)) return null;
  try {
    const feuille = lireFeuille(entree.contenu);
    const ok = await verifierInclusion({ index: entree.index, taille: tete.taille, feuille: await hacheFeuille(entree.contenu), chemin: entree.chemin, racine: tete.racine });
    return ok ? feuille : null;
  } catch { return null; }
}

/**
 * Contrôle 1 : les clés servies pour ces destinataires sont-elles dans le journal ?
 * `obtenirPreuve(email)` interroge /api/transparence/preuve.
 *
 * Seuls les destinataires de CE serveur sont contrôlés (ceux d'un autre serveur passent par
 * son attestation, vérifiée ailleurs). Un serveur qui ne connaît pas encore le journal
 * (ancienne version, 404) ou une panne réseau ne bloquent pas : le contrôle le dit et l'envoi
 * se fait comme avant. Sur un serveur qui TIENT un journal, une clé absente du journal, une
 * clé différente de celle du journal, une preuve fausse ou un journal réécrit bloquent l'envoi
 * (lot 2 : l'absence demandait une confirmation pendant le déploiement du lot 1).
 *
 * @returns {Promise<{ erreurs: string[], confirmations: string[], nonVerifies: string[], preuves: object[] }>}
 */
export async function verifierDestinatairesJournal(destinataires, { obtenirPreuve, obtenirCoherence, memoire = memoireNavigateur }) {
  const erreurs = [], confirmations = [], nonVerifies = [], preuves = [];
  let teteSuivie = null;
  for (const d of destinataires) {
    if (!d?.email || !d.publicKey || d.federe) continue;
    let rep;
    try { rep = await obtenirPreuve(d.email); }
    catch { nonVerifies.push(d.email); continue; }
    const tete = rep?.tete;
    if (!teteValide(tete)) { nonVerifies.push(d.email); continue; }
    // Une seule fois par envoi : la tête prolonge-t-elle celle vue la dernière fois ?
    if (!teteSuivie || teteSuivie.taille !== tete.taille || teteSuivie.racine !== tete.racine) {
      const suivi = await suivreTete(tete, { obtenirCoherence, memoire });
      if (!suivi.ok) {
        erreurs.push(trd("{alerte} Envoi bloqué.", { alerte: suivi.alerte }));
        if (suivi.preuve) preuves.push(suivi.preuve);
        return { erreurs, confirmations, nonVerifies, preuves };
      }
      teteSuivie = tete;
    }
    if (!rep.entree) {
      erreurs.push(trd("{email} : le serveur présente une clé qui n’apparaît pas dans son journal public. Envoi bloqué.", { email: d.email }));
      continue;
    }
    const f = await entreeProuvee(rep.entree, tete);
    if (!f) { erreurs.push(trd("{email} : la preuve que cette clé figure au journal est fausse. Envoi bloqué.", { email: d.email })); continue; }
    // Un alias porte la clé de son titulaire : la feuille est à l'adresse du titulaire, que le
    // serveur ne révèle pas (c'est le but d'un alias). Seules les clés sont alors comparées.
    if (!rep.alias && f.adresse !== await empreinteAdresse(d.email)) {
      erreurs.push(trd("{email} : le serveur a prouvé une entrée du journal qui appartient à une autre adresse. Envoi bloqué.", { email: d.email }));
      continue;
    }
    const memeCle = f.rsa === await empreinteCle(d.publicKey)
      && (!d.signPublicKey || f.sign === await empreinteCle(d.signPublicKey))
      && (!d.pqPublicKey || f.pq === await empreinteCle(d.pqPublicKey));
    if (!memeCle) erreurs.push(trd("{email} : la clé fournie par le serveur n’est pas celle de son journal public. Envoi bloqué.", { email: d.email }));
  }
  return { erreurs, confirmations, nonVerifies, preuves };
}

/**
 * Contrôle 3 : toutes les clés journalisées à MON adresse sont-elles les miennes ?
 * `historique` est la réponse de /api/transparence/moi ; `mesCles` les clés publiques que
 * cet appareil sait être les siennes (actuelles ET passées s'il les connaît).
 *
 * Seules les entrées postérieures à `depuis` (index de la dernière entrée déjà contrôlée)
 * sont jugées : une ancienne clé légitime, remplacée depuis, ne fait pas d'alerte à chaque
 * ouverture.
 * @returns {Promise<{ alertes: string[], jusqua: number, preuves: object[] }>}
 */
export async function surveillerMesCles(historique, { mesCles, depuis = -1, obtenirCoherence, memoire = memoireNavigateur }) {
  const alertes = [];
  const tete = historique?.tete;
  if (!teteValide(tete) || !Array.isArray(historique.entrees)) return { alertes, jusqua: depuis, preuves: [] };
  const suivi = await suivreTete(tete, { obtenirCoherence, memoire });
  if (!suivi.ok) return { alertes: [suivi.alerte], jusqua: depuis, preuves: suivi.preuve ? [suivi.preuve] : [] };
  const rsa = new Set(), sign = new Set(), pq = new Set();
  for (const c of mesCles.rsa || []) rsa.add(await empreinteCle(c));
  for (const c of mesCles.sign || []) sign.add(await empreinteCle(c));
  for (const c of mesCles.pq || []) pq.add(await empreinteCle(c));
  // Premier contrôle sur cet appareil : il ne connaît que les clés actuelles, donc seule la
  // dernière entrée est jugée (les plus anciennes sont des clés remplacées depuis).
  const entrees = depuis < 0 ? historique.entrees.slice(-1) : historique.entrees;
  let jusqua = depuis;
  for (const e of entrees) {
    if (!(e?.index > depuis)) continue;
    const f = await entreeProuvee(e, tete);
    if (!f) { alertes.push(trd("Le serveur a présenté une entrée de votre historique de clés avec une preuve fausse.")); continue; }
    // Une famille de clés que cet appareil n'a pas ouverte (identité ou X-Wing pas encore
    // prête) n'est pas jugée : l'ignorance n'est pas une preuve d'intrusion.
    const etrangere = !rsa.has(f.rsa) || (f.sign && sign.size && !sign.has(f.sign)) || (f.pq && pq.size && !pq.has(f.pq));
    if (etrangere) {
      alertes.push(trd("Une clé que cet appareil ne connaît pas a été publiée pour votre adresse le {v1}. Si vous n’avez pas changé de mot de passe ou réinitialisé votre compte ailleurs, le serveur a pu présenter une fausse clé à vos correspondants.", { v1: new Date(f.le).toLocaleString() }));
    }
    jusqua = Math.max(jusqua, e.index);
  }
  // L'appelant garde les alertes jusqu'à ce que la personne les acquitte : `jusqua` avance
  // quand même, sans quoi une seule entrée étrangère reviendrait à chaque ouverture.
  return { alertes, jusqua, preuves: [] };
}

// ── Alertes et preuves gardées sur l'appareil (navigateur) ──────────────────────────────
// Les alertes sont par compte, jusqu'à l'acquittement ; les preuves restent (une preuve
// d'équivoque ne s'acquitte pas : elle sert à qui veut la revérifier).

export const lireAlertes = (email) => lireLocal(CLE_ALERTES, {})[email] || [];

export function garderAlertes(email, alertes, preuves = []) {
  if (!email || (!alertes.length && !preuves.length)) return;
  if (alertes.length) {
    const toutes = lireLocal(CLE_ALERTES, {});
    toutes[email] = [...new Set([...(toutes[email] || []), ...alertes])];
    ecrireLocal(CLE_ALERTES, toutes);
  }
  if (preuves.length) {
    const deja = lireLocal(CLE_PREUVES, []);
    const cle = (p) => JSON.stringify(p.tetes);
    const vues = new Set(deja.map(cle));
    ecrireLocal(CLE_PREUVES, [...deja, ...preuves.filter((p) => !vues.has(cle(p)))].slice(-20));
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(EVENEMENT));
}

export function acquitterAlertes(email) {
  const toutes = lireLocal(CLE_ALERTES, {});
  delete toutes[email];
  ecrireLocal(CLE_ALERTES, toutes);
}

export const lirePreuves = () => lireLocal(CLE_PREUVES, []);
