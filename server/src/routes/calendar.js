import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import { voit } from '../services/visibilite.js';
import { validerEnveloppe, vuePour, LIBELLE_CHIFFRE } from '../util/enveloppe-contenu.js';
import { adresseEnregistree } from '../services/address-reservation.js';
import { asyncHandler } from '../util/errors.js';
import { msDuMur, murDeMs, murIci, instantDe, occurrencesDe, fuseauConnu, jourExiste, defautHoraire } from '../services/agenda-occurrences.js';
import {
  preparerDistants, champsSignes, enregistrerDistants, clesDException, vueDistants, aDesDistants, estDistante,
  listerInvitations, modifierInvitation, retirerInvitation, traiterAgenda, ecritureSignee,
} from '../federation/agenda.js';
import { RAPPEL_MAX } from '../services/reminders.js';

const router = Router();
router.use(authRequired);

function emailToId(raw) {
  let e = String(raw || '').trim().toLowerCase();
  if (!e) return null;
  e = adresseEnregistree(e); // nom nu ou adresse maison (crymios.mail = comet.mail)
  return db.prepare('SELECT id FROM users WHERE email = ? AND distant_domaine IS NULL').get(e)?.id || null;
}

function invitesOf(eventId) {
  return db.prepare(
    `SELECT u.id, u.email, u.display_name AS displayName, u.avatar_color AS avatarColor, ei.status
     FROM event_invites ei JOIN users u ON u.id = ei.user_id WHERE ei.event_id = ? AND u.distant_domaine IS NULL ORDER BY u.display_name`
  ).all(eventId);
}

function setInvites(eventId, emails, redemander = true) {
  // Qui reste invité garde sa réponse, sauf si l'horaire a changé : elle portait sur l'ancien.
  const reponses = redemander ? new Map() : new Map(db.prepare('SELECT user_id, status FROM event_invites WHERE event_id = ?').all(eventId).map((r) => [r.user_id, r.status]));
  db.prepare('DELETE FROM event_invites WHERE event_id = ?').run(eventId);
  const ins = db.prepare('INSERT OR IGNORE INTO event_invites (event_id, user_id, status) VALUES (?, ?, ?)');
  for (const raw of emails || []) {
    const id = emailToId(raw);
    if (id) ins.run(eventId, id, reponses.get(id) || 'pending');
  }
}

// Des personnes d'autres serveurs, données par une application qui ne sait pas les inviter.
const nonInvites = (emails) => {
  const l = (Array.isArray(emails) ? emails : []).map((e) => String(e || '').trim().toLowerCase()).filter((e) => estDistante(e));
  return l.length ? { nonInvites: [...new Set(l)] } : {};
};

// Ce qui empêche d'enregistrer cet horaire, à rendre en 400 (null : rien).
function refusHoraire(debut, fin, journee) {
  const code = defautHoraire(debut, fin, journee);
  if (!code) return null;
  return code === 'date_invalide' ? { error: 'Date ou heure invalide.', code } : { error: 'Horaire invalide : la fin doit suivre le début.', code };
}
// « Jusqu'au » d'une répétition : un jour qui n'existe pas ferait disparaître la série, ou sa signature ailleurs.
const refusJusqua = (v) => (!v || jourExiste(String(v).slice(0, 10)) ? null : { error: 'Date ou heure invalide.', code: 'date_invalide' });

const roomView = (id) => (id ? db.prepare('SELECT id, name, location, color FROM rooms WHERE id = ?').get(id) || null : null);

// Conflit de salle : un autre événement réserve la même salle sur un créneau qui chevauche.
function roomConflict(roomId, startsAt, endsAt, excludeId = null) {
  if (!roomId) return null;
  let sql = 'SELECT id, owner_id AS ownerId, title, chiffre, starts_at AS startsAt, ends_at AS endsAt FROM events WHERE room_id = ? AND starts_at < ? AND ends_at > ?';
  const params = [roomId, endsAt, startsAt];
  if (excludeId) { sql += ' AND id != ?'; params.push(excludeId); }
  return db.prepare(sql).get(...params) || null;
}

