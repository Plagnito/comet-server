// Administration : un tableau de bord à sections (barre latérale, recherche, tuiles chiffrées,
// graphiques en cartes). Les chiffres viennent de ce que le serveur mesure lui-même, en
// mémoire, depuis son démarrage : rien n'est inventé pour la période d'avant.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { Avatar, MODULES } from '../components/shell-meta.jsx';
import Icon from '../components/Icon.jsx';
import AdminFederation from '../components/AdminFederation.jsx';
import AdminActivite from '../components/AdminActivite.jsx';
import AdminDomainesPro from '../components/AdminDomainesPro.jsx';
import AdminEntreprises from '../components/AdminEntreprises.jsx';
import AdminStockage, { octets, capacite } from '../components/admin/AdminStockage.jsx';
import AdminJournal from '../components/admin/AdminJournal.jsx';
import AdminOrganisations from '../components/admin/AdminOrganisations.jsx';
import CarteTrafic, { useTrafic, MiniTrafic, total as totalTrafic } from '../components/admin/AdminTrafic.jsx';
import {
  Courbe, BarresEmpilees, MiniCourbe, ListeBarres, TableauSerie, CarteGraphe, Pastille,
  regrouper, compact, entier, mo,
} from '../components/admin/graphiques.jsx';
import { tr as trd, locale } from '../i18n.js';

// Modules désactivables par l'organisation (le Courrier et les modules admin restent).
const TOGGLEABLE = MODULES.filter((m) => !m.adminOnly && m.key !== 'mail');

const SECTIONS = [
  { id: 'apercu', libelle: trd("Vue d’ensemble"), icone: 'board', mots: trd("tableau de bord requêtes erreurs graphiques") },
  { groupe: trd("Personnes"), id: 'comptes', libelle: trd("Comptes"), icone: 'users', mots: 'utilisateurs membres administrateurs supprimer promouvoir 2fa' },
  { groupe: trd("Personnes"), id: 'applications', libelle: trd("Applications"), icone: 'sliders', mots: trd("modules activer désactiver") },
  { groupe: trd("Organisation"), id: 'entreprises', libelle: trd("Entreprises et domaines"), icone: 'building', mots: 'demandes domaine pro organisation' },
  { groupe: trd("Organisation"), id: 'organisations', libelle: trd("Place des organisations"), icone: 'users', mots: 'quota plafond stockage fichiers organisation entreprise place compte espace' },
  { groupe: trd("Organisation"), id: 'salles', libelle: trd("Salles de réunion"), icone: 'calendar', mots: trd("réservation salle capacité") },
  { groupe: trd("Réseau"), id: 'activite', libelle: trd("Activité du serveur"), icone: 'globe', mots: trd("connexions sortantes requêtes base mémoire") },
  { groupe: trd("Réseau"), id: 'federation', libelle: trd("Autres serveurs"), icone: 'link', mots: trd("fédération empreinte clé bloquer") },
  { groupe: trd("Stockage"), id: 'stockage', libelle: trd("Disques"), icone: 'folder', mots: 'volumes disque lent rapide place' },
  { groupe: trd("Sécurité"), id: 'journal', libelle: trd("Journal des actions"), icone: 'history', mots: trd("historique audit qui a fait quoi") },
];
const INTROS = {
  comptes: trd("Les comptes de ce serveur. Promouvoir donne tous les droits d’administration ; chaque changement est inscrit au journal."),
  applications: trd("Activez ou désactivez les modules pour toute l’organisation. Un module désactivé disparaît du menu de tous les membres (le Courrier reste toujours actif)."),
  entreprises: trd("Les demandes de création d’entreprise et de domaine professionnel, à accepter ou refuser."),
  organisations: trd("La place de chaque compte, puis celle qu’occupent les fichiers et pièces jointes de chaque organisation et son plafond commun."),
  salles: trd("Les salles proposées à la réservation dans le calendrier."),
  activite: trd("Ce que fait ce serveur : ce qu’il garde, à qui il se connecte, ce qu’on lui demande."),
  federation: trd("Les autres serveurs Crymios avec lesquels celui-ci échange du courrier, leurs empreintes et leur état."),
  stockage: trd("Les disques où le serveur range les fichiers et les pièces jointes, chiffrés : il les place sans pouvoir les lire."),
  journal: trd("Qui a accordé des droits, supprimé un compte ou réglé les disques, et quand. Ce journal ne s’efface pas depuis l’application."),
};

