// Enregistrer un événement depuis l'écran Agenda : sceller, signer, inviter (ce serveur et les
// autres, docs/agenda-entre-serveurs.md), et dire ce qui n'a pas pu l'être. Sans React.
import { api } from './api.js';
import { sceller, exterieur, dechiffrerTout, CHAMPS_EVENEMENT } from './agenda-chiffre.js';
import {
  preparerInvites, texteConsentement, retenirAvertissements, refusDistant, signerEvenement, nouvelUid,
  fuseauLocal, normaliserMur, ouvrirAgenda, accordsDe, retenirAccords, dejaSigneParMoi, DISTANTS_MAX,
} from './agenda-distant.js';
import { champsHoraire, horaireDe, memeHoraire, defautHoraire } from './agenda-jours.js';
import { tr } from './i18n.js';

export const adressesDe = (s) => String(s || '').split(/[,;\s]+/).filter(Boolean);
const enClairMur = (mur) => new Date(`${mur}Z`).toLocaleString(undefined, { timeZone: 'UTC', dateStyle: 'full', timeStyle: 'short' });
/** Une seule occurrence d'une série est modifiée, pas la série. */
export const uneOccurrence = (f) => !!(f.id && f.recurrence && f.occurrenceDate && f.scope === 'occurrence');

/** « Toute la série » : son horaire de base ne se change pas ici, celui du formulaire n'est pas enregistré. */
export const horaireFige = (f) => !uneOccurrence(f) && !!(f.id && f.source?.recurrence && f.recurrence);

/** Le formulaire d'un événement qu'on ouvre. `source` : l'événement tel que rendu, pour comparer. */
export function formulaireDe(ev) {
  return {
    id: ev.id, title: ev.illisible ? '' : ev.title, description: ev.description || '', location: ev.location || '',
    origine: ev.origine || null, e2ee: ev.e2ee, ...champsHoraire(ev),
    color: ev.color, invitees: [...(ev.invitees || []), ...(ev.distants || [])].map((i) => i.email).join(', '),
    reminder: ev.reminderMinutes || 0, isConference: !!ev.isConference, roomId: ev.roomId || '',
    recurrence: ev.recurrence || '', recurrenceUntil: ev.recurrenceUntil || '',
    occurrenceDate: ev.occurrenceDate || null, scope: ev.recurrence ? 'occurrence' : 'series',
    isOwner: ev.isOwner, myStatus: ev.myStatus, inviteeList: ev.invitees || [],
    uid: ev.uid || nouvelUid(), source: ev,
  };
}

/**
 * « Toute la série » choisi depuis une occurrence modifiée : le formulaire montre alors le contenu de la
 * série, sinon l'enregistrer écrirait partout le titre de cette seule occurrence. Et inversement. Ce que
 * la personne a déjà tapé reste.
 */
export async function changerPortee(form, scope, privateKey) {
  const avant = form.source;
  let source = avant;
  if (scope === 'series' && avant?.isException && avant.serie) {
    const [ouvert] = await dechiffrerTout([{ ...avant, ...avant.serie }], privateKey, CHAMPS_EVENEMENT);
    source = { ...ouvert, occurrence: avant };
  } else if (scope === 'occurrence' && avant?.occurrence) source = avant.occurrence;
  if (source === avant) return { ...form, scope };
  const de = formulaireDe(avant); const vers = formulaireDe(source);
  const suivant = { ...form, scope, source };
  for (const k of ['title', 'description', 'location', 'color']) if (form[k] === de[k]) suivant[k] = vers[k];
  return suivant;
}

/** Seuls le rappel, la salle ou la visio changent : rien à rechiffrer, rien à envoyer aux autres serveurs. */
function changementPropre(form) {
  const avant = formulaireDe(form.source);
  return memeHoraire(form, avant) && ['title', 'description', 'location', 'color', 'invitees', 'recurrence', 'recurrenceUntil']
    .every((k) => (form[k] || '') === (avant[k] || ''));
}

/**
 * @param form       état du formulaire (formulaireDe, ou un formulaire neuf avec son `uid`)
 * @param confirmer  (texte) → accord ; nomme les serveurs avant le premier envoi
 * @param serveurAncien  ce serveur ne sait pas inviter ailleurs
 * @returns {{ ok: true, avis: string } | { ok: false, erreur: string }}  refus : rien n'est enregistré
 *   Lève les autres erreurs du serveur (salle prise, panne) telles quelles.
 */
