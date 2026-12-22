// Administration — ce que fait ce serveur : à qui il se connecte, ce qu'on lui demande, ce
// qu'il garde. Pour qui l'héberge et veut savoir ce qui tourne avant de le laisser tourner.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from './Icon.jsx';
import { tr, locale, unite } from '../i18n.js';

const FAMILLES = {
  mail: tr("Courrier"), auth: tr("Connexion"), users: tr("Annuaire et clés"), federation: tr("Autres serveurs Crymios"),
  box: tr("Box maison"), chat: tr("Messagerie d’équipe"), calendar: tr("Agenda"), tasks: tr("Tâches"), notes: tr("Notes"),
  contacts: tr("Contacts"), vault: 'Coffre-fort', attachments: tr("Pièces jointes"), appareils: tr("Appareils"),
  admin: tr("Administration"), 'well-known': tr("Annonce publique du serveur"), pages: tr("Pages de l’application"),
  health: tr("Vérification de santé"), push: tr("Notifications"), accounts: tr("Comptes Gmail / Outlook reliés"),
  fichiers: tr("Fichiers"), version: tr("Version du serveur"), download: tr("Téléchargement de l’application"), 'cles-pq': tr("Clés post-quantiques"),
};

const taille = (o) => (o == null ? '—' : o >= 1073741824 ? `${(o / 1073741824).toFixed(1)} ${unite('Go')}` : o >= 1048576 ? `${(o / 1048576).toFixed(1)} ${unite('Mo')}` : `${Math.round(o / 1024)} ${unite('Ko')}`);
const quand = (iso) => (iso ? new Date(iso).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '—');

function duree(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} j`;
}

export default function AdminActivite() {
  const [a, setA] = useState(null);
  const [erreur, setErreur] = useState('');
  const charger = () => api.get('/admin/activite').then((r) => { setA(r); setErreur(''); }).catch((e) => setErreur(e.message));
  useEffect(() => { charger(); const t = setInterval(charger, 15_000); return () => clearInterval(t); }, []);

  const titre = (
    <div className="setting-title" style={{ marginTop: 24, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 7 }}>
      <Icon name="globe" size={16} /> {tr("Activité du serveur")}
    </div>
  );
  if (erreur) return <>{titre}<div className="alert">{erreur}</div></>;
  if (!a) return null;
  const { serveur, garde, recu, sorties } = a;

  return (
    <>
      {titre}
      <div className="setting-desc" style={{ marginBottom: 10 }}>
        {tr("Tout ce que ce serveur fait depuis son démarrage, il y a {v1} ({v2}). Chaque connexion qu’il ouvre vers l’extérieur est relevée par le système, sans exception, et aucun contenu ni adresse de compte n’est retenu ici : seulement des noms de serveurs et des compteurs, effacés au redémarrage.", { v1: duree(serveur.demarreLe), v2: quand(serveur.demarreLe) })}
      </div>

      <div className="card">
        <div className="admin-row"><b>{tr("Ce qu’il garde")}</b></div>
        <div className="admin-row">{tr("{comptes} compte(s), {sessions} session(s) ouverte(s), {boxes} box maison reliée(s)", { comptes: garde.comptes, sessions: garde.sessions, boxes: garde.boxes })}</div>
        <div className="admin-row">{tr("{messages} message(s), dont {messagesChiffres} chiffré(s) de bout en bout — illisibles pour ce serveur ; {piecesJointes} pièce(s) jointe(s)", { messages: garde.messages, messagesChiffres: garde.messagesChiffres, piecesJointes: garde.piecesJointes })}</div>
        <div className="admin-row">{tr("{correspondantsDistants} correspondant(s) sur {serveursFederes} autre(s) serveur(s) Crymios ; {comptesMailExternes} compte(s) Gmail / Outlook relié(s)", { correspondantsDistants: garde.correspondantsDistants, serveursFederes: garde.serveursFederes, comptesMailExternes: garde.comptesMailExternes })}</div>
        <div className="admin-row">{tr("Base de données : {v1} — mémoire utilisée : {v2} — Node {node}{v4}", { v1: taille(serveur.tailleBase), v2: taille(serveur.memoire), node: serveur.node, v4: serveur.version ? ` — version ${String(serveur.version).slice(0, 7)}` : '' })}</div>
      </div>

      <div className="card" style={{ marginTop: 12 }}>
        <div className="admin-row">{tr("<1>Connexions sortantes</1>  <2>— {total} depuis le démarrage</2>", { total: sorties.total }, [<b />, <span className="meta" />])}</div>
        {sorties.versInternet.length === 0 && <div className="admin-row meta">{tr("Aucune connexion vers Internet depuis le démarrage.")}</div>}
        {sorties.versInternet.map((s) => (
          <div key={`${s.hote}:${s.port}`} className="admin-row" style={{ justifyContent: 'space-between' }}>
            {tr("{el1}<1>{connexions} fois{v3} — dernière : {v4}</1>", { el1: <span><code>{s.hote}</code>{s.port ? `:${s.port}` : ''}</span>, connexions: s.connexions, v3: s.echecs ? tr(", {echecs} échec(s)", { echecs: s.echecs }) : '', v4: quand(s.derniere) }, [<span className="meta" />])}
          </div>
        ))}
        {sorties.versCetteMachine.length > 0 && (
          <div className="admin-row meta">{tr("Vers cette machine elle-même : {v1}", { v1: sorties.versCetteMachine.map((s) => `port ${s.port} (${s.connexions})`).join(', ') })}</div>
        )}
      </div>

      <div className="card" style={{ marginTop: 12 }}>
        <div className="admin-row">{tr("<1>Requêtes reçues</1>  <2>— {requetes} au total</2>", { requetes: recu.requetes }, [<b />, <span className="meta" />])}</div>
        {recu.familles.slice(0, 14).map((f) => (
          <div key={f.nom} className="admin-row" style={{ justifyContent: 'space-between' }}>
            <span>{FAMILLES[f.nom] || f.nom}</span>
            <span className="meta">{f.requetes}{f.erreurs ? ` — ${f.erreurs} erreur(s) serveur` : ''}</span>
          </div>
        ))}
      </div>
    </>
  );
}
