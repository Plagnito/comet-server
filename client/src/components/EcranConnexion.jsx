// La mise en page des écrans d'entrée (connexion, création de compte, protection du compte) :
// « Comet » en haut à gauche, une colonne alignée à gauche avec un petit retrait, le fond de
// Comet derrière (fonds.js) assombri du côté du texte. Une étape qui change glisse vers la
// gauche et la suivante arrive de la droite, élément par élément (styles.css, « .cx »).
import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';
import Marque from './Marque.jsx';
import { tr } from '../i18n.js';

const DUREE_SORTIE = 240;

/** L'étape affichée et le moyen d'en changer, avec la transition. */
export function useEtapes(initiale, donneesInitiales = {}) {
  const [etape, setEtape] = useState({ nom: initiale, ...donneesInitiales, n: 0 });
  const [sortie, setSortie] = useState(false);
  const minuteur = useRef(null);
  useEffect(() => () => clearTimeout(minuteur.current), []);
  const aller = useCallback((nom, donnees = {}) => {
    clearTimeout(minuteur.current);
    const suivante = (e) => ({ nom, ...donnees, n: e.n + 1 });
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setEtape(suivante); return; }
    setSortie(true);
    minuteur.current = setTimeout(() => { setEtape(suivante); setSortie(false); }, DUREE_SORTIE);
  }, []);
  return { etape, aller, sortie };
}

/** Le bouton n'apparaît que quand `pret` ; pendant `occupe`, une roue et `attente` à sa place. */
export function Actions({ occupe, attente = tr("Vérification…"), children }) {
  return (
    <div className="cx-actions">
      {occupe ? <span className="cx-attente"><span className="cx-roue" /> {attente}</span> : children}
    </div>
  );
}

export function Continuer({ pret, children = tr("Continuer"), danger = false }) {
  return (
    <button type="submit" className={`cx-btn${danger ? ' cx-danger' : ''}`} hidden={!pret} aria-hidden={!pret}>
      {children} <span className="cx-fleche" aria-hidden="true">→</span>
    </button>
  );
}

export function Signe({ genre = 'ok', icone }) {
  return <div className={`cx-signe cx-signe-${genre}`}><Icon name={icone || (genre === 'refus' ? 'alert' : 'check')} size={21} /></div>;
}

export default function EcranConnexion({ etape, sortie, haut, children }) {
  return (
    <div className="cx">
      <div className="cx-voile" aria-hidden="true" />
      <div className="cx-marque"><span className="cx-pastille"><Marque size={30} /></span> {tr("Crymios")}</div>
      {haut && <div className="cx-haut">{haut}</div>}
      <main className="cx-main">
        <div key={etape.n} className={`cx-etape ${sortie ? 'cx-sort' : 'cx-entre'}`} aria-live="polite">{children}</div>
      </main>
    </div>
  );
}