// Ce que le demandeur voit d'un créneau qui bloque la salle : le titre n'est montré qu'à
// son propriétaire, comme dans /rooms/:id/bookings. Avant, le 409 le donnait à quiconque
// tentait de réserver la même salle au même moment : lire l'agenda d'autrui à tâtons.
export function conflitVisible(clash, meId) {
  const titre = clash.chiffre ? LIBELLE_CHIFFRE : clash.title; // chiffré : le serveur ne le connaît pas
  return { title: clash.ownerId === meId ? titre : 'Occupé', startsAt: clash.startsAt, endsAt: clash.endsAt };
}

const view = (e, meId, occ = null) => {
  const invites = invitesOf(e.id);
  const mine = invites.find((i) => i.id === meId);
  return {
    id: e.id, title: e.title, description: e.description, location: e.location,
    // Contenu chiffré de bout en bout (titre, description, lieu) : l'appareil l'ouvre avec la
    // clé rendue ici pour CE compte. `origine` : un événement venu d'un agenda extérieur reste en clair.
    chiffre: vuePour(e.chiffre, meId), origine: e.origin || null,
    uid: e.uid || null, fuseau: e.fuseau || null, signature: e.signature ? JSON.parse(e.signature) : null,
    distants: vueDistants(e.id, e.owner_id === meId),
    startsAt: occ ? occ.startsAt : e.starts_at,
    endsAt: occ ? occ.endsAt : e.ends_at,
    allDay: !!e.all_day, color: e.color,
    reminderMinutes: e.reminder_minutes || 0,
    isConference: !!e.is_conference,
    roomId: e.room_id || null, room: roomView(e.room_id),
    recurrence: e.recurrence && e.recurrence !== 'none' ? e.recurrence : null,
    recurrenceUntil: e.recurrence_until || null,
    isOccurrence: !!occ,
    seriesStartsAt: e.starts_at, seriesEndsAt: e.ends_at,
    ownerId: e.owner_id, isOwner: e.owner_id === meId,
    invitees: invites,
    myStatus: e.owner_id === meId ? 'owner' : (mine ? mine.status : null),
  };
};

const RECURRENCES = ['daily', 'weekly', 'monthly'];
const rappelBorne = (v) => Math.min(Math.max(0, parseInt(v, 10) || 0), RAPPEL_MAX);
const exceptionsFor = (eventId) => {
  const map = {};
  for (const r of db.prepare('SELECT * FROM event_exceptions WHERE event_id = ?').all(eventId)) map[r.occ_date] = { ...r, annulee: !!r.cancelled, debut: r.starts_at, fin: r.ends_at };
  return map;
};

// Étend un événement en ses occurrences chevauchant [de, a] (ms au mur).
function expand(e, meId, de, a) {
  const repetition = RECURRENCES.includes(e.recurrence) ? e.recurrence : null;
  const serie = { debut: e.starts_at, fin: e.ends_at, repetition, jusqua: e.recurrence_until };
  return occurrencesDe(serie, repetition ? exceptionsFor(e.id) : null, de, a).map((o) => {
    if (!repetition) return view(e, meId);
    const heures = { startsAt: o.debut, endsAt: o.fin };
    const ex = o.exception;
    if (!ex) return { ...view(e, meId, heures), occurrenceDate: o.date };
    const merged = ex.chiffre
      ? { ...e, title: '', description: '', location: '', chiffre: ex.chiffre, color: ex.color ?? e.color }
      : { ...e, title: ex.title ?? e.title, description: ex.description ?? e.description, location: ex.location ?? e.location, color: ex.color ?? e.color };
    // `serie` : ce que dit la série, pour qui modifie « toute la série » depuis cette occurrence.
    const { title, description, location, color, chiffre, signature } = view(e, meId);
    return { ...view({ ...merged, signature: ex.signature }, meId, heures), isException: true, occurrenceDate: o.date, ...(e.owner_id === meId ? { serie: { title, description, location, color, chiffre, signature } } : {}) };
  });
}