const somme = (l, c) => l.reduce((s, p) => s + (p.mesure ? p[c] || 0 : 0), 0);
// Évolution des 12 dernières heures face aux 12 précédentes, seulement si celles-ci ont été
// entièrement mesurées (sinon la comparaison n'aurait pas de sens).
function evolution(points, cle, rapport = null) {
  const moitie = points.length / 2;
  const avant = points.slice(0, moitie); const apres = points.slice(moitie);
  if (!avant.every((p) => p.mesure)) return null;
  const val = (l) => (rapport ? (somme(l, rapport) ? somme(l, cle) / somme(l, rapport) : 0) : somme(l, cle));
  const a = val(avant); const b = val(apres);
  if (!a) return null;
  return (b - a) / a;
}
function Delta({ valeur, hausseEstBien = null }) {
  if (valeur == null || !Number.isFinite(valeur)) return null;
  const classe = hausseEstBien == null || Math.abs(valeur) < 0.005 ? 'neutre' : (valeur > 0) === hausseEstBien ? 'bien' : 'mal';
  return (
    <span className={`adm-delta ${classe}`} title={trd("Les 12 dernières heures face aux 12 précédentes")}>
      {valeur >= 0 ? '↗' : '↘'} {Math.abs(valeur * 100).toLocaleString(locale(), { maximumFractionDigits: 1 })} %
    </span>
  );
}
function Tuile({ libelle, valeur, delta, pied, children }) {
  return (
    <div className="adm-tuile">
      <div className="adm-tuile-l">{libelle}</div>
      <div className="adm-tuile-v">{valeur}{delta}</div>
      {children || (pied && <div className="adm-tuile-pied">{pied}</div>)}
    </div>
  );
}
function depuis(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return trd("{v1} jours", { v1: Math.round(s / 86400) });
}

const FAMILLES = {
  mail: trd("Courrier"), auth: trd("Connexion"), users: trd("Annuaire et clés"), federation: trd("Autres serveurs Crymios"),
  box: trd("Box maison"), chat: trd("Messagerie d’équipe"), calendar: trd("Agenda"), tasks: trd("Tâches"), notes: trd("Notes"),
  contacts: trd("Contacts"), vault: 'Coffre-fort', attachments: trd("Pièces jointes"), appareils: trd("Appareils"),
  admin: trd("Administration"), 'well-known': trd("Annonce publique du serveur"), pages: trd("Pages de l’application"),
  health: trd("Vérification de santé"), push: trd("Notifications"), accounts: trd("Comptes Gmail / Outlook reliés"), fichiers: trd("Fichiers"),
  version: trd("Version du serveur"), download: trd("Téléchargement de l’application"), 'cles-pq': trd("Clés post-quantiques"),
};

