import { useEffect, useRef, useState } from 'react';
import Marque from '../components/Marque.jsx';
import Login from './Login.jsx';
import { demenagementEnSuivi } from '../components/Demenagement.jsx';
import { useFond } from '../fonds.js';
import horizon from '../assets/fonds/voie-lactee-horizon.webp';
import nuitBleue from '../assets/fonds/voie-lactee-bleue.webp';
import './accueil.css';
import { tr, unite } from '../i18n.js';

// Page d'accueil « Voie lactée », reproduite de la maquette choisie le 26/11/2026.
// Le texte de la maquette a été corrigé là où il promettait trop (loi E2EE-COMPUTE : étiquette
// vraie) : les contacts et les notes ne sont PAS chiffrés de bout en bout ; l'agenda et les
// tâches le sont depuis le 30/11/2026, sauf leurs horaires, et la box à la maison n'est pas encore ouverte. Chaque partie porte son étiquette.

// Dans le logiciel de bureau, on arrive pour se connecter : pas de page de présentation du site.
const LOGICIEL = typeof window !== 'undefined' && !!(window.cometDesktop && window.cometDesktop.isDesktop);

// Le dépôt PUBLIC, dans les deux éditions (08/11/2026) : Plagni/comet est privé, un
// visiteur qui suivait ce lien tombait sur une page 404 et ne pouvait rien vérifier.
const REPO = 'https://github.com/Plagnito/comet-server';
const fmtSize = (n) => (n >= 1e6 ? `${(n / 1048576).toFixed(0)} ${unite('Mo')}` : `${(n / 1024).toFixed(0)} ${unite('Ko')}`);

const Trait = ({ children, taille = 26, couleur = '#c9ccff', epaisseur = 1.7 }) => (
  <svg width={taille} height={taille} viewBox="0 0 24 24" fill="none" stroke={couleur} strokeWidth={epaisseur}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

const E2EE = <span className="v1-etiquette v1-etiquette-e2ee">{tr("Chiffré de bout en bout")}</span>;
const SERVEUR = <span className="v1-etiquette v1-etiquette-serveur">{tr("Gardé par le serveur, non chiffré de bout en bout")}</span>;

const SUITE = [
  { titre: tr("Courrier"), etiquette: <span className="v1-etiquette v1-etiquette-e2ee">{tr("Chiffré de bout en bout entre membres")}</span>,
    texte: tr("Chaque message est chiffré pour ses seuls destinataires et signé par son auteur. Le courrier de Gmail ou d'Outlook arrive aussi, sans cadenas."),
    icone: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></> },
  { titre: tr("Agenda et tâches"), etiquette: <span className="v1-etiquette v1-etiquette-e2ee">{tr("Contenu chiffré de bout en bout")}</span>,
    texte: tr("Invitations, salles, rappels, tâches récurrentes et sous-tâches. Les titres sont chiffrés pour vous et vos invités ; le serveur ne voit que les horaires."),
    icone: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></> },
  { titre: tr("Messagerie d'équipe"), etiquette: E2EE,
    texte: tr("Canaux et messages directs chiffrés, en temps réel. La clé du canal ne quitte jamais les appareils des membres."),
    icone: <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /> },
  { titre: tr("Coffre-fort"), etiquette: E2EE,
    texte: tr("Mots de passe et secrets déchiffrés uniquement chez vous, avec un générateur intégré."),
    icone: <><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" /></> },
  { titre: tr("Visio de pair à pair"), etiquette: E2EE,
    texte: tr("L'image et le son vont d'un participant à l'autre, chiffrés : le serveur ne peut ni les voir ni les entendre."),
    icone: <><rect x="2" y="6" width="14" height="12" rx="2" /><path d="m16 10 6-3v10l-6-3" /></> },
  { titre: tr("Contacts et notes"), etiquette: SERVEUR,
    texte: tr("Import et export vCard, recherche dans les notes. Tout au même endroit."),
    icone: <><circle cx="9" cy="8" r="4" /><path d="M2 21a7 7 0 0 1 14 0M17 11h5M19.5 8.5v5" /></> },
];

// Effet de souris (comme l'accueil de plagnito.com) : les étoiles glissent et le message scellé
// s'incline un peu. Seulement avec une souris, et jamais si l'on a demandé moins d'animations.
function useParallaxe(ref) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !window.matchMedia) return undefined;
    if (!window.matchMedia('(pointer: fine)').matches || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    let image = 0;
    let x = 0;
    let y = 0;
    const appliquer = () => { image = 0; el.style.setProperty('--v1-x', x.toFixed(3)); el.style.setProperty('--v1-y', y.toFixed(3)); };
    const bouger = (e) => {
      const r = el.getBoundingClientRect();
      x = Math.max(-1, Math.min(1, ((e.clientX - r.left) / r.width) * 2 - 1));
      y = Math.max(-1, Math.min(1, ((e.clientY - r.top) / r.height) * 2 - 1));
      if (!image) image = requestAnimationFrame(appliquer);
    };
    const sortir = () => { x = 0; y = 0; if (!image) image = requestAnimationFrame(appliquer); };
    el.addEventListener('pointermove', bouger);
    el.addEventListener('pointerleave', sortir);
    return () => { el.removeEventListener('pointermove', bouger); el.removeEventListener('pointerleave', sortir); if (image) cancelAnimationFrame(image); };
  }, [ref]);
}

