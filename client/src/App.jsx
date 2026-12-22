import { useEffect, useRef, useState } from 'react';
import { useAuth } from './auth.jsx';
import Landing from './pages/Landing.jsx';
import Protection from './pages/Protection.jsx';
import AppShell from './components/AppShell.jsx';
import GuestConference from './components/GuestConference.jsx';
import FichierPartage from './components/FichierPartage.jsx';
import PartageFichiers from './components/PartageFichiers.jsx';
import LockScreen from './components/LockScreen.jsx';
import UpdateBanner from './components/UpdateBanner.jsx';
import AlerteJournalCles from './components/AlerteJournalCles.jsx';
import TitleBar from './components/TitleBar.jsx';
import { hasPIN, isLockedPersisted, persistLocked, getTimeoutMin } from './lock.js';
import { appliquerFond } from './fonds.js';

// Page publique d'invitation à une conférence (sans compte) — hors flux d'auth.
const isGuestConfPath = typeof window !== 'undefined' && window.location.pathname.startsWith('/rejoindre/');
// Fichier partagé depuis une box maison (lien public, clé dans le fragment).
const isFichierPath = typeof window !== 'undefined' && window.location.pathname.startsWith('/f/');
// Lien de partage de l'espace Fichiers (public, clé dans le fragment).
const isPartagePath = typeof window !== 'undefined' && window.location.pathname.startsWith('/partage/');
// App de bureau (Electron) → barre de titre custom, look natif Windows.
const isDesktopApp = typeof window !== 'undefined' && !!(window.cometDesktop && window.cometDesktop.isDesktop);
if (isDesktopApp) document.documentElement.classList.add('desktop');

export default function App() {
  const { user, loading, nouveauCompte } = useAuth();
  const [locked, setLocked] = useState(() => isLockedPersisted());
  const timer = useRef(null);
  // Logiciel de bureau : le fond est là dès le tout premier écran (le chargement), avant même de
  // savoir si une session est ouverte. Sur le site, la page de présentation n'en a pas.
  useEffect(() => { if (loading && isDesktopApp) appliquerFond(); }, [loading]);

  // Verrou : inactivité (selon le délai réglé) + verrou manuel (événement 'comet:lock')
  useEffect(() => {
    if (!user) return;
    const lock = () => { if (hasPIN()) { persistLocked(true); setLocked(true); } };
    const reset = () => {
      clearTimeout(timer.current);
      const min = getTimeoutMin();
      if (hasPIN() && min > 0 && !locked) timer.current = setTimeout(lock, min * 60_000);
    };
    const events = ['mousemove', 'keydown', 'click', 'touchstart'];
    window.addEventListener('comet:lock', lock);
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener('comet:lock', lock);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [user, locked]);

  let content;
  if (isGuestConfPath) content = <GuestConference />;
  else if (isFichierPath) content = <FichierPartage />;
  else if (isPartagePath) content = <PartageFichiers />;
  else if (loading) content = <div className="center-screen"><div className="spinner" /></div>;
  // Compte tout juste créé : « Protégez votre compte » avant la boîte de réception.
  else if (user && nouveauCompte) content = <Protection />;
  else if (user && hasPIN() && locked) content = <LockScreen onUnlock={() => { persistLocked(false); setLocked(false); }} />;
  else content = (<><UpdateBanner />{user && <AlerteJournalCles />}{user ? <AppShell /> : <Landing />}</>);

  return (
    <>
      {isDesktopApp && <TitleBar />}
      <div className="app-viewport">{content}</div>
    </>
  );
}