function Apercu({ activite, stats, volumes, recharger }) {
  const serie = activite?.serie?.points || [];
  const parQuart = useMemo(() => regrouper(serie, 15, ['requetes', 'erreursServeur', 'sorties']), [serie]);
  const parHeure = useMemo(() => regrouper(serie, 60, ['requetes', 'erreursClient', 'erreursServeur', 'sorties']), [serie]);
  const trafic = useTrafic(1, activite);
  const flux24h = (sens) => (trafic?.points ? mo(trafic.points.reduce((n, p) => n + totalTrafic(p, sens), 0)) : '—');
  if (!activite) return <div className="adm-muet">{trd("Chargement…")}</div>;

  const requetes = somme(serie, 'requetes');
  const e4 = somme(serie, 'erreursClient'); const e5 = somme(serie, 'erreursServeur');
  const sorties = somme(serie, 'sorties');
  const tauxErreurs = requetes ? e5 / requetes : 0;
  const vols = volumes?.volumes || [];
  const utilise = vols.reduce((s, v) => s + v.occupe, 0);
  const caps = vols.map(capacite);
  const total = caps.every((c) => c != null) ? caps.reduce((s, c) => s + c, 0) : null;
  const toutMesure = serie.every((p) => p.mesure);

  return (
    <>
      <div className="adm-tuiles">
        <Tuile libelle={trd("Requêtes reçues")} valeur={compact(requetes)} delta={<Delta valeur={evolution(serie, 'requetes')} />}>
          <MiniCourbe points={parQuart} cle="requetes" />
        </Tuile>
        <Tuile libelle={trd("Erreurs du serveur")} valeur={`${(tauxErreurs * 100).toLocaleString(locale(), { maximumFractionDigits: 2 })} %`}
          delta={<Delta valeur={evolution(serie, 'erreursServeur', 'requetes')} hausseEstBien={false} />}>
          <MiniCourbe points={parQuart} cle="erreursServeur" couleur="var(--serie-3)" />
        </Tuile>
        <Tuile libelle="Connexions vers Internet" valeur={compact(sorties)} delta={<Delta valeur={evolution(serie, 'sorties')} />}>
          <MiniCourbe points={parQuart} cle="sorties" couleur="var(--muted)" />
        </Tuile>
        <Tuile libelle={trd("Données reçues sur 24 h")} valeur={flux24h('recus')}>
          <MiniTrafic trafic={trafic} sens="recus" />
        </Tuile>
        <Tuile libelle={trd("Données envoyées sur 24 h")} valeur={flux24h('envoyes')}>
          <MiniTrafic trafic={trafic} sens="envoyes" />
        </Tuile>
        <Tuile libelle="Comptes" valeur={stats ? entier(stats.users) : '—'}
          pied={stats ? trd("{v1} en ligne · {v2} avec double authentification", { v1: entier(stats.online), v2: entier(stats.twoFactor) }) : ''} />
        <Tuile libelle={trd("Stockage des fichiers")} valeur={volumes ? octets(utilise) : '—'}
          pied={volumes ? `${total ? `sur ${octets(total)} · ` : ''}${vols.length} disque(s)${vols.some((v) => !v.disponible) ? ' · un disque absent' : ''}` : ''} />
      </div>

      <p className="adm-intro">
        {trd("Mesuré par le serveur lui-même, en mémoire, depuis son démarrage il y a {v1} : un redémarrage remet les courbes à zéro.{v2} Aucun contenu ni adresse de compte n’entre dans ces chiffres.", { v1: depuis(activite.serveur.demarreLe), v2: toutMesure ? '' : trd(" Avant le démarrage, la courbe est vide : rien n’a été mesuré.") })}{' '}{trd("Seules les données reçues et envoyées sont gardées, heure par heure, sur 90 jours.")}
      </p>

      <CarteTrafic cle={activite} />

      <div className="adm-grille2">
        <CarteGraphe titre={trd("Requêtes au fil du temps")}
          legende={<Pastille couleur="var(--serie-1)" libelle={trd("Requêtes")} valeur={compact(requetes)} />}
          tableau={<TableauSerie points={parHeure} colonnes={[{ cle: 'requetes', libelle: trd("Requêtes") }]} />}>
          <Courbe points={serie} cle="requetes" libelle={trd("Requêtes")} />
        </CarteGraphe>
        <CarteGraphe titre={trd("Réponses en erreur, par heure")}
          legende={<>
            <Pastille couleur="var(--serie-2)" libelle={trd("Requête refusée (4xx)")} valeur={compact(e4)} />
            <Pastille couleur="var(--serie-3)" libelle={trd("Erreur du serveur (5xx)")} valeur={compact(e5)} />
          </>}
          tableau={<TableauSerie points={parHeure} colonnes={[{ cle: 'erreursClient', libelle: '4xx' }, { cle: 'erreursServeur', libelle: '5xx' }]} />}>
          <BarresEmpilees points={parHeure} series={[
            { cle: 'erreursClient', libelle: trd("Requête refusée (4xx)"), couleur: 'var(--serie-2)' },
            { cle: 'erreursServeur', libelle: trd("Erreur du serveur (5xx)"), couleur: 'var(--serie-3)' },
          ]} />
        </CarteGraphe>
        <CarteGraphe titre={trd("Requêtes par famille, depuis le démarrage")}>
          <ListeBarres lignes={activite.recu.familles.slice(0, 10).map((f) => ({
            cle: f.nom, nom: FAMILLES[f.nom] || f.nom, valeur: f.requetes,
            suffixe: f.erreurs ? `· ${compact(f.erreurs)} err.` : null,
          }))} />
        </CarteGraphe>
        <CarteGraphe titre={trd("Connexions vers Internet, par serveur")} actions={<button type="button" className="adm-bouton-discret" onClick={recharger}>{trd("Actualiser")}</button>}>
          <ListeBarres couleur="var(--muted)" vide={trd("Aucune connexion vers Internet depuis le démarrage.")}
            lignes={activite.sorties.versInternet.slice(0, 10).map((s) => ({
              cle: `${s.hote}:${s.port}`, nom: <code>{s.hote}{s.port ? `:${s.port}` : ''}</code>, valeur: s.connexions,
              suffixe: s.echecs ? trd("· {echecs} échec(s)", { echecs: s.echecs }) : null,
            }))} />
        </CarteGraphe>
      </div>
    </>
  );
}