export default function Landing() {
  // Après un départ confirmé, l'écran de connexion d'abord : c'est là que se lit le suivi.
  // L'écran d'accès s'ouvre pour se connecter ou pour créer un compte : « Créer un compte »
  // menait à « Connectez-vous », où rien ne disait comment s'y prendre.
  const [acces, setAcces] = useState(() => (LOGICIEL || demenagementEnSuivi() ? 'connexion' : null));
  // La page de présentation garde son propre décor ; l'écran de connexion prend le fond choisi.
  useFond(!!acces);
  const [dl, setDl] = useState(null); // { version, assets:[{os,name,size}] }
  useEffect(() => { fetch('/api/download/releases').then((r) => r.json()).then(setDl).catch(() => setDl({ version: null, assets: [] })); }, []);
  const hero = useRef(null);
  useParallaxe(hero);
  if (acces) return <Login intention={acces} onBack={() => setAcces(null)} />;

  const connexion = () => setAcces('connexion');
  const creerCompte = () => setAcces('creer');
  const build = (os) => dl && dl.assets && dl.assets.find((a) => a.os === os);
  const windows = build('win');
  const autres = ['mac', 'linux'].map(build).filter(Boolean);
  const fonds = { '--v1-fond-horizon': `url(${horizon})`, '--v1-fond-bleu': `url(${nuitBleue})` };

  return (
    <div className="v1" style={fonds}>
      <header className="v1-tete">
        <a href="#haut" className="v1-marque"><Marque size={28} /> {tr("Crymios")}</a>
        <nav className="v1-nav" aria-label={tr("Sections")}>
          {tr("<1>Ce que fait Crymios</1><2>Chez vous</2><3>Ce que voit le serveur</3><4>Télécharger</4>", null, [<a href="#ce-que-fait" />, <a href="#chez-vous" />, <a href="#serveur" />, <a href="#telecharger" />])}
        </nav>
        <div className="v1-actions">
          <button type="button" className="v1-bouton v1-bouton-cadre" onClick={connexion}>{tr("Se connecter")}</button>
          <button type="button" className="v1-bouton v1-bouton-plein v1-btn" onClick={creerCompte}>{tr("Créer un compte")}</button>
        </div>
      </header>

      <section id="haut" className="v1-hero" ref={hero}>
        <div className="v1-etoiles" aria-hidden="true" />
        <div className="v1-rail" aria-hidden="true">{tr("Chiffré · Signé · Chez vous · Partout")}</div>
        <div className="v1-hero-grille">
          <div>
            <p className="v1-pastille">
              <Trait taille={14} couleur="currentColor" epaisseur={2}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></Trait>
              {tr("Courrier chiffré de bout en bout")}
            </p>
            <h1 className="v1-titre v1-serif">{tr("Vos messages{el1}ne regardent <1>que vous.</1>", { el1: <br /> }, [<em />])}</h1>
            <p className="v1-chapo">{tr("Courrier, messagerie d'équipe et coffre-fort : tout est chiffré sur votre appareil avant de partir. Le serveur transporte, il ne lit pas. Et si vous le voulez, il ne garde pas votre courrier.")}</p>
            <div className="v1-appels">
              <button type="button" className="v1-bouton v1-appel-plein v1-btn" onClick={creerCompte}>{tr("Créer un compte")}</button>
              <a href="#telecharger" className="v1-bouton v1-appel-cadre">{tr("Télécharger l'application")}</a>
            </div>
            <p className="v1-garanties">{tr("Code ouvert · Hébergeable chez vous · Sans publicité ni pistage")}</p>
          </div>
          <div className="v1-sceau" role="img" aria-label={tr("Exemple de message chiffré : de Léa à Marc, signé par Léa, le serveur ne fait que passer")}>
            <div className="v1-sceau-haut">
              <span>{tr("De : Léa · À : Marc")}</span>
              <span className="v1-signe">
                <Trait taille={13} couleur="currentColor" epaisseur={2.2}><path d="M20 6 9 17l-5-5" /></Trait>
                {tr("Signé par Léa")}
              </span>
            </div>
            <div style={{ marginTop: 18, height: 12, width: '62%', borderRadius: 6, background: 'rgba(201,204,255,.28)' }} />
            <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 9 }}>
              <div className="v1-ligne" />
              <div className="v1-ligne" style={{ width: '92%' }} />
              <div className="v1-ligne" style={{ width: '74%' }} />
            </div>
            <div className="v1-trajet">
              {tr("<1>Appareil de Léa</1>{el1}<2>Serveur aveugle</2>{el1}<3>Appareil de Marc</3>", { el1: <span className="v1-trajet-fil" /> }, [<span />, <span />, <span />])}
            </div>
          </div>
        </div>
      </section>

      <section id="ce-que-fait" className="v1-section">
        <div className="v1-large">
          <p className="v1-surtitre">{tr("Ce que fait Crymios")}</p>
          <h2 className="v1-h2 v1-serif">{tr("Une suite complète.{el1}Le courrier chiffré de bout en bout.", { el1: <br /> })}</h2>
          <div className="v1-g3" style={{ marginTop: 56 }}>
            {SUITE.map((s) => (
              <div key={s.titre} className="v1-carte">
                <Trait>{s.icone}</Trait>
                <h3>{s.titre}</h3>
                <p>{s.texte}</p>
                {s.etiquette}
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="chez-vous" className="v1-section v1-bande">
        <div className="v1-large">
          <p className="v1-surtitre">{tr("Chez vous")}</p>
          <h2 className="v1-h2 v1-serif" style={{ maxWidth: 760 }}>{tr("Le serveur transporte. Votre courrier vit chez vous.")}</h2>
          <p className="v1-bande-texte">{tr("Si vous l'activez, dès que votre ordinateur a confirmé qu'il a un message, le serveur l'oublie. Vous choisissez où votre courrier est gardé.")}</p>
          <div className="v1-g3" style={{ marginTop: 52 }}>
            <div className="v1-carte">
              <p className="v1-lieu">{tr("Sur votre ordinateur")}</p>
              <h3>{tr("L'application garde votre courrier")}</h3>
              <p>{tr("Chaque message est écrit sur votre disque, relu, puis le serveur l'efface.")}</p>
            </div>
            <div className="v1-carte">
              <p className="v1-lieu">{tr("Sur une clé USB")}</p>
              <h3>{tr("L'ancien courrier part en archive")}</h3>
              <p>{tr("Une archive chiffrée, avec un export lisible quand vous le demandez.")}</p>
            </div>
            <div className="v1-carte">
              <p className="v1-lieu">{tr("Sur une box à la maison <1>Bientôt</1>", null, [<span className="v1-bientot" />])}</p>
              <h3>{tr("Un petit appareil recevra tout")}</h3>
              <p>{tr("Un Raspberry Pi ou un vieux PC, installé en une commande, sans ouvrir de port.")}</p>
            </div>
          </div>
        </div>
      </section>

      <section id="serveur" className="v1-section">
        <div className="v1-g2 v1-large" style={{ alignItems: 'start' }}>
          <div>
            <p className="v1-surtitre">{tr("Sans détour")}</p>
            <h2 className="v1-h2 v1-serif">{tr("Ce que le serveur voit, et ce qu'il ne voit pas.")}</h2>
            <p className="v1-sobre">{tr("Le courrier qui vient de Gmail ou d'Outlook n'est pas chiffré de bout en bout : il arrive en clair d'Internet. Dans Crymios, seuls les messages chiffrés de bout en bout portent le cadenas.")}</p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="v1-liste">
              <h3 style={{ color: '#b8f0d0' }}>{tr("Il ne voit jamais")}</h3>
              <p>{tr("L'objet et le texte de vos messages · les pièces jointes · le contenu du coffre-fort · les messages d'équipe · l'image et le son des visios · le titre de vos événements et de vos tâches")}</p>
            </div>
            <div className="v1-liste">
              <h3 style={{ color: '#ffd8a8' }}>{tr("Il voit")}</h3>
              <p>{tr("Qui écrit à qui, et quand · la taille d'un message · votre adresse et votre clé publique · l'horaire de vos événements et l'échéance de vos tâches · vos contacts et vos notes, qui ne sont pas chiffrés de bout en bout")}</p>
            </div>
          </div>
        </div>
      </section>

      <section id="telecharger" className="v1-section" style={{ paddingTop: 40 }}>
        <div className="v1-telecharger">
          <h2 className="v1-h2 v1-serif">{tr("Partout où vous êtes.")}</h2>
          <div className="v1-g3" style={{ marginTop: 36 }}>
            {windows ? (
              <a className="v1-plateforme v1-carte" href="/api/download/desktop/win">
                {tr("<1>Windows</1><2>Application de bureau · aussi macOS et Linux</2>", null, [<span className="v1-plateforme-nom" />, <span className="v1-plateforme-note" />])}
              </a>
            ) : (
              <div className="v1-plateforme v1-carte" aria-disabled="true">
                {tr("<1>Windows</1><2>Installeur en préparation sur ce serveur</2>", null, [<span className="v1-plateforme-nom" />, <span className="v1-plateforme-note" />])}
              </div>
            )}
            <button type="button" className="v1-plateforme v1-carte" onClick={connexion}>
              {tr("<1>Navigateur</1><2>Sans rien installer</2>", null, [<span className="v1-plateforme-nom" />, <span className="v1-plateforme-note" />])}
            </button>
          </div>
          {windows && (
            <p className="v1-versions">
              {tr("Version {version} · {v2}", { version: dl.version, v2: fmtSize(windows.size) })}
              {autres.map((a) => (
                <span key={a.os}> · <a href={`/api/download/desktop/${a.os}`}>{a.os === 'mac' ? 'macOS' : tr("Linux")}</a></span>
              ))}
            </p>
          )}
        </div>
      </section>

      {/* ⚠️ Le pied de page disait autrefois « © 2026 Crymios. », sans nommer PERSONNE : sur la
          seule page publique du produit, l'éditeur restait introuvable. Il le nomme. */}
      <footer className="v1-pied">
        <span>{tr("Crymios · créé et édité par Plagnito · © 2026")}</span>
        <nav aria-label={tr("Liens de pied de page")}>
        </nav>
      </footer>
    </div>
  );
}
