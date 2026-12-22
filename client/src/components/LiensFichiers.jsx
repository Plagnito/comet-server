// Les fichiers d'un lien de partage, montrés sous le courriel ou le message qui le cite
// (docs/stockage-et-fichiers.md, lot 3), et sur la page publique /partage/.
//
// Tout se déchiffre ICI avec la clé du lien (après le #). Un lien d'un autre serveur ne se lit
// pas depuis cette page : la politique de sécurité n'autorise d'appels qu'à ce serveur-ci, et
// l'ouvrir ailleurs est plus sûr que de l'assouplir. On montre alors d'où il vient et un bouton
// pour l'ouvrir sur sa page.
import { useEffect, useMemo, useState } from 'react';
import Icon from './Icon.jsx';
import { liensDansTexte, ouvrirLienFichiers, listerDossierLien, lireContenuLienEnFlux } from '../fichiers-chiffres.js';
import { taille, enregistrerEnFlux, dateLien, Apercu, CorpsApercu } from '../modules/Fichiers.jsx';
import { apercuPossible } from '../fichiers-apercu.js';
import { tr } from '../i18n.js';

const trier = (l) => [...l].sort((a, b) => (a.type === b.type ? a.nom.localeCompare(b.nom, 'fr') : a.type === 'dossier' ? -1 : 1));
const ici = () => globalThis.location?.origin || '';

const MOTS_DE_PASSE = new Set(['mot_de_passe', 'mot_de_passe_faux', 'mot_de_passe_bloque']);

function messageErreur(e) {
  if (e?.code === 'mot_de_passe_bloque') return e.message;
  if (e?.status === 404) return tr("Ce partage n’est plus disponible : il a été retiré, a expiré, ou son contenu a été supprimé.");
  return e?.message || tr("Ce partage ne s’ouvre pas.");
}

// Le contenu d'un fichier du lien, en clair, pour l'aperçu : déchiffré ici, en mémoire.
function lecteur(lien) {
  return async (n, { surProgres } = {}) => {
    const parts = [];
    await lireContenuLienEnFlux(lien, n, { ecrire: (o) => { parts.push(o); }, surProgres });
    return new Blob(parts, { type: n.mime || 'application/octet-stream' });
  };
}

// Aperçu d'un fichier du lien (carnet n° 68) : les flèches passent aux voisins du même dossier.
function ApercuLien({ lien, liste, depart, fermer }) {
  const [index, setIndex] = useState(Math.max(0, liste.findIndex((n) => n.id === depart.id)));
  const lire = useMemo(() => lecteur(lien), [lien]);
  return <Apercu liste={liste} index={index} aller={setIndex} fermer={fermer} lire={lire} telecharger={(n) => telechargerNoeud(lien, n)} />;
}

function telechargerNoeud(lien, noeud, surProgres) {
  return enregistrerEnFlux(noeud.nom, noeud.mime, ({ ecrire }) => lireContenuLienEnFlux(lien, noeud, { ecrire, surProgres }));
}

function Fichier({ lien, noeud, voisins = [noeud] }) {
  const [etat, setEtat] = useState('');
  const [regard, setRegard] = useState(false);
  const visible = apercuPossible(noeud).possible;
  async function telecharger() {
    setEtat(tr("Déchiffrement…"));
    try {
      await enregistrerEnFlux(noeud.nom, noeud.mime, ({ ecrire }) => lireContenuLienEnFlux(lien, noeud, {
        ecrire, surProgres: (fait, total) => setEtat(tr("Déchiffrement… {v1} %", { v1: total ? Math.floor((100 * fait) / total) : 0 })),
      }));
      setEtat('');
    } catch (e) { setEtat(messageErreur(e)); }
  }
  return (
    <div className="lien-fichiers-ligne">
      <Icon name="file" size={15} />
      {visible
        ? <button type="button" className="lien-fichiers-nom lien-fichiers-voir" title={tr("Voir {nom}", { nom: noeud.nom })} onClick={() => setRegard(true)}>{noeud.nom}</button>
        : <span className="lien-fichiers-nom" title={noeud.nom}>{noeud.nom}</span>}
      <span className="lien-fichiers-taille">{taille(noeud.taille)}</span>
      {etat && <span className="lien-fichiers-etat">{etat}</span>}
      {visible && (
        <button type="button" className="icon-btn" title={tr("Voir {nom}", { nom: noeud.nom })} onClick={() => setRegard(true)}>
          <Icon name="eye" size={15} />
        </button>
      )}
      {regard && <ApercuLien lien={lien} liste={voisins.filter((n) => apercuPossible(n).possible)} depart={noeud} fermer={() => setRegard(false)} />}
      <button type="button" className="icon-btn" title={tr("Télécharger {nom}", { nom: noeud.nom })} onClick={telecharger} disabled={etat.startsWith(tr("Déchiffrement…").replace('…', ''))}>
        <Icon name="download" size={15} />
      </button>
    </div>
  );
}