function Comptes({ users, moi, recharger }) {
  const [filtre, setFiltre] = useState('');
  const f = filtre.trim().toLowerCase();
  const liste = users.filter((u) => !f || `${u.displayName} ${u.email}`.toLowerCase().includes(f));
  async function toggleAdmin(u) { await api.patch(`/admin/users/${u.id}`, { isAdmin: !u.isAdmin }); recharger(); }
  async function togglePipelines(u) { await api.patch(`/admin/users/${u.id}`, { canPipelines: !u.canPipelines }); recharger(); }
  async function supprimer(u) {
    if (!window.confirm(trd("Supprimer définitivement {email} ?", { email: u.email }))) return;
    await api.del(`/admin/users/${u.id}`); recharger();
  }
  return (
    <>
      <div className="adm-filtre">
        <input placeholder={trd("Rechercher un compte…")} value={filtre} onChange={(e) => setFiltre(e.target.value)} aria-label={trd("Rechercher un compte")} />
        <span className="adm-muet" style={{ fontSize: 12.5 }}>{trd("{length} sur {length2}", { length: liste.length, length2: users.length })}</span>
      </div>
      <section className="adm-carte" style={{ padding: 0 }}>
        <table className="adm-tableau">
          <thead><tr><th style={{ paddingLeft: 16 }}>{trd("Compte")}</th><th>{trd("Rôles")}</th><th className="num">{trd("Sessions")}</th><th>{trd("Double auth.")}</th><th /></tr></thead>
          <tbody>
            {liste.map((u) => (
              <tr key={u.id}>
                <td style={{ paddingLeft: 16 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Avatar name={u.displayName} color="#4f46e5" size={30} presence={u.online ? 'available' : undefined} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 500 }}>{u.displayName}</div>
                      <div className="adm-muet" style={{ fontSize: 12 }}>{u.email}</div>
                    </div>
                  </div>
                </td>
                <td>
                  {u.isAdmin && <span className="tag">{trd("admin")}</span>} {u.canPipelines && <span className="tag" style={{ color: '#0d9488', background: 'color-mix(in srgb, #0d9488 12%, transparent)' }}>{trd("pipelines")}</span>} {u.isSystem && <span className="tag sys">{trd("système")}</span>}
                </td>
                <td className="num">{u.sessions}</td>
                <td>{u.twoFactor ? <span className="adm-etat ok">{trd("active")}</span> : <span className="adm-etat neutre">{trd("non")}</span>}</td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap', paddingRight: 12 }}>
                  {!u.isSystem && (
                    <>
                      <button className="icon-btn" onClick={() => togglePipelines(u)} title={trd("Gérer tous les pipelines de l'organisation (la création est ouverte à tous)")}>{u.canPipelines ? trd("Pipelines ✓") : trd("Pipelines")}</button>
                      <button className="icon-btn" onClick={() => toggleAdmin(u)} disabled={u.id === moi.id}>{u.isAdmin ? trd("Rétrograder") : trd("Promouvoir")}</button>
                      <button className="icon-btn" title={trd("Supprimer le compte")} onClick={() => supprimer(u)} disabled={u.id === moi.id}><Icon name="trash" size={16} /></button>
                    </>
                  )}
                </td>
              </tr>
            ))}
            {liste.length === 0 && <tr><td colSpan={5} className="adm-muet" style={{ padding: 16 }}>{trd("Aucun compte ne correspond.")}</td></tr>}
          </tbody>
        </table>
      </section>
    </>
  );
}

