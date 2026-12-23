// Fichiers : l'espace de fichiers chiffré de bout en bout (docs/stockage-et-fichiers.md, lot 2).
// Tout est chiffré et déchiffré ICI (client/src/fichiers-chiffres.js) : le serveur ne voit ni
// les noms ni le contenu. La recherche (carnet n° 66) se fait donc ici aussi, sur l'appareil
// (client/src/fichiers-recherche.js). Sélection de plusieurs éléments : carnet n° 67.
// Aperçus (carnet #61) : miniatures et aperçu complet, déchiffrés eux aussi sur l'appareil
// (client/src/fichiers-apercu.js).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { ouvrirPartages, signerPartage } from '../partages-signes.js';
import Icon from '../components/Icon.jsx';
import {
  ouvrirNoeuds, ouvrirDepuisChaine, ouvrirMeta, creerDossier, televerser, lireContenu, lireContenuEnFlux, renommer, deplacer, partager,
  creerLien, listerLiens, retirerLien, listerEnvois, abandonnerEnvoi, remplacerContenu, cheminNoeud, jeterNoeud,
} from '../fichiers-chiffres.js';
import {
  familleDe, etiquetteDe, apercuPossible, apercuValide, miniatureConnue, demanderMiniature, annulerMiniatures, PLAFOND_MINIATURE_TARDIVE,
} from '../fichiers-apercu.js';
import { indexer, chercher, MAX_ELEMENTS } from '../fichiers-recherche.js';
import { tr as trd, locale, unite } from '../i18n.js';

const VUES = [
  { id: 'mes', label: trd("Mes fichiers") },
  { id: 'partages', label: trd("Partagés avec moi") },
  { id: 'corbeille', label: trd("Corbeille") },
];
const RANG = { lecture: 1, ecriture: 2, proprietaire: 3 };
const peut = (droit, requis) => (RANG[droit] || 0) >= RANG[requis];