// La plage demandée, en ms au mur. Une date seule vaut la journée entière.
const plage = (from, to) => {
  const t = (v, defaut) => { const m = v ? msDuMur(String(v)) : defaut; return Number.isNaN(m) ? defaut : m; };
  return [t(from, -Infinity), to && String(to).length <= 10 ? t(to, Infinity) + 86_340_000 : t(to, Infinity)];
};

// ── Liste (événements possédés OU sur lesquels on est invité) ────────────────
router.get('/', asyncHandler(async (req, res) => {
  const { from, to } = req.query;
  // Le filtre et l'expansion des récurrences se font en JS (un événement récurrent peut commencer
  // avant la plage et y projeter des occurrences, une occurrence peut avoir été avancée).
  let sql = `SELECT DISTINCT e.* FROM events e
             LEFT JOIN event_invites ei ON ei.event_id = e.id AND ei.user_id = ?
             WHERE (e.owner_id = ? OR ei.user_id = ?)`;
  const params = [req.user.id, req.user.id, req.user.id];
  sql += ' ORDER BY e.starts_at ASC';
  const [fromT, toT] = plage(from, to);
  const events = [];
  for (const e of db.prepare(sql).all(...params)) events.push(...expand(e, req.user.id, fromT, toT));
  events.push(...listerInvitations(req.user.id, fromT, toT));
  events.sort((a, b) => (a.startsAt < b.startsAt ? -1 : 1));
  res.json({ events });
}));

// ── Disponibilités (free/busy) des collègues sur une plage ───────────────────
// Disponibilités : créneaux occupés (heures seulement, jamais les titres) des seuls comptes
// dont on voit la présence — même organisation, ou personne ayant écrit dans un canal
// commun (services/visibilite.js). Pour tout autre adresse, la réponse est « inconnu »
// (null), exactement comme pour une adresse qui n'existe pas : on n'apprend même pas si
// elle a un compte.
export const FREEBUSY_MAX = 50;
router.get('/freebusy', (req, res) => {
  const emails = [...new Set(String(req.query.emails || '').split(',').map((e) => e.trim()).filter(Boolean))];
  if (emails.length > FREEBUSY_MAX) return res.status(400).json({ error: `Au plus ${FREEBUSY_MAX} adresses à la fois` });
  const { from, to } = req.query;
  const busy = {};
  for (const email of emails) {
    const id = emailToId(email);
    if (!id || !voit(req.user.id, id)) { busy[email] = null; continue; } // inconnu, ou non visible
    const [de, a] = plage(from, to);
    const evenements = db.prepare(`SELECT e.id, e.starts_at, e.ends_at, e.recurrence, e.recurrence_until FROM events e
               LEFT JOIN event_invites ei ON ei.event_id = e.id AND ei.user_id = ?
               WHERE (e.owner_id = ? OR (ei.user_id = ? AND ei.status = 'accepted'))`).all(id, id, id);
    busy[email] = evenements.flatMap((e) => {
      const repetition = RECURRENCES.includes(e.recurrence) ? e.recurrence : null;
      return occurrencesDe({ debut: e.starts_at, fin: e.ends_at, repetition, jusqua: e.recurrence_until }, repetition ? exceptionsFor(e.id) : null, de, a)
        .map((o) => ({ startsAt: o.debut, endsAt: o.fin }));
    });
    // Invitations acceptées d'autres serveurs : à l'heure de ce serveur, comme le reste.
    for (const i of listerInvitations(id, de, a)) {
      if (i.myStatus !== 'accepted' || i.annule) continue;
      const [s, f] = i.fuseau && !i.allDay ? [i.startsAt, i.endsAt].map((x) => murIci(instantDe(x, i.fuseau))) : [i.startsAt, i.endsAt];
      if (msDuMur(f) >= de && msDuMur(s) <= a) busy[email].push({ startsAt: s, endsAt: f });
    }
  }
  res.json({ busy });
});