function Applications() {
  const [disabled, setDisabled] = useState([]);
  const charger = () => api.get('/app-config').then((r) => setDisabled(r.disabledModules || [])).catch(() => {});
  useEffect(() => { charger(); }, []);
  async function toggleModule(key) {
    const next = disabled.includes(key) ? disabled.filter((k) => k !== key) : [...disabled, key];
    setDisabled(next); // optimiste
    try { const r = await api.put('/app-config', { disabledModules: next }); setDisabled(r.disabledModules); } catch { charger(); }
  }
  return (
    <section className="adm-carte" style={{ padding: '4px 0' }}>
      {TOGGLEABLE.map((m) => {
        const off = disabled.includes(m.key);
        return (
          <div key={m.key} className="admin-row">
            <Icon name={m.icon} size={18} style={{ color: off ? 'var(--muted)' : 'var(--accent)' }} />
            <div className="ar-info">
              <div className="ar-name">{m.label}</div>
              <div className="ar-mail">{off ? trd("Désactivé — masqué pour tous") : trd("Activé")}</div>
            </div>
            <button className={`icon-btn ${off ? '' : 'on'}`} onClick={() => toggleModule(m.key)} style={off ? undefined : { color: '#16a34a' }}>
              {off ? trd("Activer") : trd("Désactiver")}
            </button>
          </div>
        );
      })}
    </section>
  );
}

