// Invitations d'un serveur à l'autre (docs/agenda-entre-serveurs.md), côté appareil.
//
// Le serveur de l'organisateur et celui de l'invité transportent l'événement : ils en voient les
// horaires, pas le titre, le lieu ni la description. L'appareil de l'organisateur signe donc le tout
// (contenu chiffré ET horaires) avec l'identité qui signe déjà ses messages, et celui de l'invité
// vérifie avant d'afficher. Rien ici ne dépend de React.
import { api } from './api.js';
import { signerTexte, verifierEd25519, verifierCertificat, noterClesPQ, wrapKeyFor, randomChannelKey } from './crypto.js';
import { verifierDestinatairesFederes, cleSignatureRetenue, retenirCleSignature, estCertifiee, marquerCertifiee } from './federation.js';
import { identitesAttestees, duBonServeur } from './identites-attestees.js';
import { dechiffrerTout, CHAMPS_EVENEMENT } from './agenda-chiffre.js';
import { jourExiste } from './agenda-jours.js';
import { tr, trServeur } from './i18n.js';

const te = new TextEncoder();
const minuscule = (e) => String(e || '').trim().toLowerCase();
const memoire = (nom) => ({
  lire() { try { return JSON.parse(localStorage.getItem(nom) || '{}') || {}; } catch { return {}; } },
  ecrire(v) { try { localStorage.setItem(nom, JSON.stringify(v)); } catch { /* stockage indisponible */ } },
});

// ── Heures au mur ────────────────────────────────────────────────────────────
// « AAAA-MM-JJTHH:MM » dans un fuseau. L'arithmétique (répétition, durée) se fait sur l'heure au
// mur, lue comme si elle était en UTC : une réunion à 9 h reste à 9 h après le changement d'heure.
const MUR = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/;
const JOUR = /^\d{4}-\d{2}-\d{2}$/;
const JOUR_MS = 86400000;
const enMs = (mur) => { const m = MUR.exec(String(mur || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : NaN; };
const enMur = (ms) => new Date(ms).toISOString().slice(0, 16);
/** L'écriture exacte qu'on signe et qu'on envoie : sans secondes, avec le « T ». */
export const normaliserMur = (mur) => { const ms = enMs(mur); return Number.isNaN(ms) ? String(mur || '') : enMur(ms); };

const formats = new Map();
function format(fuseau) {
  if (!formats.has(fuseau)) {
    let f = null;
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: fuseau, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch { /* fuseau inconnu de cet appareil */ }
    formats.set(fuseau, f);
  }
  return formats.get(fuseau);
}
export const fuseauConnu = (fuseau) => typeof fuseau === 'string' && !!fuseau && !!format(fuseau);
export const fuseauLocal = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; } };
/** « America/Argentina/Buenos_Aires » → « Buenos Aires ». */
export const villeDuFuseau = (fuseau) => String(fuseau || '').split('/').pop().replace(/_/g, ' ');

