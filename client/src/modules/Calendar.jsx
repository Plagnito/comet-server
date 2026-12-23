import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { chiffrerAncien, exterieur } from '../agenda-chiffre.js';
import { fuseauLocal, villeDuFuseau, nouvelUid } from '../agenda-distant.js';
import { enregistrer, changerPortee, formulaireDe, uneOccurrence, horaireFige, adressesDe as splitEmails } from '../agenda-enregistrer.js';
import { jourExiste, parJour, reperes, quand, horaireDe, changerDebut, changerFin } from '../agenda-jours.js';
import { lireAgenda, etatAgenda, supprimerEvenement } from '../agenda-lire.js';
import { InvitationDistante, InvitesDistants, LieuEtDescription } from '../components/AgendaDistant.jsx';
import Icon from '../components/Icon.jsx';
import { tr, locale } from '../i18n.js';

const DOW = [tr("Lun"), tr("Mar"), tr("Mer"), tr("Jeu"), tr("Ven"), tr("Sam"), tr("Dim")];
const EV_COLORS = ['#4f46e5', '#0d9488', '#ea580c', '#db2777', '#7c3aed'];
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayKey = keyOf(new Date());
const blankForm = (date) => ({ id: null, title: '', location: '', description: '', date, start: '09:00', dateFin: date, end: '10:00', color: EV_COLORS[0], invitees: '', reminder: 0, isConference: false, roomId: '', recurrence: '', recurrenceUntil: '', occurrenceDate: null, scope: 'series', isOwner: true, myStatus: 'owner', inviteeList: [], uid: nouvelUid(), source: null });
const RECUR_OPTS = [['', tr("Ne se répète pas")], ['daily', tr("Tous les jours")], ['weekly', tr("Toutes les semaines")], ['monthly', tr("Tous les mois")]];
const REMINDER_OPTS = [[0, tr("Aucun")], [5, tr("5 min avant")], [10, tr("10 min avant")], [15, tr("15 min avant")], [30, tr("30 min avant")], [60, tr("1 h avant")], [120, tr("2 h avant")], [1440, tr("1 jour avant")]];
const STATUS_LABEL = { pending: tr("En attente"), accepted: tr("Accepté"), declined: tr("Refusé") };
const STATUS_COLOR = { pending: 'var(--muted)', accepted: '#16a34a', declined: 'var(--danger)' };

/** Une série rend plusieurs fois le même `id` : une par occurrence. */
const cleDe = (ev) => `${ev.id}|${ev.occurrenceDate || ''}`;