function Salles() {
  const [rooms, setRooms] = useState([]);
  const [roomForm, setRoomForm] = useState({ name: '', location: '', capacity: '' });
  useEffect(() => { api.get('/rooms').then((r) => setRooms(r.rooms)).catch(() => {}); }, []);
  async function addRoom(e) {
    e.preventDefault();
    if (!roomForm.name.trim()) return;
    const r = await api.post('/rooms', { name: roomForm.name, location: roomForm.location, capacity: roomForm.capacity });
    setRooms((l) => [...l, r.room]); setRoomForm({ name: '', location: '', capacity: '' });
  }
  async function delRoom(rm) { if (!window.confirm(trd("Supprimer la salle « {name} » ?", { name: rm.name }))) return; await api.del(`/rooms/${rm.id}`); setRooms((l) => l.filter((x) => x.id !== rm.id)); }
  return (
    <>
      <section className="adm-carte" style={{ padding: '4px 0' }}>
        {rooms.length === 0 && <div className="adm-muet adm-vide" style={{ padding: 16 }}>{trd("Aucune salle. Ajoutez-en pour permettre les réservations dans le calendrier.")}</div>}
        {rooms.map((rm) => (
          <div key={rm.id} className="admin-row">
            <span style={{ width: 12, height: 12, borderRadius: 3, background: rm.color, flexShrink: 0 }} />
            <div className="ar-info">
              <div className="ar-name">{rm.name}</div>
              <div className="ar-mail">{rm.location || trd("Sans emplacement")}{rm.capacity ? ` · ${rm.capacity} place(s)` : ''}</div>
            </div>
            <button className="icon-btn" title={trd("Supprimer la salle")} onClick={() => delRoom(rm)}><Icon name="trash" size={16} /></button>
          </div>
        ))}
      </section>
      <form onSubmit={addRoom} className="add-row" style={{ flexWrap: 'wrap' }}>
        <input placeholder={trd("Nom de la salle")} value={roomForm.name} onChange={(e) => setRoomForm({ ...roomForm, name: e.target.value })} style={{ flex: 2 }} />
        <input placeholder={trd("Emplacement")} value={roomForm.location} onChange={(e) => setRoomForm({ ...roomForm, location: e.target.value })} style={{ flex: 2 }} />
        <input placeholder={trd("Capacité")} type="number" value={roomForm.capacity} onChange={(e) => setRoomForm({ ...roomForm, capacity: e.target.value })} style={{ width: 90 }} />
        <button className="btn"><Icon name="plus" size={16} /> {trd("Ajouter")}</button>
      </form>
    </>
  );
}

function Federation({ etat }) {
  return (
    <>
      {etat && !etat.active && !etat.erreur && (
        <section className="adm-carte"><div className="adm-muet adm-vide">
          {trd("La fédération n’est pas activée sur ce serveur : il n’échange du courrier qu’avec ses propres comptes et par courriel classique.")}
        </div></section>
      )}
      <AdminFederation />
    </>
  );
}

const SECTION_MEMO = 'crymios-admin-section';