export async function enregistrer(form, { moi, identite = null, privateKey = null, confirmer = () => true, serveurAncien = false }) {
  const source = form.source || null;
  const occurrence = uneOccurrence(form);
  const resteSerie = horaireFige(form);
  const defaut = resteSerie ? '' : defautHoraire(form);
  if (defaut) return { ok: false, erreur: defaut };
  const contenu = { title: form.title, description: form.description || '', location: form.location || '' };
  const propre = { reminderMinutes: Number(form.reminder) || 0, isConference: !!form.isConference, roomId: form.roomId || null };
  const dejaInvites = (source?.distants || []).map((d) => d.email);
  if (form.id && dejaInvites.length && !occurrence && changementPropre(form)) {
    await api.patch(`/calendar/${form.id}`, propre);
    return { ok: true, avis: '' };
  }

  // Les invités se changent pour toute la série : une occurrence garde ceux de l'événement.
  const adresses = occurrence ? [...(source?.invitees || []), ...(source?.distants || [])].map((i) => i.email) : adressesDe(form.invitees);
  // Un événement venu d'un agenda extérieur y existe en clair : ni scellé, ni envoyé ailleurs.
  const enClair = exterieur(form);
  const prep = enClair ? { locaux: adresses, cles: {}, distants: [], raisons: [] } : await preparerInvites(adresses, { dejaInvites });
  const uid = source?.uid || form.uid || nouvelUid();
  const accords = accordsDe(uid);
  let distants = prep.distants.map((d) => ({ ...d, neuf: !d.deja || !accords.has(d.email) }));
  const raisons = [...prep.raisons];
  if (serveurAncien && distants.length) {
    raisons.push(...distants.map((d) => ({ email: d.email, raison: tr("Votre serveur ne sait pas encore inviter {adresse}, membre d’un autre serveur : il doit être mis à jour.", { adresse: d.email }) })));
    distants = [];
  }
  /** Une personne en erreur n'empêche pas les autres, mais rien ne part sans elle sans l'avoir dit. */
  const sansEux = (liste) => confirmer([
    ...new Set(liste.map((x) => x.raison)),
    ...liste.filter((x) => x.deja).map((x) => tr("{adresse} est déjà invitée : l’événement lui sera retiré.", { adresse: x.email })),
    liste.length > 1 ? tr("Enregistrer l’événement sans ces personnes ?") : tr("Enregistrer l’événement sans cette personne ?"),
  ].join('\n\n'));
  const dire = (liste) => [...new Set(liste.map((x) => x.raison))].join(' ');
  if (raisons.length) {
    if (occurrence) return { ok: false, erreur: dire(raisons) };
    if (!(await sansEux(raisons))) return { ok: false, erreur: dire(raisons) };
  }

  const ailleurs = !serveurAncien && !enClair && (distants.length > 0 || dejaInvites.length > 0);
  if (distants.length > DISTANTS_MAX) return { ok: false, erreur: tr("Au plus {n} personnes d’autres serveurs par événement.", { n: DISTANTS_MAX }) };
  if (ailleurs && !identite?.privee) return { ok: false, erreur: tr("Votre identité de signature n’est pas ouverte sur cet appareil : reconnectez-vous, puis recommencez. Une invitation vers un autre serveur doit être signée.") };
  // Une série : on signe l'horaire de base qu'elle a.
  let { debut, fin } = resteSerie ? { debut: normaliserMur(source.seriesStartsAt || source.startsAt), fin: normaliserMur(source.seriesEndsAt || source.endsAt) } : horaireDe(form);
  // Une journée entière écrite en dates : un autre serveur attend des heures. Le dernier jour reste compris.
  if (ailleurs && !resteSerie && form.journee) { if (!form.start) debut += 'T00:00'; if (!form.end) fin += 'T23:59'; }
  if (ailleurs && fin < debut) return { ok: false, erreur: tr("L’horaire n’est pas valable : la fin doit suivre le début.") };
  const recurrence = form.recurrence || null;
  const recurrenceUntil = form.recurrence && form.recurrenceUntil ? form.recurrenceUntil : null;
  // Le fuseau d'un événement reste celui où ses heures ont été écrites, même modifié en voyage.
  const fuseau = source?.fuseau || fuseauLocal();
  const jour = !!source?.allDay;

  const aAccepter = [texteConsentement(distants)];
  // `source.occurrence` : la série, ouverte depuis une occurrence modifiée (changerPortee).
  if (ailleurs && distants.length && resteSerie && !((source.occurrence || !source.isException)
    && await dejaSigneParMoi(source.signature, { uid, debut, fin, jour, fuseau, recurrence: source.recurrence, jusqua: source.recurrenceUntil, chiffre: source.chiffre }, identite))) {
    aAccepter.unshift(tr("Vous allez signer l’horaire de base de cette série : du {debut} au {fin}. Cet appareil ne l’a pas encore signé : vérifiez-le.", { debut: enClairMur(debut), fin: enClairMur(fin) }));
  }
  const question = aAccepter.filter(Boolean).join('\n\n');
  if (question && !(await confirmer(tr("{texte}\n\nEnvoyer ?", { texte: question })))) return { ok: false, erreur: '' };
  retenirAvertissements(distants);

  let scelle = null;
  let corps = { ...contenu, color: form.color }; // en clair : seulement ce qui l'est déjà ailleurs
  if (!enClair) {
    scelle = await sceller(contenu, { moi, autres: prep.locaux, cles: prep.cles, distants });
    corps = { chiffre: scelle.chiffre, color: form.color };
    if (ailleurs) {
      const signature = await signerEvenement({ uid, date: occurrence ? form.occurrenceDate : '', debut, fin, jour, fuseau, recurrence, jusqua: recurrenceUntil, chiffre: scelle.chiffre }, identite);
      corps = { ...corps, uid, fuseau, signature, distants: scelle.distants };
    } else if (!form.id) corps.fuseau = fuseau; // pour inviter plus tard, depuis un autre fuseau
  }
  if (occurrence) corps = { ...corps, date: form.occurrenceDate, startsAt: debut, endsAt: fin };
  else {
    corps = { ...corps, ...propre, invitees: prep.locaux, recurrence, recurrenceUntil };
    // Horaire inchangé : il n'est pas renvoyé, sauf s'il est signé. Le formulaire ne le montre pas toujours
    // tel qu'il est écrit (secondes, fuseau), et le renvoyer reprogrammerait le rappel.
    const intact = form.id && source && !source.occurrenceDate && !ailleurs && memeHoraire(form, formulaireDe(source));
    if (!resteSerie && !intact) { corps.startsAt = debut; corps.endsAt = fin; }
  }

  let r;
  for (;;) {
    try {
      r = occurrence ? await api.post(`/calendar/${form.id}/exception`, corps)
        : form.id ? await api.patch(`/calendar/${form.id}`, corps) : await api.post('/calendar', corps);
      break;
    } catch (e) {
      const refus = refusDistant(e);
      if (!refus) throw e;
      const vise = distants.find((d) => d.email === refus.adresse);
      if (!vise || occurrence || !(await sansEux([{ email: vise.email, raison: refus.raison, deja: vise.deja }]))) return { ok: false, erreur: refus.raison };
      distants = distants.filter((d) => d !== vise);
      corps.distants = corps.distants.filter((d) => d.email !== vise.email);
    }
  }

  if (distants.length) retenirAccords(uid, distants.map((d) => d.email));

  // Ce qui reste à dire, une fois enregistré.
  const avis = [];
  if (!occurrence && distants.length && r?.event && !Array.isArray(r.event.distants)) {
    avis.push(tr("Votre serveur ne sait pas encore inviter une personne d’un autre serveur : aucune invitation n’est partie pour {noms}.", { noms: distants.map((d) => d.email).join(', ') }));
  }
  const nonInvites = (r?.nonInvites || []).map((e) => String(e).toLowerCase());
  if (nonInvites.length) avis.push(tr("Pas d’invitation pour {noms} : adresse introuvable sur son serveur.", { noms: nonInvites.join(', ') }));
  // Un invité sans clé (pas encore connecté depuis le chiffrement) voit l'horaire, pas le titre.
  const sansCle = (scelle?.sansCle || []).filter((e) => !nonInvites.includes(e));
  if (sansCle.length) {
    avis.push(sansCle.length > 1
      ? tr("Titre chiffré pour vous seuls : {noms} n’ont pas encore de clé de chiffrement et ne verront que l’horaire. Modifiez l’événement après leur prochaine connexion pour le leur ouvrir.", { noms: sansCle.join(', ') })
      : tr("Titre chiffré pour vous seul : {noms} n’a pas encore de clé de chiffrement et ne verra que l’horaire. Modifiez l’événement après sa prochaine connexion pour le lui ouvrir.", { noms: sansCle[0] }));
  }

  // Les occurrences modifiées ont chacune leur clé : un nouvel invité ne les lirait pas.
  const anciens = new Set((source?.invitees || []).map((i) => String(i.email).toLowerCase()));
  const nouveauLecteur = distants.some((d) => !d.deja || d.avertissementNeuf) || Object.keys(prep.cles).some((e) => !anciens.has(e));
  if (resteSerie && !enClair && nouveauLecteur) {
    const manquees = await rescellerOccurrences({
      id: form.id, serie: { debut, recurrence, jusqua: recurrenceUntil }, uid, fuseau, jour, moi, identite, privateKey,
      locaux: prep.locaux, cles: prep.cles, distants, ailleurs,
    });
    if (manquees) avis.push(tr("Certaines occurrences modifiées n’ont pas pu être ouvertes aux nouveaux invités : modifiez-les pour les leur envoyer."));
  }
  return { ok: true, avis: avis.join(' ') };
}