function Dossier({ lien, dossier, ouvert: ouvertAuDepart = false, profondeur = 0 }) {
  const [ouvert, setOuvert] = useState(ouvertAuDepart);
  const [enfants, setEnfants] = useState(null);
  const [erreur, setErreur] = useState('');
  useEffect(() => {
    if (!ouvert || enfants) return;
    listerDossierLien(lien, dossier).then((l) => setEnfants(trier(l.filter((n) => !n.illisible)))).catch((e) => setErreur(messageErreur(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ouvert, enfants]);
  return (
    <div className="lien-fichiers-dossier">
      {profondeur > 0 && (
        <button type="button" className="lien-fichiers-ligne lien-fichiers-repli" aria-expanded={ouvert} onClick={() => setOuvert((v) => !v)}>
          <span className={`lien-fichiers-chevron${ouvert ? ' ouvert' : ''}`}><Icon name="chevronRight" size={13} /></span>
          <Icon name="folder" size={15} />
          <span className="lien-fichiers-nom">{dossier.nom}</span>
        </button>
      )}
      {ouvert && (
        <div className={profondeur > 0 ? 'lien-fichiers-sous' : ''}>
          {erreur && <div className="lien-fichiers-etat">{erreur}</div>}
          {!erreur && !enfants && <div className="lien-fichiers-etat">{tr("Ouverture…")}</div>}
          {enfants?.length === 0 && <div className="lien-fichiers-etat">{tr("Ce dossier est vide.")}</div>}
          {enfants?.map((n) => (n.type === 'dossier'
            ? <Dossier key={n.id} lien={lien} dossier={n} profondeur={profondeur + 1} />
            : <Fichier key={n.id} lien={lien} noeud={n} voisins={enfants.filter((x) => x.type === 'fichier')} />))}
        </div>
      )}
    </div>
  );
}

// Lien protégé : le mot de passe se demande ici. Il ne part jamais au serveur ; l'appareil en
// tire la clé d'ouverture et une preuve (voir fichiers-chiffres.js).
function DemandeMotDePasse({ faux, ouvrir }) {
  const [mdp, setMdp] = useState('');
  const [occupe, setOccupe] = useState(false);
  async function envoyer(e) {
    e.preventDefault();
    if (!mdp) return;
    setOccupe(true);
    await ouvrir(mdp);
    setOccupe(false);
  }
  return (
    <form className="lien-fichiers-mdp" onSubmit={envoyer}>
      <div className="lien-fichiers-etat">
        <Icon name="lock" size={13} /> {faux ? tr("Mot de passe incorrect. Réessayez.") : tr("Ce partage est protégé par un mot de passe.")}
      </div>
      <input type="password" value={mdp} onChange={(e) => setMdp(e.target.value)} placeholder={tr("Mot de passe du partage")}
        aria-label={tr("Mot de passe du partage")} autoComplete="off" />
      <button type="submit" className="btn ghost" disabled={occupe || !mdp}>{occupe ? tr("Vérification…") : tr("Ouvrir")}</button>
    </form>
  );
}

/** Un lien de partage : ce qu'il contient, ou de quoi l'ouvrir s'il vient d'ailleurs. */
/**
 * `integre` (page publique /partage/) : un lien vers UN fichier qui s'affiche (image, vidéo,
 * son, PDF, texte) le montre tout de suite, sans clic. Sous un courriel, on garde la ligne
 * seule : rien ne se télécharge sans qu'on le demande.
 */
export function LienFichiers({ lien: lienCite, integre = false }) {
  const local = lienCite.origine === ici();
  const [racine, setRacine] = useState(null);
  const [erreur, setErreur] = useState('');
  const [mdp, setMdp] = useState(null); // null, 'demande' ou 'faux'
  async function ouvrir(motDePasse = '') {
    try {
      setRacine(await ouvrirLienFichiers(lienCite, { motDePasse }));
      setMdp(null); setErreur('');
    } catch (e) {
      if (e?.code === 'mot_de_passe') { setMdp('demande'); setErreur(''); }
      else if (e?.code === 'mot_de_passe_faux') { setMdp('faux'); setErreur(''); }
      else { if (!MOTS_DE_PASSE.has(e?.code)) setMdp(null); setErreur(messageErreur(e)); }
    }
  }
  useEffect(() => {
    if (!local) return;
    ouvrir();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lienCite.adresse, local]);
  // Les appels suivants (dossiers, contenu) portent la preuve du mot de passe.
  const lien = useMemo(() => ({ ...lienCite, preuve: racine?.preuve || null }), [lienCite, racine]);

  if (!local) {
    let hote = lien.origine;
    try { hote = new URL(lien.origine).host; } catch { /* l'origine brute */ }
    return (
      <div className="lien-fichiers">
        <div className="lien-fichiers-tete">
          <Icon name="link" size={15} />
          {tr("<1>Fichiers partagés depuis {hote}</1><2>Ouvrir</2>", { hote }, [<span className="lien-fichiers-titre" />, <a className="btn ghost" href={lien.adresse} target="_blank" rel="noopener noreferrer" />])}
        </div>
        <div className="lien-fichiers-etat">{tr("Chiffrés de bout en bout ; ils s’ouvrent sur la page de ce serveur.")}</div>
      </div>
    );
  }
  return (
    <div className="lien-fichiers">
      <div className="lien-fichiers-tete">
        <Icon name={racine?.type === 'dossier' ? 'folder' : 'link'} size={15} />
        <span className="lien-fichiers-titre">{racine ? (racine.type === 'dossier' ? racine.nom : tr("Fichier partagé")) : tr("Fichiers partagés")}</span>
        {racine?.expireLe && <span className="lien-fichiers-etat">{tr("jusqu’au {v1}", { v1: dateLien(racine.expireLe) })}</span>}
      </div>
      {erreur && <div className="lien-fichiers-etat">{erreur}</div>}
      {mdp && !racine && <DemandeMotDePasse faux={mdp === 'faux'} ouvrir={ouvrir} />}
      {!erreur && !mdp && !racine && <div className="lien-fichiers-etat">{tr("Déchiffrement…")}</div>}
      {racine?.type === 'fichier' && integre && apercuPossible(racine).possible && (
        <div className="lien-fichiers-apercu">
          <CorpsApercu n={racine} lire={lecteur(lien)} autoPlay={false} />
        </div>
      )}
      {racine?.type === 'fichier' && <Fichier lien={lien} noeud={racine} />}
      {racine?.type === 'dossier' && <Dossier lien={lien} dossier={racine} ouvert />}
    </div>
  );
}

/** Tous les liens de partage cités dans `texte`, l'un sous l'autre ; rien s'il n'y en a pas. */
export default function LiensFichiers({ texte }) {
  const liens = useMemo(() => liensDansTexte(texte), [texte]);
  if (!liens.length) return null;
  return <div className="liens-fichiers">{liens.map((l) => <LienFichiers key={l.adresse} lien={l} />)}</div>;
}