export default function Admin() {
  const { user } = useAuth();
  const [section, setSection] = useState(() => {
    const s = sessionStorage.getItem(SECTION_MEMO);
    return SECTIONS.some((x) => x.id === s) ? s : 'apercu';
  });
  const [recherche, setRecherche] = useState('');
  const [stats, setStats] = useState(null);
  const [users, setUsers] = useState([]);
  const [activite, setActivite] = useState(null);
  const [volumes, setVolumes] = useState(null);
  const [federation, setFederation] = useState(null);
  const [enAttente, setEnAttente] = useState({});

  function charger() {
    api.get('/admin/stats').then(setStats).catch(() => {});
    api.get('/admin/users').then((r) => setUsers(r.users)).catch(() => {});
    api.get('/admin/activite').then(setActivite).catch(() => {});
    api.get('/admin/volumes').then(setVolumes).catch(() => {});
    api.get('/federation/etat').then(setFederation).catch(() => {});
    Promise.all([
      api.get('/entreprises/admin/demandes').then((r) => r.demandes).catch(() => []),
      api.get('/org-mail/admin/demandes').then((r) => r.demandes).catch(() => []),
    ]).then(([a, b]) => setEnAttente({
      entreprises: [...a, ...b].filter((d) => d.statut === 'en_attente').length,
    }));
  }
  useEffect(() => { charger(); }, []);
  // La vue d'ensemble suit le serveur : nouvelle mesure toutes les minutes.
  useEffect(() => {
    if (section !== 'apercu') return undefined;
    const t = setInterval(() => api.get('/admin/activite').then(setActivite).catch(() => {}), 60_000);
    return () => clearInterval(t);
  }, [section]);

  function aller(id) { setSection(id); sessionStorage.setItem(SECTION_MEMO, id); }

  const q = recherche.trim().toLowerCase();
  const visibles = SECTIONS.filter((s) => !q || `${s.libelle} ${s.mots} ${s.groupe || ''}`.toLowerCase().includes(q));
  const groupes = [];
  for (const s of visibles) {
    const g = groupes.find((x) => x.nom === (s.groupe || ''));
    if (g) g.sections.push(s); else groupes.push({ nom: s.groupe || '', sections: [s] });
  }
  const courante = SECTIONS.find((s) => s.id === section) || SECTIONS[0];
  const comptes = users.filter((u) => !u.isSystem);
  const compteurs = { comptes: comptes.length || null, entreprises: enAttente.entreprises || null };

  return (
    <div className="adm">
      <nav className="adm-nav" aria-label={trd("Sections de l’administration")}>
        <div className="adm-nav-tete">
          <div className="adm-nav-titre"><Icon name="shield" size={16} /> {trd("Administration")}</div>
          <div className="adm-recherche">
            <Icon name="search" size={14} />
            <input placeholder={trd("Rechercher une section…")} value={recherche} onChange={(e) => setRecherche(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && visibles[0]) { aller(visibles[0].id); setRecherche(''); } }}
              aria-label={trd("Rechercher une section de l’administration")} />
          </div>
        </div>
        <div className="adm-nav-liste">
          {groupes.map((g) => (
            <div key={g.nom || 'principal'}>
              {g.nom && <div className="adm-nav-groupe">{g.nom}</div>}
              {g.sections.map((s) => (
                <button key={s.id} type="button" className={`adm-nav-item${s.id === section ? ' actif' : ''}`} onClick={() => aller(s.id)}
                  aria-current={s.id === section ? 'page' : undefined}>
                  <Icon name={s.icone} size={16} /> {s.libelle}
                  {compteurs[s.id] ? <span className="adm-compteur" title={s.id === 'entreprises' ? trd("Demandes en attente") : undefined}>{compteurs[s.id]}</span> : null}
                </button>
              ))}
            </div>
          ))}
          {visibles.length === 0 && <div className="adm-nav-vide">{trd("Aucune section ne correspond.")}</div>}
        </div>
      </nav>

      <div className="adm-main">
        <div className="adm-barre">
          <div>
            <h2>{courante.libelle}</h2>
            {section === 'apercu' && activite && <div className="adm-sous">{trd("Serveur démarré il y a {v1}{v2}", { v1: depuis(activite.serveur.demarreLe), v2: activite.serveur.version ? ` · version ${String(activite.serveur.version).slice(0, 7)}` : '' })}</div>}
          </div>
          <div className="adm-barre-actions">
            {section === 'apercu' && <span className="adm-pilule"><Icon name="clock" size={14} /> {trd("Dernières 24 heures")}</span>}
            <button type="button" className="adm-bouton-icone" title={trd("Actualiser")} aria-label={trd("Actualiser")} onClick={charger}><Icon name="history" size={15} /></button>
          </div>
        </div>
        <div className="adm-corps adm-section" key={section}>
          {INTROS[section] && <p className="adm-intro">{INTROS[section]}</p>}
          {section === 'apercu' && <Apercu activite={activite} stats={stats} volumes={volumes} recharger={charger} />}
          {section === 'comptes' && <Comptes users={users} moi={user} recharger={charger} />}
          {section === 'applications' && <Applications />}
          {section === 'entreprises' && (
            <>
              <AdminEntreprises />
              <AdminDomainesPro />
            </>
          )}
          {section === 'organisations' && <AdminOrganisations />}
          {section === 'salles' && <Salles />}
          {section === 'activite' && <AdminActivite />}
          {section === 'federation' && <Federation etat={federation} />}
          {section === 'stockage' && <AdminStockage surChange={setVolumes} />}
          {section === 'journal' && <AdminJournal />}
        </div>
      </div>
    </div>
  );
}