/** L'heure au mur d'un fuseau à cet instant, écrite en ms comme si elle était en UTC. */
function murA(instant, fuseau) {
  const p = {};
  for (const { type, value } of format(fuseau).formatToParts(new Date(instant))) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
/**
 * L'instant d'une heure au mur. Heure doublée (automne) : la première. Heure sautée (printemps) :
 * décalée d'autant que l'horloge, 2 h 30 devient 3 h 30.
 */
function instantDe(ms, fuseau) {
  const avant = murA(ms - JOUR_MS, fuseau) - (ms - JOUR_MS);
  const apres = murA(ms + JOUR_MS, fuseau) - (ms + JOUR_MS);
  const justes = [ms - avant, ms - apres].filter((t) => murA(t, fuseau) === ms);
  return justes.length ? Math.min(...justes) : ms - avant;
}
/** Convertit une heure au mur d'un fuseau à l'autre. Fuseau absent ou inconnu : inchangée. */
export function convertirMur(mur, de, vers) {
  const ms = enMs(mur);
  if (Number.isNaN(ms) || de === vers || !fuseauConnu(de) || !fuseauConnu(vers)) return mur;
  return enMur(murA(instantDe(ms, de), vers));
}

/** Un agenda synchronisé donne des instants (« …Z »), pas des heures au mur. */
function instantIci(quand, vers) {
  const t = /(?:Z|[+-]\d\d:?\d\d)$/.test(String(quand || '')) ? Date.parse(quand) : NaN;
  return Number.isNaN(t) || !fuseauConnu(vers) ? quand : enMur(murA(t, vers));
}

/** Une invitation d'un autre serveur, à l'heure de cet appareil. `chezOrganisateur` : si elle diffère. */
export function aLHeureDici(ev, vers = fuseauLocal()) {
  if (ev.allDay) return ev;
  if (!ev.distant) return { ...ev, startsAt: instantIci(ev.startsAt, vers), endsAt: instantIci(ev.endsAt, vers) };
  const startsAt = convertirMur(ev.startsAt, ev.fuseau, vers);
  const endsAt = convertirMur(ev.endsAt, ev.fuseau, vers);
  if (startsAt === ev.startsAt && endsAt === ev.endsAt) return ev;
  return { ...ev, startsAt, endsAt, chezOrganisateur: { startsAt: ev.startsAt, endsAt: ev.endsAt, fuseau: ev.fuseau } };
}

/** Ce jour est-il celui d'une occurrence de la série ? (un mois sans ce jour est sauté) */
export function jourDansSerie(jour, { debut, recurrence, jusqua }) {
  if (!jourExiste(jour)) return false; // `Date.parse` lit le 31 février comme le 3 mars
  const premier = String(debut).slice(0, 10);
  if (jour < premier || (jusqua && jour > jusqua)) return false;
  const ecart = Math.round((Date.parse(jour) - Date.parse(premier)) / JOUR_MS);
  if (Number.isNaN(ecart)) return false;
  if (recurrence === 'daily') return true;
  if (recurrence === 'weekly') return ecart % 7 === 0;
  if (recurrence === 'monthly') return jour.slice(8) === premier.slice(8);
  return jour === premier;
}

// ── Signature ────────────────────────────────────────────────────────────────
const b64url = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const nouvelUid = () => b64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));