// ── Occurrences modifiées ────────────────────────────────────────────────────
const JOUR_MS = 86400000;
const PAS = { daily: 330, weekly: 2400, monthly: 12000 }; // jours : le serveur rend au plus 500 occurrences à la fois
const MARGE = 45; // une occurrence déplacée se cherche autour de son jour d'origine
const FENETRES_MAX = 30;

/** Les plages à demander pour voir toute une série, jusqu'à deux ans d'ici si elle n'a pas de fin. */
export function plagesDeSerie({ debut, recurrence, jusqua }, maintenant = Date.now()) {
  const premier = Date.parse(String(debut).slice(0, 10));
  const dernier = jusqua ? Date.parse(jusqua) : Math.max(maintenant, premier) + 730 * JOUR_MS;
  const jourDe = (ms) => new Date(ms).toISOString().slice(0, 10);
  const plages = [];
  for (let c = premier; c <= dernier && plages.length < FENETRES_MAX; c += PAS[recurrence] * JOUR_MS) {
    plages.push([jourDe(c - MARGE * JOUR_MS), jourDe(c + (PAS[recurrence] + MARGE) * JOUR_MS)]);
  }
  return plages;
}

/** Rechiffre (et signe) chaque occurrence modifiée pour les invités du moment. Rend le nombre d'échecs. */
async function rescellerOccurrences({ id, serie, uid, fuseau, jour, moi, identite, privateKey, locaux, cles, distants, ailleurs }) {
  let manquees = 0;
  const vues = new Map();
  try {
    for (const [de, a] of plagesDeSerie(serie)) {
      const r = await api.get(`/calendar?from=${de}&to=${a}T23:59`);
      for (const ev of r.events || []) if (ev.id === id && ev.isException) vues.set(ev.occurrenceDate, ev);
    }
  } catch { manquees += 1; }
  for (const ev of await ouvrirAgenda([...vues.values()], privateKey)) {
    try {
      if (ev.illisible) throw new Error('illisible');
      const debut = normaliserMur(ev.startsAt); const fin = normaliserMur(ev.endsAt);
      if (ailleurs && ev.signature && !(await dejaSigneParMoi(ev.signature, { uid, date: ev.occurrenceDate, debut, fin, jour, fuseau, chiffre: ev.chiffre }, identite))) throw new Error('horaire changé');
      const s = await sceller({ title: ev.title || '', description: ev.description || '', location: ev.location || '' }, { moi, autres: locaux, cles, distants });
      const signature = ailleurs ? await signerEvenement({ uid, date: ev.occurrenceDate, debut, fin, jour, fuseau, chiffre: s.chiffre }, identite) : null;
      await api.post(`/calendar/${id}/exception`, {
        date: ev.occurrenceDate, color: ev.color, startsAt: debut, endsAt: fin, chiffre: s.chiffre,
        ...(ailleurs ? { uid, fuseau, signature, distants: s.distants } : {}),
      });
    } catch { manquees += 1; }
  }
  return manquees;
}