router.post('/', asyncHandler(async (req, res) => {
  let { title, description = '', location = '', startsAt, endsAt, allDay = false, color = '#4f46e5', invitees = [], reminderMinutes = 0, isConference = false, roomId = null } = req.body;
  // Chiffré : le titre est DANS l'enveloppe, le serveur n'en garde rien en clair.
  const chiffre = req.body.chiffre ? validerEnveloppe(req.body.chiffre, { requis: [req.user.id] }) : null;
  if (chiffre) { title = ''; description = ''; location = ''; }
  if ((!title && !chiffre) || !startsAt || !endsAt) return res.status(400).json({ error: 'Titre, début et fin requis' });
  const refus = refusHoraire(startsAt, endsAt, !!allDay) || refusJusqua(req.body.recurrence && req.body.recurrenceUntil);
  if (refus) return res.status(400).json(refus);
  // Des personnes d'autres serveurs : tout est contrôlé avant d'enregistrer quoi que ce soit.
  const avecDistants = Array.isArray(req.body.distants) && req.body.distants.length > 0;
  const signes = avecDistants ? champsSignes(req.body, { debut: startsAt, fin: endsAt, chiffre }) : null;
  const distants = avecDistants ? await preparerDistants(req.body.distants, { proprietaire: req.user }) : null;
  if (signes && db.prepare('SELECT 1 FROM events WHERE uid = ?').get(signes.uid)) return res.status(409).json({ error: 'Cet événement est déjà enregistré.', code: 'uid_pris' });
  const reminder = rappelBorne(reminderMinutes);
  const room = roomId ? parseInt(roomId, 10) : null;
  const recurrence = RECURRENCES.includes(req.body.recurrence) ? req.body.recurrence : null;
  const recurrenceUntil = recurrence && req.body.recurrenceUntil ? String(req.body.recurrenceUntil).slice(0, 10) : null;
  const clash = roomConflict(room, startsAt, endsAt);
  if (clash) return res.status(409).json({ error: 'Salle déjà réservée sur ce créneau', conflict: conflitVisible(clash, req.user.id) });
  const info = db.prepare('INSERT INTO events (owner_id, title, description, location, starts_at, ends_at, all_day, color, reminder_minutes, is_conference, room_id, recurrence, recurrence_until, chiffre) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(req.user.id, title, description, location, startsAt, endsAt, allDay ? 1 : 0, color, reminder, isConference ? 1 : 0, room, recurrence, recurrenceUntil, chiffre);
  setInvites(info.lastInsertRowid, invitees);
  if (signes) {
    db.prepare('UPDATE events SET uid = ?, fuseau = ?, signature = ? WHERE id = ?').run(signes.uid, signes.fuseau, signes.signature, info.lastInsertRowid);
    enregistrerDistants(info.lastInsertRowid, distants, { horaires: true });
  } else if (fuseauConnu(req.body.fuseau)) db.prepare('UPDATE events SET fuseau = ? WHERE id = ?').run(req.body.fuseau, info.lastInsertRowid); // pour inviter ailleurs plus tard
  res.status(201).json({ event: view(db.prepare('SELECT * FROM events WHERE id = ?').get(info.lastInsertRowid), req.user.id), ...nonInvites(invitees) });
}));

// Ce qui ne regarde que ce serveur : modifiable sans rien dire aux personnes d'autres serveurs.
const PROPRE_A_CE_SERVEUR = new Set(['reminderMinutes', 'roomId', 'isConference', 'invitees']);
const PAS_A_JOUR = { error: 'Cet événement a des invités d’un autre serveur : modifiez-le depuis une application à jour (rechargez la page).', code: 'distants_requis' };

router.patch('/:id', asyncHandler(async (req, res) => {
  const lire = () => db.prepare('SELECT * FROM events WHERE id = ? AND owner_id = ?').get(req.params.id, req.user.id);
  let e = lire();
  if (!e) return res.status(404).json({ error: 'Événement introuvable (réservé au créateur)' });
  const avecDistants = Array.isArray(req.body.distants);
  let distants = null;
  if (avecDistants) {
    distants = await preparerDistants(req.body.distants, { proprietaire: req.user, eventId: e.id });
    e = lire(); // le temps de demander aux autres serveurs, il a pu changer ou disparaître
    if (!e) return res.status(404).json({ error: 'Événement introuvable (réservé au créateur)' });
  } else if (aDesDistants(e.id) && Object.keys(req.body).some((k) => !PROPRE_A_CE_SERVEUR.has(k))) return res.status(409).json(PAS_A_JOUR);
  // L'horaire qu'aura l'événement. Déjà enregistré tel quel (un ancien événement mal formé), il ne
  // bloque rien : une application qui renvoie tout avec un nouveau titre doit pouvoir l'enregistrer.
  if ([['startsAt', e.starts_at], ['endsAt', e.ends_at]].some(([k, garde]) => k in req.body && ecritureSignee(req.body[k]) !== ecritureSignee(garde))) {
    const refus = refusHoraire('startsAt' in req.body ? req.body.startsAt : e.starts_at, 'endsAt' in req.body ? req.body.endsAt : e.ends_at, 'allDay' in req.body ? !!req.body.allDay : !!e.all_day);
    if (refus) return res.status(400).json(refus);
  }
  if (req.body.recurrenceUntil && req.body.recurrenceUntil !== e.recurrence_until) {
    const refus = refusJusqua(req.body.recurrenceUntil);
    if (refus) return res.status(400).json(refus);
  }
  // Vérifie le conflit de salle avec les valeurs effectives (corps ou existant)
  if ('roomId' in req.body || 'startsAt' in req.body || 'endsAt' in req.body) {
    const room = ('roomId' in req.body) ? (req.body.roomId ? parseInt(req.body.roomId, 10) : null) : e.room_id;
    const start = req.body.startsAt || e.starts_at;
    const end = req.body.endsAt || e.ends_at;
    const clash = roomConflict(room, start, end, e.id);
    if (clash) return res.status(409).json({ error: 'Salle déjà réservée sur ce créneau', conflict: conflitVisible(clash, req.user.id) });
  }
  // Un événement chiffré ne redevient jamais lisible par le serveur : son contenu ne change
  // que par une nouvelle enveloppe, et changer ses invités demande de la rechiffrer pour eux.
  const chiffre = req.body.chiffre ? validerEnveloppe(req.body.chiffre, { requis: [e.owner_id] }) : null;
  if (!chiffre && e.chiffre && ['title', 'description', 'location'].some((k) => k in req.body)) {
    return res.status(400).json({ error: 'Cet événement est chiffré : son contenu se modifie depuis une application à jour.', code: 'chiffre_requis' });
  }
  if (!chiffre && e.chiffre && Array.isArray(req.body.invitees)) {
    return res.status(409).json({ error: "Changer les invités d'un événement chiffré demande de le rechiffrer pour eux.", code: 'rechiffrement_requis' });
  }
  // Signé par l'appareil : les horaires qu'aura l'événement après cette modification.
  const signes = distants?.length ? champsSignes(req.body, { debut: req.body.startsAt || ecritureSignee(e.starts_at), fin: req.body.endsAt || ecritureSignee(e.ends_at), chiffre }) : null;
  if (signes && (e.uid ? e.uid !== signes.uid : db.prepare('SELECT 1 FROM events WHERE uid = ?').get(signes.uid))) {
    return res.status(409).json({ error: 'Cet événement a déjà un autre identifiant : rechargez l’agenda.', code: 'uid_pris' });
  }
  const map = chiffre
    ? { startsAt: 'starts_at', endsAt: 'ends_at', color: 'color' }
    : { title: 'title', description: 'description', location: 'location', startsAt: 'starts_at', endsAt: 'ends_at', color: 'color' };
  const sets = [], params = [];
  if (chiffre) { sets.push("chiffre = ?, title = '', description = '', location = ''"); params.push(chiffre); }
  for (const [k, col] of Object.entries(map)) if (k in req.body) { sets.push(`${col} = ?`); params.push(req.body[k]); }
  if ('allDay' in req.body) { sets.push('all_day = ?'); params.push(req.body.allDay ? 1 : 0); }
  if ('roomId' in req.body) { sets.push('room_id = ?'); params.push(req.body.roomId ? parseInt(req.body.roomId, 10) : null); }
  if ('reminderMinutes' in req.body) { sets.push('reminder_minutes = ?'); params.push(rappelBorne(req.body.reminderMinutes)); }
  if ('isConference' in req.body) { sets.push('is_conference = ?'); params.push(req.body.isConference ? 1 : 0); }
  if ('recurrence' in req.body) {
    const rec = RECURRENCES.includes(req.body.recurrence) ? req.body.recurrence : null;
    sets.push('recurrence = ?'); params.push(rec);
    sets.push('recurrence_until = ?'); params.push(rec && req.body.recurrenceUntil ? String(req.body.recurrenceUntil).slice(0, 10) : null);
  } else if ('recurrenceUntil' in req.body) {
    sets.push('recurrence_until = ?'); params.push(req.body.recurrenceUntil ? String(req.body.recurrenceUntil).slice(0, 10) : null);
  }
  // Reprogrammer le rappel si l'heure de début ou le rappel change
  if ('startsAt' in req.body || 'reminderMinutes' in req.body) sets.push('reminder_sent = 0, reminder_fait = NULL');
  // Re-annoncer la salle si l'heure ou le drapeau conférence change
  if ('startsAt' in req.body || 'isConference' in req.body) sets.push('room_announced = 0');
  if (signes) {
    sets.push('uid = ?, fuseau = ?, signature = ?'); params.push(signes.uid, signes.fuseau, signes.signature);
    // Ancien événement écrit autrement (espace, secondes) : l'écriture signée devient la sienne.
    for (const [k, col] of [['startsAt', 'starts_at'], ['endsAt', 'ends_at']]) if (!(k in req.body)) { sets.push(`${col} = ?`); params.push(ecritureSignee(e[col])); }
  }
  if (sets.length) { params.push(e.id); db.prepare(`UPDATE events SET ${sets.join(', ')} WHERE id = ?`).run(...params); }
  const apres = lire();
  const aChange = (champs) => champs.some((k) => (apres[k] || null) !== (e[k] || null));
  const horaires = aChange(['starts_at', 'ends_at', 'all_day', 'recurrence', 'recurrence_until']);
  if (Array.isArray(req.body.invitees)) setInvites(e.id, req.body.invitees, horaires);
  if (avecDistants) enregistrerDistants(e.id, distants, { horaires: horaires || aChange(['fuseau']) });
  res.json({ event: view(lire(), req.user.id), ...nonInvites(req.body.invitees) });
}));

// ── Exception sur une occurrence (annuler ou modifier une seule répétition) ──
router.post('/:id/exception', (req, res) => {
  const e = db.prepare('SELECT * FROM events WHERE id = ? AND owner_id = ?').get(req.params.id, req.user.id);
  if (!e) return res.status(404).json({ error: 'Événement introuvable (réservé au créateur)' });
  if (!e.recurrence || e.recurrence === 'none') return res.status(400).json({ error: 'Événement non récurrent' });
  const date = String(req.body.date || '').slice(0, 10);
  if (!jourExiste(date)) return res.status(400).json({ error: "Date d'occurrence invalide" });
  if (!req.body.cancelled && (req.body.startsAt != null || req.body.endsAt != null)) {
    const garde = db.prepare('SELECT starts_at, ends_at FROM event_exceptions WHERE event_id = ? AND occ_date = ?').get(e.id, date);
    const pareil = garde && garde.starts_at === (req.body.startsAt ?? null) && garde.ends_at === (req.body.endsAt ?? null);
    // Un seul des deux est donné : l'autre reste celui de la série, ce jour-là.
    const d0 = msDuMur(e.starts_at); const jour = msDuMur(murDeMs(d0).slice(0, 10));
    const deSerie = (v) => murDeMs(msDuMur(date) + msDuMur(v) - jour);
    const refus = pareil || Number.isNaN(d0) || Number.isNaN(msDuMur(e.ends_at)) ? null
      : refusHoraire(req.body.startsAt ?? deSerie(e.starts_at), req.body.endsAt ?? deSerie(e.ends_at), !!e.all_day);
    if (refus) return res.status(400).json(refus);
  }
  // Conflit de salle pour une occurrence rééchelonnée (si on déplace l'occurrence avec salle)
  if (!req.body.cancelled && req.body.startsAt && req.body.endsAt && e.room_id) {
    const clash = roomConflict(e.room_id, req.body.startsAt, req.body.endsAt, e.id);
    if (clash) return res.status(409).json({ error: 'Salle déjà réservée sur ce créneau', conflict: conflitVisible(clash, req.user.id) });
  }
  const chiffre = req.body.chiffre ? validerEnveloppe(req.body.chiffre, { requis: [e.owner_id] }) : null;
  if (!chiffre && e.chiffre && ['title', 'description', 'location'].some((k) => req.body[k] != null)) {
    return res.status(400).json({ error: 'Cet événement est chiffré : son contenu se modifie depuis une application à jour.', code: 'chiffre_requis' });
  }
  const loin = aDesDistants(e.id);
  const annulee = !!req.body.cancelled;
  if (loin && !annulee && !(chiffre && Array.isArray(req.body.distants) && req.body.signature)) return res.status(409).json(PAS_A_JOUR);
  const signes = loin && !annulee ? champsSignes({ ...req.body, uid: e.uid, fuseau: e.fuseau }, { debut: req.body.startsAt, fin: req.body.endsAt, chiffre }) : null;
  db.prepare(`INSERT INTO event_exceptions (event_id, occ_date, cancelled, title, description, location, starts_at, ends_at, color, chiffre, signature, cles_distantes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(event_id, occ_date) DO UPDATE SET
                cancelled = excluded.cancelled, title = excluded.title, description = excluded.description,
                location = excluded.location, starts_at = excluded.starts_at, ends_at = excluded.ends_at, color = excluded.color,
                chiffre = excluded.chiffre, signature = excluded.signature, cles_distantes = excluded.cles_distantes`)
    .run(e.id, date, req.body.cancelled ? 1 : 0,
      chiffre ? null : req.body.title ?? null, chiffre ? null : req.body.description ?? null, chiffre ? null : req.body.location ?? null,
      req.body.startsAt ?? null, req.body.endsAt ?? null, req.body.color ?? null, chiffre,
      signes?.signature ?? null, signes ? clesDException(e.id, req.body.distants) : null);
  if (loin) enregistrerDistants(e.id, null);
  res.json({ ok: true });
});

// ── Invitations reçues d'un autre serveur (docs/agenda-entre-serveurs.md) ────
router.patch('/distants/:domaine/:uid', (req, res) => {
  const event = modifierInvitation(req.user.id, req.params.domaine, req.params.uid, req.body || {});
  if (!event) return res.status(404).json({ error: 'Invitation introuvable' });
  res.json({ event });
});
router.delete('/distants/:domaine/:uid', (req, res) => {
  if (!retirerInvitation(req.user.id, req.params.domaine, req.params.uid)) return res.status(404).json({ error: 'Invitation introuvable' });
  res.json({ ok: true });
});

// ── RSVP (un invité accepte / refuse) ────────────────────────────────────────
router.patch('/:id/rsvp', (req, res) => {
  const status = ['accepted', 'declined', 'pending'].includes(req.body.status) ? req.body.status : null;
  if (!status) return res.status(400).json({ error: 'Statut invalide' });
  const inv = db.prepare('SELECT * FROM event_invites WHERE event_id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!inv) return res.status(404).json({ error: 'Vous n\'êtes pas invité à cet événement' });
  db.prepare('UPDATE event_invites SET status = ? WHERE id = ?').run(status, inv.id);
  res.json({ event: view(db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.id), req.user.id) });
});

router.delete('/:id', (req, res) => {
  const info = db.prepare('DELETE FROM events WHERE id = ? AND owner_id = ?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Événement introuvable' });
  traiterAgenda().catch(() => {}); // prévenir les personnes d'autres serveurs
  res.json({ ok: true });
});

export default router;