export function taille(o) {
  if (o === null || o === undefined) return '';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'].map(unite);
  let v = o; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${i ? v.toFixed(v < 10 ? 1 : 0) : v} ${u[i]}`.replace('.', locale().startsWith('fr') ? ',' : '.');
}
const date = (sql) => (sql ? new Date(`${sql.replace(' ', 'T')}Z`).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '');
const trier = (l) => [...l].sort((a, b) => (a.type === b.type ? a.nom.localeCompare(b.nom, 'fr') : a.type === 'dossier' ? -1 : 1));

// Les dossiers restent en tête, quel que soit le tri.
const TRIS = [
  { id: 'nom', label: trd("Nom"), cmp: (a, b) => a.nom.localeCompare(b.nom, 'fr', { numeric: true }) },
  { id: 'date', label: trd("Plus récents"), cmp: (a, b) => String(b.majLe || '').localeCompare(String(a.majLe || '')) || a.nom.localeCompare(b.nom, 'fr') },
  { id: 'taille', label: trd("Plus gros"), cmp: (a, b) => (Number(b.taille) || 0) - (Number(a.taille) || 0) || a.nom.localeCompare(b.nom, 'fr') },
  { id: 'type', label: trd("Type"), cmp: (a, b) => familleDe(a).localeCompare(familleDe(b)) || a.nom.localeCompare(b.nom, 'fr') },
];
function ranger(l, tri) {
  const t = TRIS.find((x) => x.id === tri) || TRIS[0];
  return [...l].sort((a, b) => (a.type === b.type ? t.cmp(a, b) : a.type === 'dossier' ? -1 : 1));
}

const ICONE_FAMILLE = { dossier: 'folder', image: 'image', video: 'video', audio: 'music', pdf: 'draft', texte: 'draft', document: 'draft', archive: 'archive', autre: 'file' };
const NOM_FAMILLE = { image: trd("Image"), video: trd("Vidéo"), audio: trd("Son"), pdf: 'PDF', texte: trd("Texte"), document: trd("Document"), archive: trd("Archive"), autre: trd("Fichier") };

// Préférences d'affichage, gardées dans le navigateur (elles ne disent rien des fichiers).
const PREF = 'crymios-fichiers-affichage';
function lirePref() {
  try { const p = JSON.parse(localStorage.getItem(PREF) || '{}'); return { mode: p.mode === 'grille' ? 'grille' : 'liste', tri: TRIS.some((t) => t.id === p.tri) ? p.tri : 'nom' }; } catch { return { mode: 'liste', tri: 'nom' }; }
}
function ecrirePref(p) { try { localStorage.setItem(PREF, JSON.stringify(p)); } catch {} }

export function enregistrer(blob, nom) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nom || 'fichier';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Enregistre ce que `lire({ ecrire })` déchiffre. Là où le navigateur sait écrire dans un
 * fichier choisi (Chrome, Edge, l'application de bureau), le clair va sur le disque tranche
 * par tranche : un gros fichier n'est jamais tenu entier en mémoire. Ailleurs, il est
 * rassemblé puis proposé au téléchargement.
 * À appeler DIRECTEMENT depuis le clic (le choix du fichier l'exige). Rend false si la
 * personne a renoncé.
 */
export async function enregistrerEnFlux(nom, mime, lire) {
  if (typeof window.showSaveFilePicker === 'function') {
    let poignee = null;
    try { poignee = await window.showSaveFilePicker({ suggestedName: nom || 'fichier' }); } catch (e) {
      if (e?.name === 'AbortError') return false; // fenêtre fermée : rien à faire
    }
    if (poignee) {
      const sortie = await poignee.createWritable();
      try { await lire({ ecrire: (o) => sortie.write(o) }); await sortie.close(); return true; } catch (e) {
        try { await sortie.abort(); } catch {} // un fichier à moitié écrit ne reste pas
        throw e;
      }
    }
  }
  const parts = [];
  await lire({ ecrire: (o) => { parts.push(o); } });
  enregistrer(new Blob(parts, { type: mime || 'application/octet-stream' }), nom);
  return true;
}

const pourcent = (fait, total) => (total ? Math.floor((100 * fait) / total) : 0);

export default function Fichiers({ query, setQuery = () => {} }) {
  const { user, myPublicKey, privateKey } = useAuth();
  const moi = { email: user.email, publicKey: myPublicKey };
  const [vue, setVue] = useState('mes');
  const [pile, setPile] = useState([]);          // dossiers ouverts : [{ id, nom, cleBrute, droit }]
  const [noeuds, setNoeuds] = useState([]);
  const [droit, setDroit] = useState('proprietaire');
  const [ajout, setAjout] = useState(true);       // ce dossier d'un autre serveur accepte-t-il de nouveaux éléments ?
  const [suppression, setSuppression] = useState(true); // et laisse-t-il jeter ce qu'il contient ?
  const [chargement, setChargement] = useState(false);
  const [info, setInfo] = useState(null);         // { texte, erreur }
  const [transferts, setTransferts] = useState({}); // en cours : { clé: { texte, fait, total } }
  const [attente, setAttente] = useState({});     // envois interrompus, par fichier
  const [quota, setQuota] = useState(null);
  const [jours, setJours] = useState(30);
  const [modale, setModale] = useState(null);     // { type, noeud }
  const [survol, setSurvol] = useState(false);
  const [pref, setPref] = useState(lirePref);     // { mode: 'liste' | 'grille', tri }
  const [regard, setRegard] = useState(null);     // id du fichier en aperçu
  const [index, setIndex] = useState(null);       // recherche : { vue, cle, etat, elements, complet, erreurs }
  const [indexCle, setIndexCle] = useState(0);    // change à chaque rechargement : l'index est à refaire
  const [selection, setSelection] = useState(() => new Set());
  const dernierCoche = useRef(null);              // pour Maj + clic : sélectionner une plage
  const entree = useRef(null);
  const entreeVersion = useRef(null);             // choisir le fichier qui en remplace un autre
  const aRemplacer = useRef(null);
  const dossier = pile[pile.length - 1] || null;

  const dire = (texte, erreur = false) => { setInfo({ texte, erreur }); if (!erreur) setTimeout(() => setInfo(null), 4000); };
  const echec = (e) => dire(e?.message || trd("Opération impossible"), true);
  const changerPref = (p) => setPref((x) => { const n = { ...x, ...p }; ecrirePref(n); return n; });

  async function charger() {
    if (!privateKey) return;
    setChargement(true);
    setIndexCle((c) => c + 1);
    setSelection(new Set());
    let ajouter = true;
    try {
      if (vue === 'corbeille') {
        const r = await api.get('/fichiers/corbeille');
        setJours(r.joursAvantEffacement);
        setNoeuds(await Promise.all(r.noeuds.map(async (n) => {
          let cle;
          try {
            cle = await ouvrirDepuisChaine(n, privateKey); const m = await ouvrirMeta(n, cle);
            return { ...n, cleBrute: cle, nom: m.nom, mime: m.mime || '', apercu: apercuValide(m.apercu) ? m.apercu : null };
          } catch { return cle ? { ...n, cleBrute: cle, nom: trd("Nom illisible") } : { ...n, nom: trd("Élément illisible"), illisible: true }; }
        })));
        setDroit('proprietaire');
      } else if (dossier?.distant) {
        // Un dossier d'un autre serveur, relayé par le nôtre.
        const r = await api.get(`/fichiers/distants/${encodeURIComponent(dossier.distant.domaine)}/dossier/${encodeURIComponent(dossier.id)}`);
        setNoeuds(await ouvrirNoeuds(r.noeuds, { cleDossier: dossier.cleBrute }));
        setDroit(r.droit); setAjout(r.ajout === true); setSuppression(r.suppression === true); ajouter = r.ajout === true;
        if (r.incomplet) dire(trd("Ce dossier est trop grand pour être montré en entier."), true);
      } else if (dossier) {
        const r = await api.get(`/fichiers?dossier=${encodeURIComponent(dossier.id)}`);
        setNoeuds(await ouvrirNoeuds(r.noeuds, { cleDossier: dossier.cleBrute }));
        setDroit(r.droit);
      } else if (vue === 'partages') {
        const r = await api.get('/fichiers/partages-avec-moi');
        setNoeuds(await ouvrirPartages(r.noeuds, { privateKey }));
        setDroit('lecture');
      } else {
        const r = await api.get('/fichiers');
        setNoeuds(await ouvrirNoeuds(r.noeuds, { privateKey }));
        setDroit('proprietaire');
      }
      // Mes envois interrompus ici : ils se reprennent en redéposant le même fichier.
      const ici = vue !== 'corbeille' && !(vue === 'partages' && !dossier) && ajouter;
      setAttente(ici ? Object.fromEntries((await listerEnvois({ dossier, privateKey })).map((e) => [e.noeud.id, e])) : {});
      setQuota(await api.get('/fichiers/quota'));
    } catch (e) {
      // Dossier retiré ou partage coupé pendant qu'on le regardait : revenir au début.
      if (e.status === 404 || e.status === 409) { setPile([]); }
      echec(e);
    } finally { setChargement(false); }
  }
  useEffect(() => { annulerMiniatures(); setRegard(null); charger(); /* eslint-disable-next-line */ }, [vue, pile, privateKey]);

  const changerVue = (v) => { setPile([]); setVue(v); };
  const versPile = (n) => ({ id: n.id, nom: n.nom, cleBrute: n.cleBrute, droit: n.droit || droit, distant: n.distant || null, nonSigne: n.nonSigne || dossier?.nonSigne || false, proprietaire: n.proprietaire || dossier?.proprietaire || null });
  const ouvrirDossier = (n) => setPile((p) => [...p, versPile(n)]);

  // Écrire dans un partage dont rien ne prouve que la clé vient de son propriétaire : une question,
  // une fois par partage. Son serveur, ou le nôtre, pourrait lire ce qu'on y ajoute.
  const accords = useRef(new Set());
  function accordNonSigne(n = null) {
    if (!n?.nonSigne && !dossier?.nonSigne) return true;
    const racine = pile[0]?.id || n?.id;
    if (accords.current.has(racine)) return true;
    const qui = (n?.proprietaire || dossier?.proprietaire)?.email || trd("son propriétaire");
    if (!window.confirm(trd("Ce partage n’est pas signé par {qui} : un serveur a pu en remplacer la clé et lire ce que vous y écrirez. Demandez à cette personne de mettre à jour Crymios, puis de rouvrir la fenêtre « Partager ». Continuer quand même ?", { qui }))) return false;
    accords.current.add(racine);
    return true;
  }

  async function envoyer(fichiers) {
    const liste = [...fichiers];
    if (!liste.length || !accordNonSigne()) return;
    if (dossier?.distant && !ajout && peut(droit, 'ecriture')) return dire(trd("Le serveur {domaine} n’est pas encore à jour : vous pouvez y renommer et remplacer des fichiers, pas en ajouter.", { domaine: dossier.distant.domaine }), true);
    if (!peut(droit, 'ecriture') || vue === 'corbeille' || (vue === 'partages' && !dossier)) return dire(trd("Vous ne pouvez pas ajouter de fichiers ici."), true);
    let ok = 0; let repris = 0;
    const enAttente = await listerEnvois({ dossier, privateKey });
    for (const f of liste) {
      const cle = `envoi:${f.name}:${f.size}:${f.lastModified}`;
      const suivi = progres(cle, trd("Chiffrement et envoi de « {name} »", { name: f.name }));
      suivi(0, 0);
      try {
        const r = await televerser(f, { dossier, moi, privateKey, enAttente, surProgres: suivi });
        ok += 1; if (r.repris) repris += 1;
      } catch (e) {
        dire(`${f.name} : ${e.message}${e.reprenable ? ' L’envoi est gardé un jour : redéposez ce fichier pour le reprendre là où il s’est arrêté.' : ''}`, true);
      } finally { finir(cle); }
    }
    if (ok) dire(`${ok > 1 ? `${ok} fichiers chiffrés et envoyés.` : 'Fichier chiffré et envoyé.'}${repris ? ` ${repris > 1 ? `${repris} envois ont repris` : 'L’envoi a repris'} là où ${repris > 1 ? 'ils s’étaient arrêtés' : 'il s’était arrêté'}.` : ''}`);
    charger();
  }

  // Remplacer le contenu d'un fichier : une version de plus, l'ancienne reste dans l'historique.
  async function remplacer(n, f) {
    if (!n || !f || !accordNonSigne(n)) return;
    const cle = `version:${n.id}`;
    const suivi = progres(cle, trd("Chiffrement et envoi de la nouvelle version de « {nom} »", { nom: n.nom }));
    suivi(0, 0);
    try {
      const r = await remplacerContenu(n, f, {
        surProgres: suivi,
        confirmer: ({ par }) => window.confirm(par
          ? trd("« {nom} » a été modifié entre-temps par {par}. Envoyer quand même votre version ? L’autre restera dans l’historique des versions.", { nom: n.nom, par })
          : trd("« {nom} » a été modifié entre-temps. Envoyer quand même votre version ? L’autre restera dans l’historique des versions.", { nom: n.nom })),
      });
      if (r) dire(trd("Nouvelle version de « {nom} » envoyée.", { nom: n.nom }));
    } catch (e) {
      dire(e.reprenable ? trd("{erreur} L’envoi est gardé un jour : choisissez de nouveau ce fichier avec « Remplacer » pour le reprendre là où il s’est arrêté.", { erreur: e.message }) : e.message, true);
    } finally { finir(cle); }
    charger();
  }

  function progres(cle, texte) {
    return (fait, total) => setTransferts((t) => ({ ...t, [cle]: { texte, fait, total } }));
  }
  const finir = (cle) => setTransferts((t) => { const c = { ...t }; delete c[cle]; return c; });

  async function telecharger(n, version = null) {
    const cle = `lecture:${n.id}:${version || ''}`;
    try {
      await enregistrerEnFlux(n.nom, n.mime, ({ ecrire }) => lireContenuEnFlux(n, { version, ecrire, surProgres: progres(cle, trd("Téléchargement et déchiffrement de « {nom} »", { nom: n.nom })) }));
    } catch (e) { echec(e); } finally { finir(cle); }
  }
  async function abandonner(n) {
    if (!window.confirm(trd("Abandonner l’envoi de « {nom} » ? Ce qui a déjà été envoyé sera effacé.", { nom: n.nom }))) return;
    try { await abandonnerEnvoi({ ...attente[n.id], noeud: n }); charger(); } catch (e) { echec(e); }
  }
  // Dans un dossier qu'on nous a partagé : ce qu'on y jette va dans la corbeille de son propriétaire.
  const chezAutrui = vue === 'partages' && !!dossier;
  const nomProprietaire = () => dossier?.proprietaire?.nom || dossier?.proprietaire?.email || trd("son propriétaire");
  async function jeter(n) {
    const qui = chezAutrui ? nomProprietaire() : null;
    if (qui && !window.confirm(trd("Mettre « {nom} » à la corbeille de {qui} ? Cette personne seule pourra le restaurer.", { nom: n.nom, qui }))) return;
    try {
      await jeterNoeud(n);
      dire(qui ? trd("« {nom} » est dans la corbeille de {qui}.", { nom: n.nom, qui }) : trd("« {nom} » est dans la corbeille.", { nom: n.nom }));
    } catch (e) {
      echec(e.data?.code === 'conflit' ? new Error(trd("« {nom} » a été modifié entre-temps : il n’a pas été jeté.", { nom: n.nom })) : e);
    }
    charger();
  }
  async function restaurer(n) {
    try { await api.post(`/fichiers/noeuds/${n.id}/restaurer`, {}); dire(trd("« {nom} » est restauré.", { nom: n.nom })); charger(); } catch (e) { echec(e); }
  }
  async function effacer(n) {
    if (!window.confirm(trd("Effacer définitivement « {nom} »{v2} ? Cela ne peut pas être annulé.", { nom: n.nom, v2: n.type === 'dossier' ? ' et tout ce qu’il contient' : '' }))) return;
    try { await api.del(`/fichiers/noeuds/${n.id}`); charger(); } catch (e) { echec(e); }
  }
  async function vider() {
    if (!window.confirm(trd("Effacer définitivement tout le contenu de la corbeille ? Cela ne peut pas être annulé."))) return;
    try { await api.post('/fichiers/corbeille/vider', {}); charger(); } catch (e) { echec(e); }
  }

  const q = (query || '').toLowerCase();
  // Recherche dans TOUT l'onglet (Mes fichiers ou Partagés avec moi), pas seulement le dossier
  // ouvert : l'arborescence est parcourue et déchiffrée ici, la requête ne part nulle part.
  // Dans la corbeille, un simple filtre de ce qui est affiché.
  const recherche = !!q.trim() && vue !== 'corbeille';
  useEffect(() => {
    if (!recherche || !privateKey) return undefined;
    if (index && index.vue === vue && index.cle === indexCle) return undefined;
    let annule = false;
    setIndex({ vue, cle: indexCle, etat: 'encours', elements: [], complet: false, erreurs: 0 });
    (async () => {
      try {
        const r = await api.get(vue === 'partages' ? '/fichiers/partages-avec-moi' : '/fichiers');
        const racine = (await (vue === 'partages' ? ouvrirPartages : ouvrirNoeuds)(r.noeuds, { privateKey })).filter((n) => !n.bloque).map((n) => ({ ...n, droit: n.droit || (vue === 'partages' ? 'lecture' : 'proprietaire') }));
        const res = await indexer(racine, async (d) => {
          const x = await api.get(d.distant ? `/fichiers/distants/${encodeURIComponent(d.distant.domaine)}/dossier/${encodeURIComponent(d.id)}` : `/fichiers?dossier=${encodeURIComponent(d.id)}`);
          return (await ouvrirNoeuds(x.noeuds, { cleDossier: d.cleBrute })).map((n) => ({ ...n, droit: x.droit, nonSigne: d.nonSigne }));
        }, { annule: () => annule });
        if (!annule) setIndex({ vue, cle: indexCle, etat: 'pret', ...res });
      } catch {
        if (!annule) setIndex({ vue, cle: indexCle, etat: 'erreur', elements: [], complet: false, erreurs: 1 });
      }
    })();
    return () => { annule = true; };
  }, [recherche, vue, indexCle, privateKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSelection(new Set()); }, [q, vue, pile]);
  const indexPret = recherche && index?.vue === vue ? index : null;
  const resultats = recherche ? chercher(indexPret || { elements: [] }, q) : null;
  const cheminDe = new Map((resultats || []).map((r) => [r.noeud.id, r.chemin]));
  const affiches = resultats
    ? ranger(resultats.map((r) => r.noeud), pref.tri)
    : ranger(noeuds.filter((n) => !q || n.nom.toLowerCase().includes(q)), pref.tri);
  // Ouvrir le dossier où se trouve un résultat (ou le dossier trouvé lui-même) : la recherche
  // s'efface, on navigue comme d'habitude.
  function allerA(chemin) { setPile(chemin.map(versPile)); setQuery(''); }

  // ── Sélection de plusieurs éléments ──
  const selectionnables = affiches.filter((n) => !n.illisible);
  const choisis = selectionnables.filter((n) => selection.has(n.id));
  const toutChoisi = selectionnables.length > 0 && choisis.length === selectionnables.length;
  function basculer(n, e) {
    // Lus AVANT la mise à jour : React peut appliquer la fonction plus tard, une fois la
    // dernière case cochée déjà remplacée par celle-ci.
    const i = selectionnables.findIndex((x) => x.id === n.id);
    const j = e?.shiftKey ? selectionnables.findIndex((x) => x.id === dernierCoche.current) : -1;
    // Maj + clic : toute la plage depuis la dernière case cochée prend le même état.
    const plage = j >= 0 && i >= 0 ? selectionnables.slice(Math.min(i, j), Math.max(i, j) + 1) : [n];
    const veut = !selection.has(n.id);
    dernierCoche.current = n.id;
    setSelection((s) => {
      const s2 = new Set(s);
      for (const x of plage) { if (veut) s2.add(x.id); else s2.delete(x.id); }
      return s2;
    });
  }
  const toutBasculer = () => setSelection(toutChoisi ? new Set() : new Set(selectionnables.map((n) => n.id)));
  useEffect(() => {
    function touche(e) {
      if (regard || modale) return;
      const cible = e.target;
      if (cible?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && selectionnables.length) {
        e.preventDefault(); setSelection(new Set(selectionnables.map((n) => n.id)));
      } else if (e.key === 'Escape' && selection.size) setSelection(new Set());
    }
    document.addEventListener('keydown', touche);
    return () => document.removeEventListener('keydown', touche);
  });

  // Ce que la sélection permet : ce que permettrait chacun de ses éléments.
  const droitDe = (n) => n.droit || droit;
  const proprietaireDeTout = vue !== 'partages' && choisis.length > 0 && choisis.every((n) => peut(droitDe(n), 'proprietaire'));
  const peutJeter = (n) => (vue !== 'partages' && peut(droitDe(n), 'proprietaire'))
    || (chezAutrui && !resultats && peut(droit, 'ecriture') && (!dossier.distant || suppression));
  const jetables = choisis.length > 0 && choisis.every(peutJeter);
  const telechargeables = choisis.filter((n) => n.type === 'fichier' && n.versionId);
  async function enLot(liste, faire, texte, verbe) {
    let ok = 0; const echecs = [];
    const cle = `lot:${Date.now()}`;
    const suivi = progres(cle, texte);
    for (const [i, n] of liste.entries()) {
      suivi(i, liste.length);
      try { await faire(n); ok += 1; } catch (e) { echecs.push(`${n.nom} : ${e?.message || trd("échec")}`); }
    }
    finir(cle);
    if (echecs.length) dire(trd("{v1} sur {v2} {v3}. Échecs : {v4}", { v1: ok, v2: liste.length, v3: verbe, v4: echecs.join(' ; ') }), true);
    else dire(trd("{v1} élément(s) {v2}.", { v1: ok, v2: verbe }));
    charger();
  }
  function jeterSelection() {
    if (chezAutrui && !window.confirm(trd("Mettre {n} élément(s) à la corbeille de {qui} ? Cette personne seule pourra les restaurer.", { n: choisis.length, qui: nomProprietaire() }))) return;
    enLot(choisis, jeterNoeud, trd("Mise à la corbeille"), trd("mis à la corbeille"));
  }
  const restaurerSelection = () => enLot(choisis, (n) => api.post(`/fichiers/noeuds/${n.id}/restaurer`, {}), trd("Restauration"), trd("restauré(s)"));
  function effacerSelection() {
    if (!window.confirm(trd("Effacer définitivement {v1} élément(s) ? Cela ne peut pas être annulé.", { v1: choisis.length }))) return;
    enLot(choisis, (n) => api.del(`/fichiers/noeuds/${n.id}`), trd("Effacement"), trd("effacé(s) définitivement"));
  }
  // Plusieurs fichiers : chacun est déchiffré puis proposé au téléchargement, l'un après
  // l'autre (le navigateur peut demander d'autoriser plusieurs téléchargements).
  async function telechargerSelection() {
    const liste = telechargeables;
    const cle = `lot-lecture:${Date.now()}`;
    let echecs = 0;
    for (const [i, n] of liste.entries()) {
      const suivi = progres(cle, trd("Téléchargement et déchiffrement de « {nom} » ({v1}/{v2})", { nom: n.nom, v1: i + 1, v2: liste.length }));
      try {
        const parts = [];
        await lireContenuEnFlux(n, { ecrire: (o) => { parts.push(o); }, surProgres: suivi });
        enregistrer(new Blob(parts, { type: n.mime || 'application/octet-stream' }), n.nom);
      } catch { echecs += 1; }
    }
    finir(cle);
    if (echecs) dire(trd("{v1} fichier(s) n’ont pas pu être téléchargés.", { v1: echecs }), true);
  }
  const ecriture = vue !== 'corbeille' && (!dossier?.distant || ajout) && peut(droit, 'ecriture') && !(vue === 'partages' && !dossier);
  const grille = pref.mode === 'grille' && vue !== 'corbeille';
  // Ce qu'on parcourt dans l'aperçu avec les flèches : les fichiers lisibles et complets d'ici.
  const regardables = affiches.filter((n) => n.type === 'fichier' && !n.illisible && n.versionId);

  // Ouvrir un élément : un dossier s'ouvre, un fichier se montre en aperçu.
  function ouvrir(n) {
    if (n.illisible || vue === 'corbeille') return;
    if (n.type === 'dossier' && resultats) return allerA([...(cheminDe.get(n.id) || []), n]);
    if (n.type === 'dossier') return ouvrirDossier(n);
    if (!n.versionId) return dire(trd("Ce fichier n’a pas encore de contenu : son envoi n’est pas terminé."), true);
    setRegard(n.id);
  }

  const neplusVoir = (n) => (
    <button className="icon-btn" title={trd("Ne plus voir ce partage")} onClick={async () => {
      try {
        if (n.distant) await api.del(`/fichiers/distants/${encodeURIComponent(n.distant.domaine)}/${encodeURIComponent(n.id)}`);
        else await api.del(`/fichiers/noeuds/${n.id}/partages?email=${encodeURIComponent(user.email)}`);
        charger();
      } catch (e) { echec(e); }
    }}><Icon name="close" size={15} /></button>
  );
  function actions(n) {
    const d = n.droit || droit;
    const proprio = vue !== 'partages' || false;
    const interrompu = n.type === 'fichier' && attente[n.id];
    // Un élément qui ne s'ouvre pas peut quand même être jeté : quelqu'un a pu le déposer exprès.
    if (n.illisible && vue === 'partages' && !dossier) return neplusVoir(n);
    if (n.illisible && vue !== 'corbeille') return peutJeter(n) && <button className="icon-btn" title={trd("Mettre à la corbeille")} onClick={() => jeter(n)}><Icon name="trash" size={15} /></button>;
    if (vue === 'corbeille') {
      return (
        <>
          <button className="icon-btn" onClick={() => restaurer(n)}>{trd("Restaurer")}</button>
          <button className="icon-btn" title={trd("Effacer définitivement")} onClick={() => effacer(n)}><Icon name="trash" size={15} /></button>
        </>
      );
    }
    return (
      <>
        {interrompu && <button className="icon-btn" title={trd("Abandonner cet envoi")} onClick={() => abandonner(n)}>{trd("Abandonner")}</button>}
        {apercuPossible(n).possible && <button className="icon-btn" title={trd("Aperçu")} onClick={() => setRegard(n.id)}><Icon name="eye" size={15} /></button>}
        {n.type === 'fichier' && n.versionId && <button className="icon-btn" title={trd("Télécharger")} onClick={() => telecharger(n)}><Icon name="download" size={15} /></button>}
        {n.type === 'fichier' && n.versionId && <button className="icon-btn" title={trd("Versions")} onClick={() => setModale({ type: 'versions', noeud: n })}><Icon name="history" size={15} /></button>}
        {n.type === 'fichier' && n.versionId && peut(d, 'ecriture') && <button className="icon-btn" title={trd("Remplacer par un autre fichier (nouvelle version)")} onClick={() => { aRemplacer.current = n; entreeVersion.current?.click(); }}><Icon name="upload" size={15} /></button>}
        {peut(d, 'ecriture') && <button className="icon-btn" title={trd("Renommer")} onClick={() => accordNonSigne(n) && setModale({ type: 'nom', noeud: n })}><Icon name="pen" size={15} /></button>}
        {proprio && peut(d, 'proprietaire') && <button className="icon-btn" title={trd("Partager")} onClick={() => setModale({ type: 'partage', noeud: n })}><Icon name="share" size={15} /></button>}
        {proprio && peut(d, 'proprietaire') && <button className="icon-btn" title={trd("Déplacer")} onClick={() => setModale({ type: 'deplacer', noeuds: [n] })}><Icon name="move" size={15} /></button>}
        {peutJeter(n) && <button className="icon-btn" title={trd("Mettre à la corbeille")} onClick={() => jeter(n)}><Icon name="trash" size={15} /></button>}
        {vue === 'partages' && !dossier && !cheminDe.get(n.id)?.length && neplusVoir(n)}
      </>
    );
  }

  function pastilles(n) {
    const interrompu = n.type === 'fichier' && attente[n.id];
    return (
      <>
        {n.partages > 0 && <span className="chip" title={trd("Partagé avec d'autres membres")}><Icon name="share" size={12} /> {trd("partagé")}</span>}
        {n.distant && <span className="chip" title={peut(n.droit, 'ecriture')
          ? trd("Cet élément reste sur le serveur {domaine} ; le vôtre le relaie, et vous pouvez le modifier.", { domaine: n.distant.domaine })
          : trd("Cet élément reste sur le serveur {domaine} ; le vôtre le relaie, en lecture seule.", { domaine: n.distant.domaine })}>{n.distant.domaine}</span>}
        {n.distant?.injoignable && <span className="chip fichiers-interrompu" title={trd("Son serveur ne répond pas pour l’instant : la dernière liste reçue est affichée.")}>{trd("serveur injoignable")}</span>}
        {interrompu && (
          <span className="chip fichiers-interrompu" title={trd("Redéposez ce même fichier ici pour reprendre l’envoi là où il s’est arrêté.")}>
            {trd("envoi interrompu · {v1} %", { v1: pourcent(interrompu.recu, interrompu.taille) })}
          </span>
        )}
      </>
    );
  }

  if (!privateKey) {
    return <div className="pane"><div className="empty">{trd("Vos fichiers sont chiffrés et la clé n’est pas disponible. Reconnectez-vous pour y accéder.")}</div></div>;
  }

  const enRegard = regard ? regardables.findIndex((n) => n.id === regard) : -1;

  return (
    <div
      className={`pane fichiers${survol ? ' survol' : ''}`}
      onDragOver={(e) => { if (ecriture && e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setSurvol(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setSurvol(false); }}
      onDrop={(e) => { e.preventDefault(); setSurvol(false); if (ecriture) envoyer(e.dataTransfer.files); }}
    >
      <div className="pane-head">
        <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="folder" size={18} /> {trd("Fichiers")}</h2>
        {ecriture && <button className="btn ghost" onClick={() => accordNonSigne() && setModale({ type: 'nom', noeud: null })}><Icon name="folder" size={16} /> {trd("Nouveau dossier")}</button>}
        {ecriture && <button className="btn" onClick={() => entree.current?.click()}><Icon name="upload" size={16} /> {trd("Envoyer des fichiers")}</button>}
        {vue === 'corbeille' && noeuds.length > 0 && <button className="btn ghost" onClick={vider}><Icon name="trash" size={16} /> {trd("Vider la corbeille")}</button>}
        <input ref={entreeVersion} type="file" hidden onChange={(e) => { remplacer(aRemplacer.current, e.target.files[0]); e.target.value = ''; }} />
        <input ref={entree} type="file" multiple hidden onChange={(e) => { envoyer(e.target.files); e.target.value = ''; }} />
      </div>

      {quota && <Jauge quota={quota} />}

      <div className="fichiers-onglets">
        {VUES.map((v) => <button key={v.id} className={`fichiers-onglet${vue === v.id ? ' actif' : ''}`} onClick={() => changerVue(v.id)}>{v.label}{v.id === 'corbeille' && quota?.jetesParAutres > 0 && <span className="badge" style={{ marginLeft: 6 }} title={trd("Mis à la corbeille par d’autres personnes. La corbeille s’efface toute seule au bout de {jours} jours.", { jours })}>{quota.jetesParAutres}</span>}</button>)}
        <span className="fichiers-note"><Icon name="lock" size={13} /> {trd("Chiffré sur cet appareil : le serveur ne voit ni les noms ni le contenu. La recherche se fait ici, sur l’appareil.")}</span>
      </div>

      {/* Une sélection en cours prend la place du chemin et du tri : la liste ne bouge pas. */}
      {choisis.length > 0 ? (
        <div className="fichiers-selection" role="toolbar" aria-label={trd("Actions sur la sélection")}>
          <span className="fichiers-selection-nombre">{trd("{v1} sélectionné(s)", { v1: choisis.length })}</span>
          {vue === 'corbeille' ? (
            <>
              <button className="btn ghost" onClick={restaurerSelection}>{trd("Restaurer")}</button>
              <button className="btn ghost" onClick={effacerSelection}><Icon name="trash" size={15} /> {trd("Effacer définitivement")}</button>
            </>
          ) : (
            <>
              {telechargeables.length > 0 && <button className="btn ghost" onClick={telechargerSelection}><Icon name="download" size={15} /> {telechargeables.length === choisis.length ? trd("Télécharger") : trd("Télécharger les {v1} fichiers", { v1: telechargeables.length })}</button>}
              {proprietaireDeTout && <button className="btn ghost" onClick={() => setModale({ type: 'deplacer', noeuds: choisis })}><Icon name="move" size={15} /> {trd("Déplacer")}</button>}
              {jetables && <button className="btn ghost" onClick={jeterSelection}><Icon name="trash" size={15} /> {trd("Mettre à la corbeille")}</button>}
            </>
          )}
          <button className="btn ghost" onClick={() => setSelection(new Set())}>{trd("Tout désélectionner")}</button>
        </div>
      ) : (
        <div className="fichiers-barre">
          {vue !== 'corbeille' ? (
            <div className="fichiers-chemin">
              <button onClick={() => setPile([])}>{vue === 'partages' ? trd("Partagés avec moi") : trd("Mes fichiers")}</button>
              {pile.map((d, i) => (
                <span key={d.id}> / <button onClick={() => setPile(pile.slice(0, i + 1))}>{d.nom}</button></span>
              ))}
              {droit === 'lecture' && dossier && <span className="chip" style={{ marginLeft: 8 }}>{trd("lecture seule")}</span>}
            </div>
          ) : <div className="fichiers-chemin">{trd("Les éléments de la corbeille sont effacés définitivement au bout de {jours} jours.", { jours })}</div>}
          <div className="fichiers-outils">
            <label className="fichiers-tri">
              {trd("<1>Trier</1>{el1}", { el1: <select value={pref.tri} onChange={(e) => changerPref({ tri: e.target.value })} aria-label={trd("Trier par")}>
                {TRIS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select> }, [<span />])}
            </label>
            {vue !== 'corbeille' && (
              <div className="fichiers-mode" role="group" aria-label={trd("Affichage")}>
                <button className={pref.mode === 'liste' ? 'actif' : ''} title={trd("Liste")} aria-pressed={pref.mode === 'liste'} onClick={() => changerPref({ mode: 'liste' })}><Icon name="list" size={16} /></button>
                <button className={pref.mode === 'grille' ? 'actif' : ''} title={trd("Grille avec aperçus")} aria-pressed={pref.mode === 'grille'} onClick={() => changerPref({ mode: 'grille' })}><Icon name="grid" size={16} /></button>
              </div>
            )}
          </div>
        </div>
      )}

      {recherche && (
        <div className="fichiers-info fichiers-recherche-etat">
          {!indexPret || indexPret.etat === 'encours'
            ? trd("Recherche dans tous vos fichiers, sur cet appareil…")
            : indexPret.etat === 'erreur'
              ? trd("La recherche n’a pas pu parcourir vos fichiers.")
              : <>
                {trd("{v1} résultat(s) pour « {v2} » dans {v3}.", { v1: affiches.length, v2: query.trim(), v3: vue === 'partages' ? trd("Partagés avec moi") : trd("Mes fichiers") })}
                {!indexPret.complet && <> {trd("Seuls les {v1} premiers éléments ont été parcourus.", { v1: MAX_ELEMENTS.toLocaleString(locale()) })}</>}
                {indexPret.erreurs > 0 && <> {trd("{v1} dossier(s) n’ont pas pu être ouverts.", { v1: indexPret.erreurs })}</>}
              </>}
          <button type="button" className="icon-btn" onClick={() => setQuery('')}>{trd("Effacer la recherche")}</button>
        </div>
      )}
      {info && <div className={`fichiers-info${info.erreur ? ' erreur' : ''}`} onClick={() => setInfo(null)}>{info.texte}</div>}
      {Object.entries(transferts).map(([cle, t]) => (
        <div key={cle} className="fichiers-info fichiers-progres">
          <span>{t.texte}{t.total ? ` : ${pourcent(t.fait, t.total)} %` : '…'}</span>
          <progress max={t.total || 1} value={t.total ? t.fait : 0} />
        </div>
      ))}

      {!chargement && affiches.length === 0 && !(recherche && (!indexPret || indexPret.etat === 'encours')) && (
        <div className="empty fichiers-vide">
          <Icon name={vue === 'corbeille' ? 'trash' : 'folder'} size={36} />
          <div>{vue === 'corbeille' ? trd("La corbeille est vide.") : vue === 'partages' && !dossier ? trd("Personne ne vous a encore partagé de fichier.") : q ? trd("Aucun élément ne correspond.") : ecriture ? trd("Aucun fichier ici. Glissez-en un, ou utilisez « Envoyer des fichiers ».") : trd("Ce dossier est vide.")}</div>
        </div>
      )}

      {affiches.length > 0 && !grille && (
        <table className="fichiers-liste">
          <thead><tr><th className="fichiers-coche"><input type="checkbox" checked={toutChoisi} aria-label={trd("Tout sélectionner")}
            ref={(el) => { if (el) el.indeterminate = choisis.length > 0 && !toutChoisi; }} onChange={toutBasculer} /></th><th>{trd("Nom")}</th><th>{trd("Taille")}</th><th>{vue === 'corbeille' ? trd("Jeté le") : trd("Modifié")}</th><th /></tr></thead>
          <tbody>
            {affiches.map((n) => (
              <tr key={n.id} className={`${n.illisible ? 'illisible' : ''}${selection.has(n.id) ? ' choisi' : ''}`} onDoubleClick={() => ouvrir(n)}>
                <td className="fichiers-coche">{!n.illisible && <input type="checkbox" checked={selection.has(n.id)} aria-label={trd("Sélectionner {nom}", { nom: n.nom })}
                  onChange={() => {}} onClick={(e) => basculer(n, e)} />}</td>
                <td>
                  <button className="fichiers-nom" disabled={n.illisible || vue === 'corbeille'} onClick={() => ouvrir(n)}>
                    <Pastille n={n} />
                    <span>{n.nom}</span>
                  </button>
                  {pastilles(n)}
                  {n.proprietaire && <span className="fichiers-de">{trd("de {v1}{v2}", { v1: n.proprietaire.nom || n.proprietaire.email, v2: n.droit === 'lecture' ? ' · lecture seule' : '' })}</span>}
                  {n.bloque && <span className="fichiers-de">{n.bloque}</span>}
                  {n.nonSigne && !dossier && <span className="chip" title={trd("Rien ne prouve que la clé de ce partage vient de son propriétaire : son application ou son serveur est plus ancien.")}>{trd("non signé")}</span>}
                  {n.jetePar && <span className="fichiers-de">{trd("jeté par {v1}", { v1: n.jetePar.nom ? `${n.jetePar.nom} (${n.jetePar.email})` : n.jetePar.email || trd("une personne partie") })}</span>}
                  {resultats && <Emplacement chemin={cheminDe.get(n.id) || []} racine={vue === 'partages' ? trd("Partagés avec moi") : trd("Mes fichiers")} aller={allerA} />}
                </td>
                <td className="num">{n.type === 'fichier' ? taille(n.taille) : ''}</td>
                <td className="num">{date(vue === 'corbeille' ? n.corbeilleLe : n.majLe)}</td>
                <td className="actions">{actions(n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {affiches.length > 0 && grille && (
        <div className="fichiers-grille">
          {affiches.map((n) => (
            <Carte key={n.id} n={n} ouvrir={() => ouvrir(n)} actions={actions(n)} pastilles={pastilles(n)}
              choisi={selection.has(n.id)} basculer={(e) => basculer(n, e)} enSelection={choisis.length > 0}
              emplacement={resultats && <Emplacement chemin={cheminDe.get(n.id) || []} racine={vue === 'partages' ? trd("Partagés avec moi") : trd("Mes fichiers")} aller={allerA} />} />
          ))}
        </div>
      )}

      {enRegard >= 0 && (
        <Apercu
          liste={regardables} index={enRegard}
          aller={(i) => setRegard(regardables[i]?.id || null)}
          fermer={() => setRegard(null)}
          telecharger={telecharger}
        />
      )}

      {modale?.type === 'nom' && (
        <ModaleNom noeud={modale.noeud} fermer={() => setModale(null)} valider={async (nom) => {
          if (modale.noeud) {
            try { await renommer(modale.noeud, nom); } catch (e) {
              if (e.data?.code !== 'conflit_nom') throw e;
              dire(trd("Quelqu’un a renommé cet élément entre-temps : son nom actuel est affiché."), true);
            }
          } else await creerDossier(nom, { dossier, moi });
          setModale(null); charger();
        }} />
      )}
      {modale?.type === 'partage' && <ModalePartage noeud={modale.noeud} fermer={() => { setModale(null); charger(); }} />}
      {modale?.type === 'versions' && <ModaleVersions noeud={modale.noeud} droit={modale.noeud.droit || droit} telecharger={telecharger} fermer={() => { setModale(null); charger(); }} />}
      {modale?.type === 'deplacer' && (
        <ModaleDeplacer noeuds={modale.noeuds} privateKey={privateKey} fermer={() => setModale(null)} valider={async (destination) => {
          const liste = modale.noeuds;
          setModale(null);
          if (liste.length === 1) {
            try { await deplacer(liste[0], destination, moi); dire(trd("« {nom} » est déplacé.", { nom: liste[0].nom })); } catch (e) { echec(e); }
            charger();
          } else enLot(liste, (n) => deplacer(n, destination, moi), trd("Déplacement"), trd("déplacé(s)"));
        }} />
      )}
    </div>
  );
}

// Où se trouve un résultat de recherche : un clic ouvre son dossier.
function Emplacement({ chemin, racine, aller }) {
  const texte = [racine, ...chemin.map((d) => d.nom)].join(' / ');
  return (
    <span className="fichiers-de fichiers-emplacement">
      {trd("dans {el1}", { el1: <button type="button" className="fichiers-lien" title={trd("Ouvrir ce dossier")} aria-label={trd("Ouvrir {v1}", { v1: texte })} onClick={(e) => { e.stopPropagation(); aller(chemin); }}>{texte}</button> })}
    </span>
  );
}

// La place utilisée, en barre : la sienne, et celle de l'organisation s'il y en a une.
function Jauge({ quota }) {
  const ligne = (utilise, limite, libelle, titre) => {
    const p = limite ? Math.min(100, (100 * utilise) / limite) : 0;
    return (
      <div className="fichiers-jauge" title={titre}>
        <div className="fichiers-jauge-texte">{trd("<1>{libelle}</1><2>{v2} sur {v3}</2>", { libelle, v2: taille(utilise), v3: taille(limite) }, [<span />, <span />])}</div>
        <div className={`fichiers-jauge-barre${p >= 90 ? ' haute' : ''}`}><i style={{ width: `${p}%` }} /></div>
      </div>
    );
  };
  return (
    <div className="fichiers-jauges">
      {ligne(quota.utilise, quota.limite, trd("Votre espace"))}
      {quota.organisation && ligne(quota.organisation.utilise, quota.organisation.limite, quota.organisation.nom || trd("Organisation"),
        trd("Place commune à tous les membres de votre organisation, en plus de votre propre quota"))}
    </div>
  );
}

// La petite icône d'une ligne de la liste : la miniature si le fichier en a une.
function Pastille({ n }) {
  const famille = familleDe(n);
  if (n.apercu) return <img className="fichiers-pastille" src={n.apercu} alt="" />;
  return <span className={`fichiers-icone f-${famille}`}><Icon name={ICONE_FAMILLE[famille]} size={16} /></span>;
}

// Une carte de la grille. Une image sans miniature (envoyée avant les aperçus) en reçoit une
// fabriquée sur l'appareil quand la carte devient visible, gardée en mémoire seulement.
function Carte({ n, ouvrir, actions, pastilles, choisi = false, basculer, enSelection = false, emplacement = null }) {
  const famille = familleDe(n);
  const [tardive, setTardive] = useState(() => (n.versionId ? miniatureConnue(n) : null));
  const boite = useRef(null);
  const image = n.apercu || tardive;
  useEffect(() => {
    if (image || famille !== 'image' || n.illisible || !n.versionId || !(Number(n.taille) <= PLAFOND_MINIATURE_TARDIVE)) return undefined;
    if (!apercuPossible(n).possible || typeof IntersectionObserver !== 'function') return undefined;
    const obs = new IntersectionObserver((entrees) => {
      if (!entrees.some((e) => e.isIntersecting)) return;
      obs.disconnect();
      demanderMiniature(n, (x) => lireContenu(x), setTardive);
    }, { rootMargin: '200px' });
    if (boite.current) obs.observe(boite.current);
    return () => obs.disconnect();
  }, [n.id, n.versionId]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div ref={boite} className={`fichiers-carte${n.illisible ? ' illisible' : ''}${choisi ? ' choisie' : ''}${enSelection ? ' en-selection' : ''}`}>
      {!n.illisible && basculer && (
        <input type="checkbox" className="fichiers-carte-coche" checked={choisi} aria-label={trd("Sélectionner {nom}", { nom: n.nom })}
          onChange={() => {}} onClick={(e) => { e.stopPropagation(); basculer(e); }} />
      )}
      <button className="fichiers-carte-vue" onClick={ouvrir} disabled={n.illisible} title={n.nom}>
        {image
          ? <img src={image} alt="" loading="lazy" />
          : (
            <span className={`fichiers-carte-icone f-${famille}`}>
              <Icon name={ICONE_FAMILLE[famille]} size={34} />
              {famille !== 'dossier' && etiquetteDe(n) && <b>{etiquetteDe(n)}</b>}
            </span>
          )}
      </button>
      <div className="fichiers-carte-pied">
        <button className="fichiers-carte-nom" onClick={ouvrir} disabled={n.illisible} title={n.nom}>{n.nom}</button>
        <div className="fichiers-carte-meta">
          {n.type === 'fichier' ? taille(n.taille) : trd("Dossier")}
          {n.proprietaire && <> {trd("· de {v1}", { v1: n.proprietaire.nom || n.proprietaire.email })}</>}
        </div>
        <div className="fichiers-carte-pastilles">{pastilles}</div>
        {emplacement}
      </div>
      {actions && <div className="fichiers-carte-actions">{actions}</div>}
    </div>
  );
}

// L'aperçu : le fichier est déchiffré en mémoire et montré ici, sans passer par le disque.
// Les flèches passent au fichier voisin, Échap ferme.
/**
 * Le contenu d'un aperçu : déchiffré en mémoire puis montré (image, vidéo, son, PDF, texte).
 * `lire(n, { surProgres })` rend le Blob en clair : le contenu de l'espace Fichiers par défaut,
 * celui d'un lien de partage sur la page publique (components/LiensFichiers.jsx).
 */
export function CorpsApercu({ n, lire = (x, o) => lireContenu(x, o), telecharger, autoPlay = true }) {
  const possible = apercuPossible(n);
  const [etat, setEtat] = useState({ fait: 0, total: 0 });
  const [contenu, setContenu] = useState(null); // { url, texte } une fois déchiffré
  const [erreur, setErreur] = useState('');

  useEffect(() => {
    setContenu(null); setErreur(''); setEtat({ fait: 0, total: 0 });
    if (!possible.possible) return undefined;
    let fini = false; let url = null;
    (async () => {
      try {
        const brut = await lire(n, { surProgres: (fait, total) => { if (!fini) setEtat({ fait, total }); } });
        if (fini) return;
        if (possible.famille === 'texte') {
          setContenu({ pour: n.id, texte: await brut.text() });
          return;
        }
        // Le type du conteneur est FIXÉ ici selon ce qu'on affiche, jamais repris tel quel des
        // métadonnées : un fichier dont le type annoncé mentirait ne sera pas interprété comme
        // une page web dans le cadre du PDF.
        const type = possible.famille === 'pdf' ? 'application/pdf'
          : (n.mime || '').startsWith(`${possible.famille}/`) ? n.mime : '';
        url = URL.createObjectURL(new Blob([brut], type ? { type } : {}));
        setContenu({ pour: n.id, url });
      } catch (e) { if (!fini) setErreur(e?.message || trd("Aperçu impossible")); }
    })();
    // Révoquée un peu après : l'élément audio ou vidéo du fichier précédent est encore affiché
    // le temps du rendu suivant, et il relirait une adresse déjà morte.
    return () => { fini = true; if (url) { const u = url; setTimeout(() => URL.revokeObjectURL(u), 1500); } };
  }, [n.id, n.versionId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!possible.possible) {
    return (
      <div className="apercu-rien">
        <Icon name={ICONE_FAMILLE[possible.famille] || 'file'} size={56} />
        <p>{possible.raison === 'taille'
          ? trd("Ce fichier est trop gros pour un aperçu (au-delà de {v1}) : téléchargez-le pour l’ouvrir.", { v1: taille(possible.plafond) })
          : possible.raison === 'format'
            ? trd("Ce format d’image ne s’affiche pas dans le navigateur : téléchargez-le pour l’ouvrir.")
            : trd("Pas d’aperçu pour ce type de fichier : téléchargez-le pour l’ouvrir.")}</p>
        {telecharger && <button className="btn" onClick={() => telecharger(n)}><Icon name="download" size={16} /> {trd("Télécharger")}</button>}
      </div>
    );
  }
  if (erreur) return <div className="apercu-rien"><Icon name="alert" size={40} /><p>{erreur}</p></div>;
  if (!contenu || contenu.pour !== n.id) {
    return (
      <div className="apercu-rien">
        <span>{trd("Déchiffrement{v1}", { v1: etat.total ? ` : ${pourcent(etat.fait, etat.total)} %` : '…' })}</span>
        <progress max={etat.total || 1} value={etat.total ? etat.fait : 0} />
      </div>
    );
  }
  if (possible.famille === 'image') return <img className="apercu-media" src={contenu.url} alt={n.nom} />;
  if (possible.famille === 'video') return <video className="apercu-media" src={contenu.url} controls autoPlay={autoPlay} playsInline />;
  if (possible.famille === 'audio') return <div className="apercu-rien"><Icon name="music" size={56} /><audio src={contenu.url} controls autoPlay={autoPlay} /></div>;
  if (possible.famille === 'pdf') return <iframe className="apercu-pdf" src={contenu.url} title={n.nom} />;
  return <pre className="apercu-texte">{contenu.texte}</pre>;
}

export function Apercu({ liste, index, aller, fermer, telecharger, lire }) {
  const n = liste[index];
  const possible = apercuPossible(n);

  useEffect(() => {
    const touche = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); fermer(); }
      else if (e.key === 'ArrowRight' && index < liste.length - 1) { e.preventDefault(); aller(index + 1); }
      else if (e.key === 'ArrowLeft' && index > 0) { e.preventDefault(); aller(index - 1); }
    };
    window.addEventListener('keydown', touche);
    return () => window.removeEventListener('keydown', touche);
  }, [index, liste.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const corps = <CorpsApercu key={n.id} n={n} lire={lire} telecharger={telecharger} />;

  // Rendu sous <body> : le panneau des modules crée son propre repère (flou d'arrière-plan),
  // et une fenêtre « fixe » rendue dedans n'en couvrirait que la surface.
  return createPortal(
    <div className="modal-back apercu-fond" onMouseDown={(e) => { if (e.target === e.currentTarget) fermer(); }}>
      <div className="apercu" role="dialog" aria-label={trd("Aperçu de {nom}", { nom: n.nom })}>
        <div className="apercu-tete">
          <div className="apercu-titre">
            {trd("<1>{nom}</1><2>{v2} · {v3}{v4} · {v5} sur {length}</2>", { nom: n.nom, v2: NOM_FAMILLE[possible.famille] || trd("Fichier"), v3: taille(n.taille), v4: n.majLe ? ` · ${date(n.majLe)}` : '', v5: index + 1, length: liste.length }, [<b title={n.nom} />, <span />])}
          </div>
          <button className="icon-btn" title={trd("Télécharger")} onClick={() => telecharger(n)}><Icon name="download" size={17} /></button>
          <button className="icon-btn" title={trd("Fermer (Échap)")} onClick={fermer}><Icon name="close" size={17} /></button>
        </div>
        <div className="apercu-corps">
          {index > 0 && <button className="apercu-nav gauche" title={trd("Précédent (←)")} onClick={() => aller(index - 1)}><Icon name="chevronLeft" size={22} /></button>}
          {corps}
          {index < liste.length - 1 && <button className="apercu-nav droite" title={trd("Suivant (→)")} onClick={() => aller(index + 1)}><Icon name="chevronRight" size={22} /></button>}
        </div>
        <div className="apercu-pied"><Icon name="lock" size={12} /> {trd("Déchiffré sur cet appareil, en mémoire : rien n’est enregistré sur le disque.")}</div>
      </div>
    </div>,
    document.body,
  );
}

function Modale({ titre, fermer, children, pied }) {
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) fermer(); }}>
      <div className="modal fichiers-modale">
        <h3>{titre}</h3>
        {children}
        <div className="modal-foot">{pied}</div>
      </div>
    </div>
  );
}

function ModaleNom({ noeud, fermer, valider }) {
  const [nom, setNom] = useState(noeud?.nom || '');
  const [erreur, setErreur] = useState('');
  const [occupe, setOccupe] = useState(false);
  async function ok(e) {
    e.preventDefault();
    const propre = nom.trim();
    if (!propre) return;
    setOccupe(true);
    try { await valider(propre); } catch (err) { setErreur(err.message); setOccupe(false); }
  }
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) fermer(); }}>
      <form className="modal" onSubmit={ok}>
        <h3>{noeud ? trd("Renommer") : trd("Nouveau dossier")}</h3>
        <div className="field"><label>{trd("Nom")}</label><input value={nom} onChange={(e) => setNom(e.target.value)} autoFocus maxLength={255} /></div>
        {erreur && <div className="fichiers-info erreur">{erreur}</div>}
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={fermer}>{trd("Annuler")}</button>
          <button className="btn" disabled={occupe}>{noeud ? trd("Renommer") : trd("Créer")}</button>
        </div>
      </form>
    </div>
  );
}

const confirmer = (texte) => window.confirm(`${texte}\n\nPartager ?`);

function ModalePartage({ noeud, fermer }) {
  const { signIdentity: identite } = useAuth();
  const [liste, setListe] = useState([]);
  const [email, setEmail] = useState('');
  const [droit, setDroit] = useState('lecture');
  const [erreur, setErreur] = useState('');
  const [occupe, setOccupe] = useState(false);
  const charger = () => api.get(`/fichiers/noeuds/${noeud.id}/partages`).then((r) => { setListe(r.partages); signer(r.partages); }).catch((e) => setErreur(e.message));
  // Les partages faits avant la signature la reçoivent ici, sans rien demander.
  async function signer(partages) {
    const sans = partages.filter((p) => p.signe === false);
    const signature = sans.length ? await signerPartage(noeud, identite) : null;
    if (signature) for (const p of sans) await api.patch(`/fichiers/noeuds/${noeud.id}/partages`, { email: p.email, signature }).catch(() => {});
  }
  useEffect(() => { charger(); /* eslint-disable-next-line */ }, []);
  async function ajouter(e) {
    e.preventDefault();
    if (!email.trim()) return;
    setOccupe(true); setErreur('');
    try { await partager(noeud, email, droit, { confirmer, identite }); setEmail(''); charger(); } catch (err) { setErreur(err.message); }
    setOccupe(false);
  }
  async function retirer(p) {
    try { await api.del(`/fichiers/noeuds/${noeud.id}/partages?email=${encodeURIComponent(p.email)}`); charger(); } catch (err) { setErreur(err.message); }
  }
  async function changer(p, d) {
    setErreur('');
    try { await partager(noeud, p.email, d, { confirmer, identite }); charger(); } catch (err) { setErreur(err.message); }
  }
  return (
    <Modale titre={trd("Partager « {nom} »", { nom: noeud.nom })} fermer={fermer} pied={<button className="btn" onClick={fermer}>{trd("Terminé")}</button>}>
      <p className="fichiers-aide">
        {trd("Avec un membre de ce serveur, ou d’un autre serveur Crymios. La clé {v1} est chiffrée pour lui sur cet appareil{v2}", { v1: noeud.type === 'dossier' ? trd("du dossier") : trd("du fichier"), v2: noeud.type === 'dossier' ? trd(". Il voit tout ce que le dossier contient, y compris ce que vous y ajouterez.") : '.' })}
      </p>
      <form onSubmit={ajouter} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <input style={{ flex: 1 }} placeholder={trd("adresse du membre")} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
        <select value={droit} onChange={(e) => setDroit(e.target.value)}>
          <option value="lecture">{trd("Lecture")}</option>
          <option value="ecriture">{trd("Modification")}</option>
        </select>
        <button className="btn" disabled={occupe}>{trd("Partager")}</button>
      </form>
      {erreur && <div className="fichiers-info erreur">{erreur}</div>}
      {liste.length === 0 && <div className="fichiers-aide">{trd("Pas encore partagé.")}</div>}
      {liste.map((p) => (
        <div key={p.email} className="fichiers-partage">
          <span style={{ flex: 1 }}>{p.nom || p.email}<span className="fichiers-de">{p.nom ? p.email : ''}</span></span>
          {p.distant && <span className="chip" title={trd("Membre du serveur {distant}", { distant: p.distant })}>{p.distant}</span>}
          <select value={p.droit} onChange={(e) => changer(p, e.target.value)}>
            <option value="lecture">{trd("Lecture")}</option>
            <option value="ecriture">{trd("Modification")}</option>
          </select>
          <button className="icon-btn" onClick={() => retirer(p)}>{trd("Retirer")}</button>
        </div>
      ))}
      <p className="fichiers-aide">
        {trd("Retirer un partage coupe l’accès par le serveur. Ce que la personne a déjà téléchargé reste chez elle.")}
      </p>
      <LiensDePartage noeud={noeud} />
    </Modale>
  );
}

// Un lien à envoyer par courriel ou par message, à quelqu'un qui a un compte ou non, sur ce
// serveur ou ailleurs. La clé est dans l'adresse (après #) : le serveur ne la garde pas, d'où
// une adresse qu'on ne peut copier qu'à sa création.
export const DUREES_LIEN = [
  { valeur: 1, label: trd("1 jour") }, { valeur: 7, label: trd("7 jours") }, { valeur: 30, label: trd("30 jours") }, { valeur: '', label: trd("Sans limite") },
];
export function dateLien(sql) { return sql ? date(sql) : ''; }
export function texteTelechargements(n) {
  if (n == null) return trd("téléchargements non comptés (lien plus ancien que le compteur)");
  if (n === 0) return trd("jamais téléchargé");
  return trd("téléchargé {n} fois", { n });
}

function LiensDePartage({ noeud }) {
  const [liens, setLiens] = useState([]);
  const [duree, setDuree] = useState(7);
  const [motDePasse, setMotDePasse] = useState('');
  const [nouveau, setNouveau] = useState(null);
  const [msg, setMsg] = useState('');
  const [occupe, setOccupe] = useState(false);
  const charger = () => listerLiens(noeud).then(setLiens).catch((e) => setMsg(e.message));
  useEffect(() => { charger(); /* eslint-disable-next-line */ }, []);
  async function creer() {
    setOccupe(true); setMsg('');
    try {
      const l = await creerLien(noeud, { expireJours: duree === '' ? null : Number(duree), motDePasse });
      setNouveau(l); setMotDePasse(''); charger();
      navigator.clipboard?.writeText(l.adresse).then(() => setMsg(trd("Lien copié.")), () => {});
    } catch (e) { setMsg(e.message); }
    setOccupe(false);
  }
  async function retirer(l) {
    try { await retirerLien(l.id); if (nouveau?.id === l.id) setNouveau(null); charger(); } catch (e) { setMsg(e.message); }
  }
  return (
    <div className="fichiers-liens">
      <h4><Icon name="link" size={15} /> {trd("Lien de partage")}</h4>
      <p className="fichiers-aide">
        {trd("Pour quelqu’un qui n’est pas membre de ce serveur, ou pour l’envoyer dans un courriel ou un message. Qui a le lien {v1}, sans compte.{v2}Avec un mot de passe, le lien seul n’ouvre rien : donnez-le par un autre moyen. Après dix erreurs, le serveur bloque le lien un quart d’heure.", { v1: noeud.type === 'dossier' ? trd("voit tout ce que le dossier contient") : trd("lit ce fichier"), v2: ' ' })}
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <select value={duree} onChange={(e) => setDuree(e.target.value)} aria-label={trd("Validité du lien")}>
          {DUREES_LIEN.map((d) => <option key={d.label} value={d.valeur}>{d.label}</option>)}
        </select>
        <input type="password" className="fichiers-mdp-champ" value={motDePasse} onChange={(e) => setMotDePasse(e.target.value)}
          placeholder={trd("Mot de passe (facultatif)")} aria-label={trd("Mot de passe du lien")} autoComplete="new-password" />
        <button className="btn ghost" onClick={creer} disabled={occupe}>{trd("Créer un lien")}</button>
      </div>
      {nouveau && (
        <div className="fichiers-lien-neuf">
          <input readOnly value={nouveau.adresse} onFocus={(e) => e.target.select()} aria-label={trd("Adresse du lien")} />
          <button className="btn" onClick={() => navigator.clipboard?.writeText(nouveau.adresse).then(() => setMsg(trd("Lien copié.")), () => setMsg(trd("Copie impossible : sélectionnez l’adresse.")))}>{trd("Copier")}</button>
          <div className="fichiers-aide">{trd("Copiez-le maintenant : la clé qu’il contient n’est gardée nulle part ailleurs.")}</div>
        </div>
      )}
      {msg && <div className="fichiers-aide">{msg}</div>}
      {liens.map((l) => (
        <div key={l.id} className="fichiers-partage">
          {l.protege && <Icon name="lock" size={14} />}
          <span style={{ flex: 1 }}>
            {trd("Lien créé le {v1}<1>{v2}</1>", { v1: dateLien(l.creeLe), v2: l.expireLe ? trd("expire le {v1}", { v1: dateLien(l.expireLe) }) : trd("sans limite") }, [<span className="fichiers-de" />])}
            {l.protege && <span className="fichiers-de">{trd("protégé par un mot de passe")}</span>}
            <span className="fichiers-de">{texteTelechargements(l.telechargements)}</span>
          </span>
          <button className="icon-btn" onClick={() => retirer(l)}>{trd("Retirer")}</button>
        </div>
      ))}
    </div>
  );
}

function ModaleVersions({ noeud, droit, telecharger, fermer }) {
  const [versions, setVersions] = useState([]);
  const [max, setMax] = useState(0);
  const [erreur, setErreur] = useState('');
  const charger = () => api.get(`${cheminNoeud(noeud)}/versions`).then((r) => { setVersions(r.versions); setMax(r.max); }).catch((e) => setErreur(e.message));
  useEffect(() => { charger(); /* eslint-disable-next-line */ }, []);
  async function restaurer(v) {
    try { await api.post(`${cheminNoeud(noeud)}/versions/${v.id}/restaurer`, {}); charger(); } catch (e) { setErreur(e.message); }
  }
  return (
    <Modale titre={trd("Versions de « {nom} »", { nom: noeud.nom })} fermer={fermer} pied={<button className="btn" onClick={fermer}>{trd("Fermer")}</button>}>
      <p className="fichiers-aide">{trd("Chaque envoi crée une version. Les {max} plus récentes sont gardées.", { max })}</p>
      {erreur && <div className="fichiers-info erreur">{erreur}</div>}
      {versions.map((v) => (
        <div key={v.id} className="fichiers-partage">
          <span style={{ flex: 1 }}>
            {date(v.creeLe)} · {taille(v.taille)}{v.auteur ? ` · ${v.auteur.nom && v.auteur.email ? `${v.auteur.nom} (${v.auteur.email})` : v.auteur.nom || v.auteur.email}` : ''}
            {v.courante && <span className="chip" style={{ marginLeft: 6 }}>{trd("actuelle")}</span>}
          </span>
          <button className="icon-btn" title={trd("Télécharger cette version")} onClick={() => telecharger(noeud, v.id)}><Icon name="download" size={15} /></button>
          {!v.courante && peut(droit, 'ecriture') && <button className="icon-btn" onClick={() => restaurer(v)}>{trd("Restaurer")}</button>}
        </div>
      ))}
    </Modale>
  );
}

// Choisir un dossier de destination parmi les siens (le nœud déplacé et son contenu exclus).
function ModaleDeplacer({ noeuds, privateKey, fermer, valider }) {
  const ids = new Set(noeuds.map((n) => n.id));
  const [pile, setPile] = useState([]);
  const [dossiers, setDossiers] = useState([]);
  const [erreur, setErreur] = useState('');
  const ici = pile[pile.length - 1] || null;
  useEffect(() => {
    (async () => {
      try {
        const r = await api.get(ici ? `/fichiers?dossier=${encodeURIComponent(ici.id)}` : '/fichiers');
        const ouverts = await ouvrirNoeuds(r.noeuds.filter((n) => n.type === 'dossier' && !ids.has(n.id)), ici ? { cleDossier: ici.cleBrute } : { privateKey });
        setDossiers(trier(ouverts.filter((n) => !n.illisible)));
      } catch (e) { setErreur(e.message); }
    })();
  }, [pile]); // eslint-disable-line react-hooks/exhaustive-deps
  const memePlace = noeuds.every((n) => (ici?.id || null) === (n.parent || null));
  return (
    <Modale titre={noeuds.length === 1 ? trd("Déplacer « {nom} »", { nom: noeuds[0].nom }) : trd("Déplacer {v1} éléments", { v1: noeuds.length })} fermer={fermer} pied={(
      <>
        <button className="btn ghost" onClick={fermer}>{trd("Annuler")}</button>
        <button className="btn" disabled={memePlace} onClick={() => valider(ici).catch((e) => setErreur(e.message))}>{trd("Déplacer ici")}</button>
      </>
    )}>
      <div className="fichiers-chemin">
        <button onClick={() => setPile([])}>{trd("Mes fichiers")}</button>
        {pile.map((d, i) => <span key={d.id}> / <button onClick={() => setPile(pile.slice(0, i + 1))}>{d.nom}</button></span>)}
      </div>
      {erreur && <div className="fichiers-info erreur">{erreur}</div>}
      <div className="fichiers-choix">
        {dossiers.length === 0 && <div className="fichiers-aide">{trd("Aucun sous-dossier.")}</div>}
        {dossiers.map((d) => (
          <button key={d.id} className="fichiers-nom" onClick={() => setPile([...pile, d])}><Icon name="folder" size={16} /> <span>{d.nom}</span></button>
        ))}
      </div>
    </Modale>
  );
}
