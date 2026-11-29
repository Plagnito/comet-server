// Remise directe (docs/remise-directe.md) : réglage, relève automatique de l'app de bureau,
// et lecture de la copie locale pour la boîte de réception.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { relever, lireCourrierLocal, pontLocal } from '../courrier-local.js';
import Icon from './Icon.jsx';

const RELANCE_MS = 2 * 60_000; // filet : la relève suit surtout l'arrivée du courrier
const EVT_ETAT = 'crymios:remise-directe';

// L'état du compte (option, appareils), partagé entre les réglages et la relève.
let etatPromis = null;
function chargerEtat(forcer = false) {
  if (forcer || !etatPromis) etatPromis = api.get('/appareils').catch(() => null);
  return etatPromis;
}
const annoncerEtat = () => { etatPromis = null; window.dispatchEvent(new CustomEvent(EVT_ETAT)); };

function useEtat() {
  const [etat, setEtat] = useState(null);
  useEffect(() => {
    let vivant = true;
    const maj = (forcer) => chargerEtat(forcer).then((e) => { if (vivant) setEtat(e); });
    maj(false);
    const h = () => maj(true);
    window.addEventListener(EVT_ETAT, h);
    return () => { vivant = false; window.removeEventListener(EVT_ETAT, h); };
  }, []);
  return etat;
}

// Un seul passage à la fois dans toute l'app (réglages + relève automatique).
let passageEnCours = null;
function lancerReleve(opts) {
  if (!passageEnCours) passageEnCours = relever(opts).finally(() => { passageEnCours = null; });
  return passageEnCours;
}

/**
 * La copie locale du compte, relue à chaque changement. Vide hors de l'app de bureau :
 * un navigateur ne garde rien, c'est voulu (voir la section des réglages).
 */
export function useCourrierLocal() {
  const { privateKey, user } = useAuth();
  const [elements, setElements] = useState([]);
  const recharger = useCallback(() => {
    if (!pontLocal() || !privateKey || !user?.email) { setElements([]); return; }
    lireCourrierLocal({ email: user.email, privateKey }).then(setElements).catch(() => setElements([]));
  }, [privateKey, user?.email]);
  useEffect(() => {
    recharger();
    window.addEventListener('crymios:courrier-local', recharger);
    return () => window.removeEventListener('crymios:courrier-local', recharger);
  }, [recharger]);
  return elements;
}

/**
 * Relève automatique, montée dans la boîte de réception de l'app de bureau. Elle tourne à
 * l'ouverture, à chaque nouveau courrier (`declencheur` change) et toutes les deux minutes,
 * seulement si la remise directe est active. Elle ne se montre qu'en cas d'erreur : garder
 * le courrier est le cas normal, pas un événement.
 */
export function ReleveAuto({ declencheur }) {
  const { privateKey, user } = useAuth();
  const etat = useEtat();
  const [erreur, setErreur] = useState('');
  const actif = !!pontLocal() && !!etat?.remiseDirecte && !!privateKey && !!user?.publicKey;

  useEffect(() => {
    if (!actif) return undefined;
    let vivant = true;
    const passer = () => lancerReleve({ email: user.email, publicKey: user.publicKey, privateKey })
      .then((b) => { if (vivant) setErreur(b.erreur || ''); })
      .catch((e) => { if (vivant) setErreur(e.message || String(e)); });
    passer();
    const t = setInterval(passer, RELANCE_MS);
    return () => { vivant = false; clearInterval(t); };
  }, [actif, declencheur, privateKey, user?.email, user?.publicKey]);

  if (!erreur) return null;
  return (
    <div className="encart-etat alerte" role="status" style={{ margin: '8px 12px' }}>
      <Icon name="alert" size={16} />
      <div style={{ flex: 1 }}>{erreur}</div>
      <button className="btn ghost" onClick={() => setErreur('')} aria-label="Fermer"><Icon name="close" size={14} /></button>
    </div>
  );
}