export default function Calendar({ agendaPing }) {
  const [cursor, setCursor] = useState(() => { const d = new Date(); d.setDate(1); return d; });
  const [events, setEvents] = useState([]);
  const [form, setForm] = useState(null);
  const [fb, setFb] = useState(null); // { email: 'free'|'busy'|'unknown' }
  const [rooms, setRooms] = useState([]);
  const [err, setErr] = useState('');
  const [lue, setLue] = useState(null); // la plage que montrent `events`
  const [panne, setPanne] = useState(null); // { plage, raison }
  const [deplie, setDeplie] = useState(null); // le jour dont on montre tous les événements
  const [autreFin, setAutreFin] = useState(false); // date de fin demandée, même égale à celle de début
  const [avis, setAvis] = useState('');
  const [occupe, setOccupe] = useState(false);
  const { user, privateKey, myPublicKey, signIdentity } = useAuth();
  const moi = { email: user?.email, publicKey: myPublicKey };
  const migre = useRef(false);
  const chargement = useRef(0);
  useEffect(() => { api.get('/rooms').then((r) => setRooms(r.rooms)).catch(() => {}); }, []);

  const cells = useMemo(() => {
    const y = cursor.getFullYear(), m = cursor.getMonth();
    const startDow = (new Date(y, m, 1).getDay() + 6) % 7;
    return Array.from({ length: 42 }, (_, i) => new Date(y, m, 1 - startDow + i));
  }, [cursor]);

  const [de, a] = [keyOf(cells[0]), keyOf(cells[41])];
  async function load() {
    const n = ++chargement.current; // une réponse en retard n'écrase pas la dernière
    setPanne(null);
    const r = await lireAgenda({ de, a }, privateKey);
    if (n !== chargement.current) return;
    if (r.panne) { setPanne({ plage: de, raison: r.panne }); return; }
    setEvents(r.evenements); setLue(de);
    // Les événements d'avant le chiffrement le deviennent, une fois, depuis cet appareil.
    if (!migre.current && privateKey && myPublicKey && r.bruts.some((ev) => ev.isOwner && !ev.chiffre && !exterieur(ev))) {
      migre.current = true;
      chiffrerAncien({ evenements: r.evenements }, moi).then((faits) => { if (faits) load(); }).catch(() => { migre.current = false; });
    }
  }
  const etat = etatAgenda({ plage: de, lue, panne });
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [cursor, privateKey, agendaPing]);
  // Entre-temps, la fenêtre a pu se fermer ou montrer un autre événement.
  const portee = async (scope) => {
    const suivant = await changerPortee(form, scope, privateKey);
    setForm((f) => (f === form ? suivant : f));
  };

  // Par jour d'ICI : les invitations d'autres serveurs sont déjà à l'heure de cet appareil.
  const byDay = useMemo(() => parJour(events, de, a), [events, de, a]);

  const isRecurOcc = (f) => f.id && f.recurrence && f.occurrenceDate;
  const nbInvites = (ev) => ev.invitees.length + (ev.distants?.length || 0);

  async function submit(e) {
    e.preventDefault();
    if (!form.isOwner || !form.title.trim() || occupe) return;
    setErr(''); setOccupe(true);
    try {
      const r = await enregistrer(form, {
        moi, identite: signIdentity, privateKey, confirmer: (texte) => window.confirm(texte),
        // Un serveur plus ancien ne rend pas `distants` sur ses événements.
        serveurAncien: events.some((ev) => ev.isOwner) && !events.some((ev) => ev.isOwner && 'distants' in ev),
      });
      if (!r.ok) { setErr(r.erreur); return; } // la saisie reste à l'écran
      setAvis(r.avis);
    } catch (e2) {
      const c = e2.data?.conflict;
      setErr(e2.status === 409 && (c || !e2.data?.code) ? tr("Salle déjà réservée{v1} sur ce créneau.", { v1: c ? tr(" (« {titre} »)", { titre: c.title }) : '' }) : e2.message);
      return;
    } finally { setOccupe(false); }
    fermer(); load();
  }
  const fermer = () => { setForm(null); setFb(null); };
  const nouveau = (jour) => { setFb(null); setErr(''); setAutreFin(false); setForm(blankForm(jour)); };
  async function retirer(action) {
    if (occupe) return;
    setErr(''); setOccupe(true);
    try { setAvis((await action()) || ''); } catch (e) { setErr(e.message); return; } finally { setOccupe(false); }
    fermer(); load();
  }
  const cancelOccurrence = () => retirer(async () => { await api.post(`/calendar/${form.id}/exception`, { date: form.occurrenceDate, cancelled: true }); });
  const del = () => retirer(() => supprimerEvenement(form.id));
  async function rsvp(status) { const r = await api.patch(`/calendar/${form.id}/rsvp`, { status }); setForm((f) => ({ ...f, myStatus: r.event.myStatus, inviteeList: r.event.invitees })); load(); }

  async function checkFreeBusy() {
    const emails = splitEmails(form.invitees);
    if (!emails.length) { setFb({}); return; }
    const { busy } = await api.get(`/calendar/freebusy?emails=${encodeURIComponent(emails.join(','))}&from=${form.date}&to=${form.dateFin || form.date}T23:59`);
    const { debut: start, fin } = horaireDe(form);
    const end = form.journee ? `${form.dateFin}T23:59` : fin;
    const out = {};
    for (const email of emails) {
      const slots = busy[email];
      if (slots == null) { out[email] = 'unknown'; continue; }
      out[email] = slots.some((s) => s.startsAt < end && s.endsAt > start) ? 'busy' : 'free';
    }
    setFb(out);
  }

  function openEvent(e, ev) {
    e.stopPropagation();
    setFb(null); setErr(''); setAutreFin(ev.endsAt.slice(0, 10) !== ev.startsAt.slice(0, 10));
    // On charge l'occurrence cliquée ; le choix « cette occurrence / série » se fait dans le formulaire.
    setForm(formulaireDe(ev));
  }

  const monthLabel = cursor.toLocaleDateString(locale(), { month: 'long', year: 'numeric' });
  const shift = (n) => setCursor((c) => new Date(c.getFullYear(), c.getMonth() + n, 1));
  const isInvitee = form && !form.isOwner;
  const fige = !!form && horaireFige(form);
  const finAilleurs = !!form && (autreFin || (jourExiste(form.date) && form.dateFin !== form.date)); // pas pendant la frappe
  // L'événement ouvert, tel que rechargé : une réponse arrivée entre-temps s'y voit.
  const ouvert = form?.source ? events.find((ev) => cleDe(ev) === cleDe(form.source)) || form.source : null;
  const fuseauAilleurs = form?.isOwner && ouvert?.fuseau && ouvert.fuseau !== fuseauLocal() ? ouvert.fuseau : null;

  return (
    <div className="pane">
      {avis && <div className="alert" role="status" style={{ margin: '0 0 10px' }} onClick={() => setAvis('')}>{avis}</div>}
      <div className="cal-head">
        <h2>{monthLabel}</h2>
        {etat.attente && <span className="setting-desc" role="status">{tr("Chargement…")}</span>}
        <button className="icon-btn" title={tr("Mois précédent")} aria-label={tr("Mois précédent")} onClick={() => shift(-1)}><Icon name="chevronLeft" size={16} /></button>
        <button className="btn ghost" onClick={() => { const d = new Date(); d.setDate(1); setCursor(d); }}>{tr("Aujourd'hui")}</button>
        <button className="icon-btn" title={tr("Mois suivant")} aria-label={tr("Mois suivant")} onClick={() => shift(1)}><Icon name="chevronRight" size={16} /></button>
        <button className="btn" onClick={() => nouveau(todayKey)}><Icon name="plus" size={16} /> {tr("Événement")}</button>
      </div>

      {etat.texte && (
        <div className="alert cal-panne" role="alert">
          <span>{etat.texte}</span>
          <button type="button" className="btn ghost" onClick={load}>{tr("Réessayer")}</button>
        </div>
      )}

      <div className={`cal-grid ${etat.inconnu ? 'inconnu' : ''}`} aria-busy={etat.attente}>
        {DOW.map((d) => <div key={d} className="cal-dow">{d}</div>)}
        {cells.map((d) => {
          const k = keyOf(d);
          const out = d.getMonth() !== cursor.getMonth();
          const dayEvents = byDay[k] || [];
          return (
            <div key={k} className={`cal-cell ${out ? 'out' : ''} ${k === todayKey ? 'today' : ''}`} onClick={() => nouveau(k)}>
              <div className="num">{d.getDate()}</div>
              {(deplie === k ? dayEvents : dayEvents.slice(0, 4)).map(({ ev, suite }) => (
                <div key={cleDe(ev)} className="cal-ev" title={`${quand(ev)} · ${ev.annule ? tr("Annulé : {titre}", { titre: ev.title }) : ev.title}${ev.room ? ` · ${ev.room.name}` : ''}${nbInvites(ev) ? tr(" · {n} invité(s)", { n: nbInvites(ev) }) : ''}${ev.nonSigne ? tr(" · non signé") : ''}`}
                  style={{ background: ev.color, opacity: ev.myStatus === 'declined' ? 0.4 : ev.annule ? 0.6 : 1, textDecoration: ev.annule ? 'line-through' : 'none', fontStyle: ev.myStatus === 'pending' ? 'italic' : 'normal' }}
                  onClick={(e) => openEvent(e, ev)}>
                  {reperes({ ev, suite })}{ev.title}{ev.recurrence ? ' ↻' : ''}{!ev.isOwner ? ' ◂' : ''}
                </div>
              ))}
              {dayEvents.length > 4 && deplie !== k && (
                <button type="button" className="cal-more" onClick={(e) => { e.stopPropagation(); setDeplie(k); }}>{tr("+{v1} autre(s)", { v1: dayEvents.length - 4 })}</button>
              )}
            </div>
          );
        })}
      </div>

      {/* Sous <body>, comme dans Fichiers : dans le panneau, elle remontait avec la page défilée. */}
      {form && createPortal(
        <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) fermer(); }}>
          <form className="modal agenda-modale" onSubmit={submit}>
            <h3>{ouvert?.distant ? ouvert.title : isInvitee ? form.title : form.id ? tr("Modifier l'événement") : tr("Nouvel événement")}</h3>

            {isInvitee && ouvert?.distant ? (
              <InvitationDistante ev={ouvert} key={cleDe(ouvert)} rappels={REMINDER_OPTS} etat={STATUS_LABEL} couleur={STATUS_COLOR} change={load} retiree={() => { fermer(); load(); }}
                repetition={ouvert.recurrence ? RECUR_OPTS.find(([v]) => v === ouvert.recurrence)?.[1] : ''} />
            ) : isInvitee ? (
              <>
                <div className="setting-desc" style={{ fontSize: 13.5 }}>
                  {quand(ouvert)}
                </div>
                <LieuEtDescription ev={ouvert} />
                <div className="setting-desc">{tr("Vous êtes invité(e). Votre réponse : <1>{v1}</1>", { v1: STATUS_LABEL[form.myStatus] || '—' }, [<b style={{ color: STATUS_COLOR[form.myStatus] }} />])}</div>
                <div style={{ display: 'flex', gap: 8, margin: '12px 0' }}>
                  <button type="button" className="btn" style={{ background: '#16a34a' }} onClick={() => rsvp('accepted')}>{tr("Accepter")}</button>
                  <button type="button" className="btn" style={{ background: 'var(--danger)' }} onClick={() => rsvp('declined')}>{tr("Refuser")}</button>
                </div>
              </>
            ) : (
              <>
                <div className="field"><label>{tr("Titre *")}</label><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} autoFocus /></div>
                <div className="setting-desc" style={{ marginTop: -4, marginBottom: 8, display: 'flex', gap: 6, alignItems: 'center' }}>
                  <Icon name="lock" size={13} />
                  {exterieur(form)
                    ? tr("Venu d’un agenda extérieur : cet événement n’est pas chiffré.")
                    : tr("Titre, lieu et description chiffrés de bout en bout : seuls vous et vos invités les lisez. Le serveur ne voit que l’horaire.")}
                </div>
                {isRecurOcc(form) && (
                  <div className="field">
                    <label>{tr("Portée")}</label>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className={`btn ${form.scope === 'occurrence' ? '' : 'ghost'}`} style={{ flex: 1 }} onClick={() => portee('occurrence')}>{tr("Cette occurrence")}</button>
                      <button type="button" className={`btn ${form.scope === 'series' ? '' : 'ghost'}`} style={{ flex: 1 }} onClick={() => portee('series')}>{tr("Toute la série")}</button>
                    </div>
                    {form.scope === 'series' && <div className="setting-desc" style={{ marginTop: 4 }}>{tr("L'horaire de base de la série n'est pas modifié ici.")}</div>}
                  </div>
                )}
                <div className="row2">
                  <div className="field"><label htmlFor="ev-date">{tr("Date")}</label><input id="ev-date" type="date" value={form.date} disabled={fige} onChange={(e) => setForm(changerDebut(form, { date: e.target.value }))} /></div>
                  {finAilleurs && <div className="field"><label htmlFor="ev-date-fin">{tr("Date de fin")}</label><input id="ev-date-fin" type="date" value={form.dateFin} disabled={fige} onChange={(e) => { setAutreFin(true); setForm(changerFin(form, { dateFin: e.target.value })); }} /></div>}
                </div>
                {!form.journee && (
                  <div className="row2">
                    <div className="field"><label htmlFor="ev-debut">{tr("Début")}</label><input id="ev-debut" type="time" value={form.start} disabled={fige} onChange={(e) => setForm(changerDebut(form, { start: e.target.value }))} /></div>
                    <div className="field"><label htmlFor="ev-fin">{tr("Fin")}</label><input id="ev-fin" type="time" value={form.end} disabled={fige} onChange={(e) => setForm(changerFin(form, { end: e.target.value }))} /></div>
                  </div>
                )}
                {!finAilleurs && !fige && <button type="button" className="cal-autre-fin" onClick={() => setAutreFin(true)}>{tr("Se termine un autre jour")}</button>}
                {fuseauAilleurs && <div className="setting-desc">{tr("Horaires dans le fuseau de l’événement ({ville}), pas dans celui de cet appareil.", { ville: villeDuFuseau(fuseauAilleurs) })}</div>}
                <div className="field" style={{ marginTop: 12 }}><label htmlFor="ev-lieu">{tr("Lieu")}</label><input id="ev-lieu" value={form.location} maxLength={300} onChange={(e) => setForm({ ...form, location: e.target.value })} /></div>
                <div className="field" style={{ marginTop: 12 }}><label htmlFor="ev-description">{tr("Description")}</label><textarea id="ev-description" rows={3} value={form.description} maxLength={8000} style={{ resize: 'vertical' }} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
                <div className="field" style={{ marginTop: 12 }}>
                  <label>{tr("Inviter (e-mails séparés par des virgules)")}</label>
                  <input value={form.invitees} onChange={(e) => setForm({ ...form, invitees: e.target.value })} placeholder="lea@crymios.mail, marc@crymios.mail" disabled={uneOccurrence(form)} />
                  {uneOccurrence(form) && <div className="setting-desc">{tr("Les invités se changent pour toute la série.")}</div>}
                </div>
                {splitEmails(form.invitees).length > 0 && (
                  <button type="button" className="btn ghost" style={{ marginTop: 8 }} onClick={checkFreeBusy}><Icon name="clock" size={15} /> {tr("Vérifier les disponibilités")}</button>
                )}
                {/* Disponibilités */}
                {fb && Object.keys(fb).length > 0 && (
                  <div className="card" style={{ marginTop: 12, padding: '6px 0' }}>
                    {Object.entries(fb).map(([email, st]) => (
                      <div key={email} className="alias-row" style={{ padding: '7px 12px' }}>
                        <span style={{ flex: 1, fontSize: 13 }}>{email}</span>
                        <span style={{ fontSize: 12, fontWeight: 600, color: st === 'busy' ? 'var(--danger)' : st === 'free' ? '#16a34a' : 'var(--muted)' }}>
                          {st === 'busy' ? tr("Occupé") : st === 'free' ? tr("Libre") : tr("Inconnu")}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="field" style={{ marginTop: 12 }}>
                  <label><Icon name="bell" size={13} /> {tr("Rappel")}</label>
                  <select value={form.reminder} onChange={(e) => setForm({ ...form, reminder: Number(e.target.value) })}>
                    {REMINDER_OPTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </div>
                <label className="check-row" style={{ marginTop: 12 }}>
                  <input type="checkbox" checked={form.isConference} onChange={(e) => setForm({ ...form, isConference: e.target.checked })} />
                  <span><Icon name="video" size={13} /> {tr("Salle de conférence (créée automatiquement par le connecteur)")}</span>
                </label>
                {rooms.length > 0 && (
                  <div className="field" style={{ marginTop: 12 }}>
                    <label><Icon name="building" size={13} /> {tr("Salle de réunion")}</label>
                    <select value={form.roomId} onChange={(e) => setForm({ ...form, roomId: e.target.value })}>
                      <option value="">{tr("Aucune")}</option>
                      {rooms.map((rm) => <option key={rm.id} value={rm.id}>{rm.name}{rm.location ? ` — ${rm.location}` : ''}{rm.capacity ? ` (${rm.capacity}p)` : ''}</option>)}
                    </select>
                  </div>
                )}
                <div className="field" style={{ marginTop: 12 }}>
                  <label><Icon name="calendar" size={13} /> {tr("Récurrence")}</label>
                  <select value={form.recurrence} onChange={(e) => setForm({ ...form, recurrence: e.target.value })}>
                    {RECUR_OPTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </div>
                {form.recurrence && (
                  <div className="field" style={{ marginTop: 8 }}>
                    <label>{tr("Répéter jusqu'au (optionnel)")}</label>
                    <input type="date" value={form.recurrenceUntil} onChange={(e) => setForm({ ...form, recurrenceUntil: e.target.value })} />
                  </div>
                )}
                {form.recurrence && form.id && <div className="setting-desc" style={{ marginTop: 4 }}>{tr("Les modifications s'appliquent à toute la série.")}</div>}
                <div className="field" style={{ marginTop: 12 }}>
                  <label>{tr("Couleur")}</label>
                  <div className="swatch-row">
                    {EV_COLORS.map((c) => <button type="button" key={c} className="swatch-lg" onClick={() => setForm({ ...form, color: c })} style={{ background: c, outline: form.color === c ? '2px solid var(--text)' : 'none', outlineOffset: 2 }} />)}
                  </div>
                </div>
              </>
            )}

            {/* Liste des invités + statuts */}
            {form.inviteeList && form.inviteeList.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <label className="setting-desc" style={{ fontWeight: 600 }}>{tr("Invités")}</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                  {form.inviteeList.map((i) => (
                    <span key={i.id} className="chip"><span style={{ width: 7, height: 7, borderRadius: '50%', background: STATUS_COLOR[i.status] }} />{i.displayName}</span>
                  ))}
                </div>
              </div>
            )}

            {form.isOwner && ouvert?.distants?.length > 0 && <InvitesDistants liste={ouvert.distants} etat={STATUS_LABEL} couleur={STATUS_COLOR} />}

            {err && <div className="alert" style={{ marginTop: 12 }}>{err}</div>}
            <div className="modal-foot">
              {form.id && form.isOwner && (isRecurOcc(form) ? (
                <span style={{ marginRight: 'auto', display: 'flex', gap: 6 }}>
                  <button type="button" className="icon-btn" style={{ color: 'var(--danger)' }} disabled={occupe} onClick={cancelOccurrence}><Icon name="trash" size={15} /> {tr("Cette occurrence")}</button>
                  <button type="button" className="icon-btn" style={{ color: 'var(--danger)' }} disabled={occupe} onClick={del}>{tr("La série")}</button>
                </span>
              ) : (
                <button type="button" className="icon-btn" style={{ marginRight: 'auto', color: 'var(--danger)' }} disabled={occupe} onClick={del}><Icon name="trash" size={16} /> {tr("Supprimer")}</button>
              ))}
              <button type="button" className="btn ghost" onClick={fermer}>{tr("Fermer")}</button>
              {!isInvitee && <button className="btn" disabled={occupe}>{form.id ? tr("Enregistrer") : tr("Créer")}</button>}
            </div>
          </form>
        </div>,
        document.body,
      )}
    </div>
  );
}
