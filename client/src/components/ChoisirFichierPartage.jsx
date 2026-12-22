// Joindre un élément de « Fichiers » à un courriel ou à un message, par un lien de partage
// (docs/stockage-et-fichiers.md, lot 3). Le lien porte sa clé après le # : qui le reçoit ouvre
// le fichier ou le dossier, avec ou sans compte, sur ce serveur ou depuis un autre.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import Icon from './Icon.jsx';
import { ouvrirNoeuds, creerLien } from '../fichiers-chiffres.js';
import { taille, DUREES_LIEN } from '../modules/Fichiers.jsx';
import { tr } from '../i18n.js';

const trier = (l) => [...l].sort((a, b) => (a.type === b.type ? a.nom.localeCompare(b.nom, 'fr') : a.type === 'dossier' ? -1 : 1));

/** Le texte à glisser dans le message pour un lien créé. */
export function texteDuLien(noeud, lien, duree, protege = false) {
  const quoi = noeud.type === 'dossier' ? tr("Dossier « {nom} »", { nom: noeud.nom }) : `${noeud.nom}${noeud.taille != null ? ` (${taille(noeud.taille)})` : ''}`;
  const validite = duree ? `ouvert ${duree} jour${duree > 1 ? 's' : ''}` : tr("sans date de fin");
  const mdp = protege ? tr(", protégé par un mot de passe que je vous donne à part") : '';
  return tr("{quoi}, partagé depuis mes fichiers, chiffré de bout en bout, {validite}{mdp} :\n{adresse}", { quoi, validite, mdp, adresse: lien.adresse });
}

export default function ChoisirFichierPartage({ fermer, inserer, externe = false }) {
  const { privateKey, user } = useAuth();
  const [pile, setPile] = useState([]);
  const [noeuds, setNoeuds] = useState([]);
  const [choix, setChoix] = useState(null);
  const [duree, setDuree] = useState(7);
  const [motDePasse, setMotDePasse] = useState('');
  const [erreur, setErreur] = useState('');
  const [occupe, setOccupe] = useState(false);
  const dossier = pile[pile.length - 1] || null;

  useEffect(() => {
    if (!privateKey) return;
    setErreur(''); setChoix(null);
    api.get(dossier ? `/fichiers?dossier=${encodeURIComponent(dossier.id)}` : '/fichiers')
      .then((r) => ouvrirNoeuds(r.noeuds, dossier ? { cleDossier: dossier.cleBrute } : { privateKey }))
      .then((l) => setNoeuds(trier(l.filter((n) => !n.illisible))))
      .catch((e) => setErreur(e.message));
  }, [dossier, privateKey]);

  async function valider() {
    const n = choix || dossier;
    if (!n) return;
    setOccupe(true); setErreur('');
    try {
      const d = duree === '' ? null : Number(duree);
      const lien = await creerLien(n, { expireJours: d, motDePasse });
      inserer(texteDuLien(n, lien, d, !!motDePasse));
    } catch (e) { setErreur(e.message); setOccupe(false); }
  }

  const cible = choix || dossier;
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) fermer(); }}>
      <div className="modal fichiers-modale fichiers-choisir">
        <h3>{tr("Partager depuis mes fichiers")}</h3>
        {!privateKey && <div className="fichiers-info erreur">{tr("Déverrouillez vos clés pour ouvrir vos fichiers.")}</div>}
        <div className="fichiers-chemin">
          <button onClick={() => setPile([])}>{tr("Mes fichiers")}</button>
          {pile.map((d, i) => (
            <span key={d.id}> / <button onClick={() => setPile(pile.slice(0, i + 1))}>{d.nom}</button></span>
          ))}
        </div>
        <div className="fichiers-choisir-liste" role="listbox" aria-label={tr("Fichiers")}>
          {noeuds.length === 0 && !erreur && <div className="fichiers-aide">{tr("Rien ici. Ajoutez des fichiers depuis l’onglet Fichiers.")}</div>}
          {noeuds.map((n) => (
            <div key={n.id} role="option" aria-selected={choix?.id === n.id}
              className={`fichiers-choisir-ligne${choix?.id === n.id ? ' choisi' : ''}`}
              onClick={() => setChoix(n)}
              onDoubleClick={() => { if (n.type === 'dossier') setPile([...pile, n]); }}>
              <Icon name={n.type === 'dossier' ? 'folder' : 'file'} size={16} />
              <span style={{ flex: 1 }}>{n.nom}</span>
              {n.type === 'fichier' && <span className="fichiers-de">{taille(n.taille)}</span>}
              {n.type === 'dossier' && <button className="icon-btn" title={tr("Ouvrir")} onClick={(e) => { e.stopPropagation(); setPile([...pile, n]); }}><Icon name="chevronRight" size={14} /></button>}
            </div>
          ))}
        </div>
        {externe && (
          <div className="fichiers-info erreur">
            {tr("Ce message part aussi hors Crymios : le lien, clé comprise, sera lisible par le service de courriel du destinataire.{v1}Un mot de passe, donné par un autre moyen, l’empêche de l’ouvrir.", { v1: ' ' })}
          </div>
        )}
        <label className="fichiers-mdp-lien">
          <Icon name="lock" size={14} />
          <span>{tr("Mot de passe (facultatif)")}</span>
          <input type="password" value={motDePasse} onChange={(e) => setMotDePasse(e.target.value)}
            placeholder={tr("À donner à part, pas dans ce message")} autoComplete="new-password" />
        </label>
        {erreur && <div className="fichiers-info erreur">{erreur}</div>}
        <div className="modal-foot">
          <select value={duree} onChange={(e) => setDuree(e.target.value)} aria-label={tr("Validité du lien")}>
            {DUREES_LIEN.map((d) => <option key={d.label} value={d.valeur}>{d.label}</option>)}
          </select>
          <span style={{ flex: 1 }} />
          <button className="btn ghost" onClick={fermer}>{tr("Annuler")}</button>
          <button className="btn" disabled={!cible || occupe || !user} onClick={valider}>
            <Icon name="link" size={15} /> {cible ? tr("Partager « {nom} »", { nom: cible.nom }) : tr("Choisissez un élément")}
          </button>
        </div>
      </div>
    </div>
  );
}