const jour = (s) => {
  const d = new Date(String(s || '').replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
};
const PLATEFORMES = { bureau: 'Ordinateur', box: 'Box maison', android: 'Téléphone' };

/** Section des Paramètres → Confidentialité. */
export default function RemiseDirecte() {
  const { privateKey, user } = useAuth();
  const etat = useEtat();
  const [ici, setIci] = useState(null); // identité de cet appareil (app de bureau)
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const bureau = !!pontLocal();

  useEffect(() => { if (bureau) pontLocal().identite().then(setIci).catch(() => setIci(null)); }, [bureau]);

  const actif = !!etat?.remiseDirecte;
  const appareils = etat?.appareils || [];
  const gardiens = appareils.filter((a) => a.plateforme === 'bureau' || a.plateforme === 'box');
  const ceDispositif = ici && appareils.find((a) => a.cle === ici.cle);

  async function activer() {
    if (!window.confirm(
      'Le serveur effacera chaque nouveau message dès que vos appareils qui gardent le courrier (ce PC, votre box) l’auront copié.\n\n'
      + 'Ces messages ne seront plus visibles dans le navigateur ni sur le téléphone, et ils n’existeront plus que sur ces appareils : '
      + 'perdre ou réinstaller ce PC sans copie de son dossier, c’est les perdre.\n\nLe courrier déjà reçu n’est pas touché. Activer ?',
    )) return;
    setBusy(true); setMsg('');
    try {
      // L'appareil d'abord : activer l'option sans appareil enregistré ne garderait rien.
      await api.post('/appareils', { cle: ici.cle, nom: ici.nom, plateforme: 'bureau' });
      await api.post('/appareils/remise-directe', { actif: true });
      annoncerEtat();
      if (privateKey && user?.publicKey) {
        const b = await lancerReleve({ email: user.email, publicKey: user.publicKey, privateKey });
        setMsg(b.erreur || 'Remise directe activée. Les prochains messages seront gardés sur ce PC, puis effacés du serveur.');
      } else {
        setMsg('Remise directe activée. Déverrouillez votre courrier pour que ce PC commence à le garder.');
      }
    } catch (e) { setMsg(`Activation impossible : ${e.message || e}`); }
    finally { setBusy(false); }
  }

  async function desactiver() {
    setBusy(true); setMsg('');
    try {
      await api.post('/appareils/remise-directe', { actif: false });
      annoncerEtat();
      setMsg('Remise directe désactivée : le serveur garde de nouveau vos messages. Ceux déjà gardés sur vos appareils y restent.');
    } catch (e) { setMsg(`Désactivation impossible : ${e.message || e}`); }
    finally { setBusy(false); }
  }

  async function retirer(a) {
    if (!window.confirm(`Retirer « ${a.nom || PLATEFORMES[a.plateforme] || 'cet appareil'} » ? Le serveur n’attendra plus sa confirmation : les messages que vos autres appareils ont déjà gardés pourront être effacés. Ce qu’il a sur son disque n’est pas touché.`)) return;
    setBusy(true);
    try { await api.del(`/appareils/${a.id}`); annoncerEtat(); }
    catch (e) { setMsg(`Impossible de retirer cet appareil : ${e.message || e}`); }
    finally { setBusy(false); }
  }

  return (
    <div className="ss-section ss-confidentialite conservation">
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="download" size={19} /></div>
        <div>
          <div className="conservation-titre">Remise directe</div>
          <div className="conservation-raison">
            Le serveur ne lit déjà pas votre courrier chiffré. Avec la remise directe, il ne le garde plus : chaque
            nouveau message est copié sur vos appareils qui gardent le courrier, puis effacé du serveur — le chiffré,
            sa clé et sa place dans la boîte.
          </div>
        </div>
      </div>

      <div className={`encart-etat ${actif ? 'accent' : 'neutre'}`} role="status">
        <Icon name={actif ? 'check' : 'info'} size={16} />
        <div>
          {!etat && <>État inconnu (serveur injoignable).</>}
          {etat && actif && <><b>Activée.</b> {gardiens.length ? `${gardiens.length} appareil(s) gardent votre courrier.` : 'Aucun appareil ne garde encore votre courrier : le serveur garde donc tout, comme sans l’option.'}</>}
          {etat && !actif && <>Désactivée : le serveur garde vos messages, chiffrés.</>}
          {bureau && etat && <><br />{ceDispositif ? <>Ce PC garde une copie chiffrée dans <b>{ici.emplacement}</b>.</> : <>Ce PC ne garde pas encore de copie.</>}</>}
        </div>
      </div>

      <div className="conservation-actions">
        {bureau && !actif && <button className="btn" disabled={busy || !ici || !etat} onClick={activer}><Icon name="download" size={15} /> Garder mon courrier sur ce PC</button>}
        {bureau && actif && !ceDispositif && <button className="btn" disabled={busy || !ici} onClick={activer}><Icon name="download" size={15} /> Garder aussi sur ce PC</button>}
        {actif && <button className="btn ghost" disabled={busy} onClick={desactiver}>Désactiver</button>}
      </div>
      {!bureau && !actif && (
        <div className="conservation-message">
          Disponible avec l’application de bureau Crymios : c’est elle qui garde le courrier, sur le disque du PC.
          Un navigateur ne compte pas comme appareil qui garde — son stockage peut être vidé à tout moment.
        </div>
      )}
      {msg && <div className="conservation-message">{msg}</div>}

      {appareils.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div className="conservation-etiquette">Appareils qui confirment la réception</div>
          {appareils.map((a) => (
            <div key={a.id} className="setting-row" style={{ gap: 10, padding: '6px 0' }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                <b>{a.nom || PLATEFORMES[a.plateforme] || 'Appareil'}</b>
                {ici && a.cle === ici.cle && ' — ce PC'}
                <span style={{ fontSize: 12, opacity: 0.7 }}> · vu le {jour(a.vu_a)}</span>
              </span>
              <button className="btn ghost" disabled={busy} onClick={() => retirer(a)}>Retirer</button>
            </div>
          ))}
        </div>
      )}

      <div className="conservation-note">
        <Icon name="alert" size={13} />
        <div>
          Les messages effacés du serveur n’existent plus que sur ces appareils : ni le navigateur ni le téléphone ne
          les affichent. Copiez de temps en temps le dossier « Courrier-local » (il reste chiffré). Restent sur le
          serveur : vos envois, vos brouillons, les messages éphémères (ils gardent leur propre échéance), le courrier
          reçu avant l’activation, et tout message qu’aucun appareil n’a encore copié. Un appareil muet depuis
          30 jours n’est plus attendu.
        </div>
      </div>
    </div>
  );
}
