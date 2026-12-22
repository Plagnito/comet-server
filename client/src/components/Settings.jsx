// Panneau Paramètres : la navigation par section et l'ordre des blocs. Chaque bloc vit dans
// son propre composant (components/parametres/ et voisins) avec son état ; un bloc porte la
// classe `ss-section ss-<section>`, et la feuille de style n'affiche que ceux de la section
// choisie (`.settings-body[data-sec]`).
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import Icon from './Icon.jsx';
import ConservationCourrier from './ConservationCourrier.jsx';
import ArchiveUsb from './ArchiveUsb.jsx';
import RemiseDirecte from './RemiseDirecte.jsx';
import Apparence from './Apparence.jsx';
import BoxMaison from './BoxMaison.jsx';
import CourrierIA from './CourrierIA.jsx';
import MonDomaine, { domainePossible } from './MonDomaine.jsx';
import Securite, { VerrouApplication, Empreinte, Appareils } from './parametres/Securite.jsx';
import Federation from './parametres/Federation.jsx';
import { CeQueLeServeurVoit, ImagesMessages, Annuaire } from './parametres/Confidentialite.jsx';
import { Signature, ReponseAbsence, Modeles, ListesDiffusion, AliasJetables } from './parametres/Courrier.jsx';
import Bureau from './parametres/Bureau.jsx';
import Tri from './parametres/Tri.jsx';
import Avance from './parametres/Avance.jsx';
import { estAppBureau } from './parametres/outils.js';
import { tr } from '../i18n.js';

// Sections de l'interface Paramètres (navigation à gauche).
const SETTINGS_SECTIONS = [
  { id: 'securite', label: tr("Sécurité"), icon: 'shield' },
  { id: 'courrier', label: tr("Courrier"), icon: 'mail' },
  { id: 'domaine', label: tr("Mon domaine"), icon: 'globe', domaine: true },
  { id: 'tri', label: tr("Tri et catégories"), icon: 'flag' },
  { id: 'confidentialite', label: tr("Confidentialité"), icon: 'lock' },
  { id: 'bureau', label: tr("Application de bureau"), icon: 'comet', desktop: true },
  { id: 'apparence', label: tr("Apparence"), icon: 'sun' },
  { id: 'federation', label: tr("Autres serveurs"), icon: 'mail', federation: true },
  { id: 'avance', label: tr("Avancé"), icon: 'sliders' },
];

export default function Settings({ onClose, onAccountsChanged, section = null }) {
  const isDesktop = estAppBureau();
  const [sec, setSec] = useState(section || 'securite');
  const [fedEtat, setFedEtat] = useState(null); // fédération entre serveurs Crymios
  useEffect(() => { api.get('/federation/etat').then(setFedEtat).catch(() => {}); }, []);
  // Les passkeys servent à deux sections : la sécurité (liste, ajout) et le déménagement
  // (preuve du second facteur).
  const [passkeys, setPasskeys] = useState([]);
  const loadPasskeys = () => api.get('/auth/passkeys').then((r) => setPasskeys(r.passkeys || [])).catch(() => {});
  useEffect(() => { loadPasskeys(); }, []);
  // Un sous-flux de sécurité (2FA, passkey, nouvelle clé) prend tout l'écran : le panneau se
  // masque sans se démonter, pour que chaque section garde ce qu'on y a saisi.
  const [fluxActif, setFluxActif] = useState(false);

  return (
    <div className="modal-back" style={fluxActif ? { display: 'none' } : undefined} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="settings-modal">
        <aside className="settings-nav">
          <div className="settings-nav-title">{tr("Paramètres")}</div>
          {SETTINGS_SECTIONS.filter((s) => (!s.desktop || isDesktop) && (!s.federation || fedEtat?.active) && (!s.domaine || domainePossible())).map((s) => (
            <button key={s.id} className={`settings-nav-item ${sec === s.id ? 'active' : ''}`} onClick={() => setSec(s.id)}>
              <Icon name={s.icon} size={16} /> {s.label}
            </button>
          ))}
          <div className="settings-nav-spacer" />
          <button className="settings-nav-item" onClick={onClose}><Icon name="close" size={16} /> {tr("Fermer")}</button>
        </aside>
        <div className="settings-body" data-sec={sec}>
          <Securite passkeys={passkeys} loadPasskeys={loadPasskeys} onClose={onClose} onFlux={setFluxActif} />
          <VerrouApplication />
          <Empreinte />
          <Federation fedEtat={fedEtat} passkeys={passkeys} />
          <CeQueLeServeurVoit />
          <CourrierIA />
          <Signature />
          <ReponseAbsence />
          <Bureau />
          <ImagesMessages />
          <ConservationCourrier />
          <ArchiveUsb />
          <RemiseDirecte />
          <BoxMaison />
          <MonDomaine />
          <Annuaire />
          <Modeles />
          <Tri onAccountsChanged={onAccountsChanged} />
          <ListesDiffusion />
          <AliasJetables />
          <Appareils />
          <Apparence />
          <Avance onAccountsChanged={onAccountsChanged} />
        </div>{/* .settings-body */}
      </div>{/* .settings-modal */}
    </div>
  );
}
