// Habillage des pages PUBLIQUES de partage (/partage/… et /f/…, carnet n° 68) : le logo en
// haut à gauche, qui ramène à l'accueil, de quoi découvrir Crymios et l'installer, et un
// encart discret sous le fichier. Choix retenu le 17/12/2026 : « bandeau + encart
// discret », pour encourager sans insister. Rien de tout cela ne touche au fichier : il se
// déchiffre toujours ici, avec la clé du lien.
import Marque from './Marque.jsx';
import { tr } from '../i18n.js';

export default function HabillagePartage({ children }) {
  // Dans l'application de bureau, elle est déjà installée : pas d'invitation à le faire.
  const bureau = typeof window !== 'undefined' && !!window.cometDesktop?.isDesktop;
  return (
    <div className="partage-page">
      <header className="partage-tete">
        <a href="/" className="partage-marque"><Marque size={28} /> <span>{tr("Crymios")}</span></a>
        {!bureau && (
          <nav className="partage-nav" aria-label={tr("Crymios")}>
            <a href="/">{tr("Découvrir")}</a>
            <a className="partage-bouton" href="/#telecharger">{tr("Télécharger l'application")}</a>
          </nav>
        )}
      </header>
      <main className="partage-corps">
        {children}
        {!bureau && (
          <aside className="partage-encart">
            <Marque size={36} />
            <div className="partage-encart-texte">
              <b>{tr("Partagez vos fichiers chiffrés, vous aussi.")}</b>
              <span>{tr("Courrier, fichiers et messagerie chiffrés sur votre appareil, sans publicité ni pistage.")}</span>
            </div>
            <a className="btn ghost" href="/#telecharger">{tr("Essayer Crymios")}</a>
          </aside>
        )}
      </main>
    </div>
  );
}