async function empreinteChiffre({ iv, ct }) {
  const h = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', te.encode(`${iv}.${ct}`)));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}
/** Le texte signé. `date` : jour d'origine d'une occurrence modifiée, qui n'a alors ni répétition ni fin. */
export async function texteEvenement({ uid, date = '', debut, fin, jour = false, fuseau, recurrence, jusqua, chiffre }, le) {
  return ['crymios-evenement-v1', uid, date || '', debut, fin, jour ? '1' : '0', fuseau || '',
    (!date && recurrence) || '', (!date && recurrence && jusqua) || '', le, await empreinteChiffre(chiffre)].join('\n');
}
/** La signature à joindre (null si l'identité de ce compte n'est pas ouverte). */
export async function signerEvenement(evenement, identite, le = Date.now()) {
  if (!identite?.privee) return null;
  return { v: 1, cle: identite.publicKey, sig: await signerTexte(identite, await texteEvenement(evenement, le)), le };
}

// ── Vérifier les invitations reçues ──────────────────────────────────────────
export const memoireSignes = memoire('crymios.agenda.signes'); // id d'une invitation déjà vue signée → 1
const SIGNES_MAX = 2000;
const PATIENCE_MS = 5 * 60 * 1000;
const vues = new Map(); // adresse → { le, cle } : une attestation demandée ne l'est pas à chaque affichage
export const oublierAttestations = () => vues.clear();

async function attester(adresses) {
  const fraiche = (a) => vues.has(a) && Date.now() - vues.get(a).le < PATIENCE_MS;
  const aDemander = adresses.filter((a) => !fraiche(a));
  if (aDemander.length) {
    const r = await identitesAttestees(aDemander, { distantes: true });
    for (const a of aDemander) vues.set(a, { le: Date.now(), cle: r.get(a) || null });
  }
  return new Map(adresses.map((a) => [a, vues.get(a).cle]));
}

/** Ce que la signature d'une invitation doit couvrir, d'après ce que le serveur en montre. */
function evenementSigne(ev) {
  const commun = { uid: ev.uid, jour: !!ev.allDay, fuseau: ev.fuseau, chiffre: ev.chiffre };
  return ev.isException
    ? { ...commun, date: ev.occurrenceDate, debut: ev.startsAt, fin: ev.endsAt }
    : { ...commun, debut: ev.seriesStartsAt || ev.startsAt, fin: ev.seriesEndsAt || ev.endsAt, recurrence: ev.recurrence, jusqua: ev.recurrenceUntil };
}
const bloquer = (ev, bloque) => ({ ...ev, bloque });

/**
 * Vérifie les invitations venues d'autres serveurs ; le reste de la liste est rendu tel quel.
 * Rien ne prouve qui l'a écrite : `nonSigne`. Fausse ou d'une autre identité : `bloque` (la raison).
 * L'horaire d'une occurrence ordinaire n'est pas signé, celui de sa série l'est : il est recalculé.
 */
export async function verifierInvitations(evenements, { memoire: signes = memoireSignes } = {}) {
  const adresseDe = (ev) => minuscule(ev.organisateur?.email);
  const essais = new Map(); // une série répète la même signature à chaque occurrence
  const valable = async (ev) => {
    const s = ev.signature;
    if (s?.v !== 1 || typeof s.cle !== 'string' || typeof s.sig !== 'string' || !Number.isInteger(s.le)) return false;
    if (typeof ev.chiffre?.ct !== 'string' || typeof ev.chiffre?.iv !== 'string') return false;
    if (ev.isException && !JOUR.test(String(ev.occurrenceDate || ''))) return false;
    const texte = await texteEvenement(evenementSigne(ev), s.le);
    const k = `${s.cle}|${s.sig}|${texte}`;
    if (!essais.has(k)) essais.set(k, verifierEd25519(s.cle, texte, s.sig));
    return essais.get(k);
  };
  const cas = await Promise.all((evenements || []).map(async (ev) => ({ ev, bonne: !!ev.distant && !!ev.signature && await valable(ev) })));
  const inconnues = [...new Set(cas.filter((c) => c.bonne).map((c) => adresseDe(c.ev)))].filter((a) => a && !cleSignatureRetenue(a));
  const attestees = inconnues.length ? await attester(inconnues) : new Map();
  const dejaSignes = signes.lire();
  const neufs = {};

  const rendus = cas.map(({ ev, bonne }) => {
    if (!ev.distant) return ev;
    const adresse = adresseDe(ev);
    // Modifiée avant notre invitation, et pas encore rechiffrée pour nous : rien à vérifier, rien à lire.
    if (ev.contenuDeSerie) return bloquer(ev, tr("Cette date de la série a été modifiée, et son contenu n’a pas été ouvert à votre adresse. Demandez à l’organisateur ({adresse}) de l’enregistrer de nouveau.", { adresse }));
    if (!ev.signature) {
      return dejaSignes[ev.id] || neufs[ev.id]
        ? bloquer(ev, tr("Cette invitation était signée par {adresse} et ne l’est plus : un serveur a pu la modifier.", { adresse }))
        : { ...ev, nonSigne: true };
    }
    if (!bonne) return bloquer(ev, tr("La signature de cette invitation n’est pas valable : un serveur a pu en changer le contenu ou l’horaire."));
    const retenue = cleSignatureRetenue(adresse);
    const identite = retenue || attestees.get(adresse);
    if (identite && identite !== ev.signature.cle) {
      return bloquer(ev, retenue
        ? tr("Cette invitation est signée par une autre identité que celle que cet appareil connaît pour {adresse}. Comparez votre numéro de sécurité avec cette personne.", { adresse })
        : tr("La signature de cette invitation n’est pas celle de {adresse}.", { adresse }));
    }
    const pose = ev.isException ? ev : recaler(ev);
    if (!pose) return bloquer(ev, tr("Cette date ne fait pas partie de la série signée par {adresse} : un serveur a pu l’ajouter.", { adresse }));
    if (!identite) return { ...pose, nonSigne: true }; // son serveur ne répond pas : ni prouvé, ni démenti
    if (!retenue) retenirCleSignature(adresse, ev.signature.cle);
    if (!dejaSignes[ev.id]) neufs[ev.id] = 1;
    return pose;
  });
  if (Object.keys(neufs).length) signes.ecrire(Object.fromEntries(Object.entries({ ...signes.lire(), ...neufs }).slice(-SIGNES_MAX)));
  return rendus;
}

/** L'horaire d'une occurrence, tiré de la série signée (null : ce jour n'en fait pas partie). */
function recaler(ev) {
  const { debut, fin, recurrence, jusqua } = evenementSigne(ev);
  if (!recurrence) return { ...ev, startsAt: debut, endsAt: fin };
  const jour = ev.occurrenceDate || String(ev.startsAt).slice(0, 10);
  if (!jourDansSerie(jour, { debut, recurrence, jusqua })) return null;
  const startsAt = jour + String(debut).slice(10);
  if (Number.isNaN(enMs(startsAt)) || Number.isNaN(enMs(fin))) return null;
  return { ...ev, startsAt, endsAt: enMur(enMs(startsAt) + enMs(fin) - enMs(debut)) };
}

/** Tout ce que rend `GET /calendar`, prêt à afficher : vérifié, déchiffré, à l'heure d'ici. */
export async function ouvrirAgenda(evenements, privateKey, { fuseau = fuseauLocal(), ...options } = {}) {
  const verifies = await verifierInvitations(evenements, options);
  const ouverts = await dechiffrerTout(verifies.map((ev) => (ev.bloque ? { ...ev, chiffre: null } : ev)), privateKey, CHAMPS_EVENEMENT);
  return ouverts.map((ev) => aLHeureDici(ev.bloque
    ? { ...ev, title: tr("Contenu bloqué"), description: '', location: '', e2ee: true, illisible: true } : ev, fuseau));
}

// ── Inviter ──────────────────────────────────────────────────────────────────
export const DISTANTS_MAX = 50;
const memoireAvertis = memoire('crymios.agenda.avertis'); // adresse → avertissement déjà accepté

// Pour chaque événement (uid), les adresses d'ailleurs pour lesquelles on a dit oui sur cet appareil.
// Notre serveur tient la liste des invités : sans cette trace, il lui suffirait d'y ajouter quelqu'un.
const memoireAccords = memoire('crymios.agenda.accords');
const ACCORDS_MAX = 1000;
export const accordsDe = (uid) => new Set([memoireAccords.lire()[uid] || []].flat());
export function retenirAccords(uid, adresses) {
  const { [uid]: _, ...reste } = memoireAccords.lire();
  memoireAccords.ecrire(Object.fromEntries([...Object.entries(reste), [uid, adresses]].slice(-ACCORDS_MAX)));
}

/**
 * Est-ce bien ce que cet appareil a signé ? L'horaire de base d'une série ne se voit pas quand on en
 * change le titre : avant de le signer de nouveau, on vérifie qu'il porte déjà notre signature.
 */
export async function dejaSigneParMoi(signature, evenement, identite) {
  if (!identite?.publicKey || signature?.v !== 1 || signature.cle !== identite.publicKey || typeof evenement.chiffre?.ct !== 'string') return false;
  return verifierEd25519(signature.cle, await texteEvenement(evenement, signature.le), signature.sig);
}

/** Contrôle la clé d'une personne d'un autre serveur, comme pour un partage de fichier. */
async function controler(d, dejaInvite) {
  const { domaine } = d.federe;
  // Déjà invitée, son serveur peut être éteint : l'attestation gardée suffit, l'avis partira plus tard.
  if (d.federe.injoignable && !dejaInvite) throw new Error(tr("Le serveur {domaine} ne répond pas pour l’instant : réessayez plus tard.", { domaine }));
  if (!duBonServeur(d)) throw new Error(tr("{email} : attestation de clé incomplète.", { email: d.email }));
  const { erreurs, avertissements } = await verifierDestinatairesFederes([d]);
  if (erreurs.length) throw new Error(erreurs.join(' '));
  const enr = d.federe.enregistrement;
  if (enr.certificat && enr.cleSignature && !(await verifierCertificat(enr.cleSignature, d.publicKey, enr.certificat))) {
    throw new Error(tr("{email} : la clé de chiffrement fournie par le serveur n’est pas signée par son identité. Envoi bloqué.", { email: d.email }));
  }
  const retenue = cleSignatureRetenue(d.email);
  if (retenue && typeof enr.signature2 === 'string' && enr.cleSignature && enr.cleSignature !== retenue) {
    avertissements.push(tr("{email} a une nouvelle identité (nouvel appareil, mot de passe réinitialisé… ou substitution par le serveur). Comparez votre numéro de sécurité.", { email: d.email }));
  }
  // Clé déjà vue certifiée par l'identité de la personne : que le certificat disparaisse est suspect.
  if (enr.certificat) marquerCertifiee(d.email);
  else if (estCertifiee(d.email)) avertissements.push(tr("{email} : le serveur ne présente plus le certificat de sa clé de chiffrement. Elle n’est pas confirmée par son identité.", { email: d.email }));
  await noterClesPQ([d]);
  await wrapKeyFor(randomChannelKey(), d.publicKey); // une clé inutilisable se voit ici, pas au milieu de l'envoi
  return { email: minuscule(d.email), nom: d.federe.nom || d.email, domaine, publicKey: d.publicKey, avertissement: avertissements.join(' ') };
}

/**
 * Sépare les comptes de ce serveur et les personnes d'autres serveurs, clés contrôlées.
 * `raisons` : celles qu'on ne peut pas inviter, et pourquoi ; elles n'empêchent pas les autres.
 */
export async function preparerInvites(adresses, { dejaInvites = [] } = {}) {
  const demandees = [...new Set((adresses || []).map(minuscule).filter(Boolean))];
  if (!demandees.length) return { locaux: [], cles: {}, distants: [], raisons: [] };
  const deja = new Set(dejaInvites.map(minuscule));
  const r = await api.get(`/users/recipients?emails=${encodeURIComponent(demandees.join(','))}`);
  const raisons = (r.federationErrors || []).map((x) => ({ email: minuscule(x.adresse), raison: trServeur(x.raison), deja: deja.has(minuscule(x.adresse)) }));
  // Invitée d'un autre serveur, présentée soudain comme un compte d'ici : pas de clé scellée pour elle.
  const locales = (r.recipients || []).filter((d) => !d.federe && !deja.has(minuscule(d.email)));
  await noterClesPQ(locales);
  const cles = Object.fromEntries(locales.filter((d) => d.publicKey).map((d) => [minuscule(d.email), d.publicKey]));
  const connus = memoireAvertis.lire();
  const distants = [];
  for (const d of (r.recipients || []).filter((x) => x.federe)) { // une à la fois : chacune retient la clé de son serveur
    const email = minuscule(d.email);
    try {
      if (!demandees.includes(email)) throw new Error(tr("{email} : attestation de clé incomplète.", { email })); // pas la personne demandée
      const p = await controler(d, deja.has(email));
      distants.push({ ...p, deja: deja.has(email), avertissementNeuf: !!p.avertissement && connus[email] !== p.avertissement });
    } catch (e) { raisons.push({ email, raison: e.message, deja: deja.has(email) }); }
  }
  // Déjà invitée, et son serveur ne la connaît plus : la passer sous silence la retirerait sans le dire.
  const traitees = new Set([...distants, ...raisons].map((x) => x.email));
  for (const email of demandees) {
    if (deja.has(email) && !traitees.has(email)) { traitees.add(email); raisons.push({ email, raison: tr("{adresse} n’existe plus sur son serveur.", { adresse: email }), deja: true }); }
  }
  return { locaux: demandees.filter((e) => !traitees.has(e)), cles, distants, raisons };
}

/** Ce qu'il faut accepter avant l'envoi : chaque serveur nouveau, nommé, et ce qu'il saura (null : rien). */
export function texteConsentement(distants) {
  const parServeur = new Map();
  for (const d of distants.filter((x) => x.neuf ?? !x.deja)) parServeur.set(d.domaine, [...(parServeur.get(d.domaine) || []), d.email]);
  const avertissements = distants.filter((d) => d.avertissement && (!d.deja || d.avertissementNeuf)).map((d) => d.avertissement);
  const inconnues = distants.filter((d) => d.deja && d.neuf).map((d) => tr("{adresse} est déjà dans la liste des invités, mais vous ne l’avez pas confirmé sur cet appareil. Si vous ne l’avez pas invitée vous-même, refusez et retirez-la.", { adresse: d.email }));
  const textes = [...new Set(avertissements), ...inconnues, ...[...parServeur].map(([domaine, adresses]) => tr("Le serveur {domaine} transmettra l’invitation à {adresses}. Il saura les horaires, la répétition, le fuseau, le rappel et la couleur, que vous invitez cette adresse, et sa réponse. Il ne pourra lire ni le titre, ni le lieu, ni la description.", { domaine, adresses: adresses.join(', ') }))];
  return textes.length ? textes.join('\n\n') : null;
}
/** Consentement donné : ces avertissements ne seront plus redemandés, sauf s'ils changent. */
export function retenirAvertissements(distants) {
  const neufs = distants.filter((d) => d.avertissement);
  if (neufs.length) memoireAvertis.ecrire({ ...memoireAvertis.lire(), ...Object.fromEntries(neufs.map((d) => [d.email, d.avertissement])) });
}

/** Un refus du serveur propre aux invitations d'autres serveurs : { adresse, raison }, ou null. */
export function refusDistant(e) {
  const { code, adresse = '', domaine = '' } = e?.data || {};
  const raison = {
    distant_ancien: () => tr("Le serveur {domaine} n’est pas à jour : il ne sait pas encore recevoir une invitation pour {adresse}.", { domaine, adresse }),
    distant_injoignable: () => tr("Le serveur {domaine} ne répond pas pour l’instant : l’invitation de {adresse} ne peut pas partir.", { domaine, adresse }),
    distant_inconnu: () => tr("{adresse} est introuvable : vérifiez l’adresse.", { adresse }),
    sans_adresse: () => tr("Votre compte n’a pas d’adresse joignable depuis un autre serveur : vous ne pouvez inviter que des membres de celui-ci."),
    horaire_invalide: () => tr("L’horaire n’est pas valable : la fin doit suivre le début."),
    distants_requis: () => tr("Cette page n’est plus à jour : rechargez-la, puis recommencez."),
    signature_invalide: () => tr("Votre serveur n’a pas accepté la signature de l’invitation : rechargez la page, puis recommencez."),
    chiffre_requis: () => tr("Cet événement doit être chiffré pour inviter une personne d’un autre serveur : rechargez la page, puis recommencez."),
  }[code];
  return raison ? { adresse: minuscule(adresse), raison: raison() } : null;
}
