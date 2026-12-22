// Remise directe (docs/remise-directe.md) : réglage, relève automatique de l'app de bureau,
// et lecture de la copie locale pour la boîte de réception.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { relever, lireCourrierLocal, pontLocal } from '../courrier-local.js';
import Icon from './Icon.jsx';
import { tr, locale } from '../i18n.js';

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
      <button className="btn ghost" onClick={() => setErreur('')} aria-label={tr("Fermer")}><Icon name="close" size={14} /></button>
    </div>
  );
}

/**
 * Active la remise directe pour CET appareil. L'appareil d'abord : activer l'option sans
 * appareil enregistré ne garderait rien. Rend le message à afficher.
 */
async function activerIci({ ici, privateKey, user }) {
  await api.post('/appareils', { cle: ici.cle, nom: ici.nom, plateforme: 'bureau' });
  await api.post('/appareils/remise-directe', { actif: true });
  annoncerEtat();
  if (privateKey && user?.publicKey) {
    const b = await lancerReleve({ email: user.email, publicKey: user.publicKey, privateKey });
    return b.erreur || tr("Remise directe activée. Les prochains messages seront gardés sur ce PC, puis effacés du serveur.");
  }
  return tr("Remise directe activée. Déverrouillez votre courrier pour que ce PC commence à le garder.");
}

// « Décider plus tard » ne vaut que pour ce lancement : la question revient au suivant.
let reporteeCeLancement = false;

/**
 * Proposition faite à un compte NEUF, à la première ouverture de l'app de bureau
 * (docs/stockage-et-fichiers.md, L5) : garder son courrier sur ce PC est le choix mis en
 * avant, mais rien n'est effacé du serveur avant le « oui ». Le navigateur ne la montre
 * jamais — il ne garde rien. Un refus est enregistré par le serveur et n'est plus reposé ;
 * un compte d'avant la question n'est pas sollicité.
 */
export function PropositionRemise() {
  const { privateKey, user } = useAuth();
  const etat = useEtat();
  const [ici, setIci] = useState(null);
  const [cache, setCache] = useState(reporteeCeLancement);
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState('');
  const bureau = !!pontLocal();

  useEffect(() => { if (bureau) pontLocal().identite().then(setIci).catch(() => setIci(null)); }, [bureau]);

  if (!bureau || cache || !etat?.aProposer || !ici || !privateKey || !user?.publicKey) return null;
  // L7 : sur ce serveur, un compte neuf ne peut pas laisser son courrier sur le serveur.
  const impose = etat.horsServeur;

  const plusTard = () => { reporteeCeLancement = true; setCache(true); };
  async function garder() {
    setBusy(true); setErreur('');
    try { await activerIci({ ici, privateKey, user }); setCache(true); }
    catch (e) { setErreur(tr("Activation impossible : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }
  async function refuser() {
    setBusy(true); setErreur('');
    try { await api.post('/appareils/remise-directe', { actif: false }); annoncerEtat(); setCache(true); }
    catch (e) { setErreur(tr("Impossible d’enregistrer ce choix : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }

  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-labelledby="proposition-remise-titre">
      <div className="modal proposition-remise">
        <div className="conservation-tete">
          <div className="conservation-pictogramme"><Icon name="download" size={19} /></div>
          <div>
            <h3 id="proposition-remise-titre" style={{ margin: 0 }}>
              {impose ? tr("Votre courrier se garde sur vos appareils") : tr("Garder votre courrier sur ce PC ?")}
            </h3>
            <div className="conservation-raison">
              {impose
                ? <>{tr("Sur ce serveur, un nouveau compte garde son courrier sur ses appareils : le serveur n’a pas la place de tout conserver. Chaque message est copié ici, chiffré, vérifié, puis effacé du serveur.")}</>
                : <>{tr("Le serveur ne lit déjà pas votre courrier chiffré. Si ce PC le garde, le serveur ne le conserve plus non plus : chaque nouveau message est copié ici, chiffré, vérifié, puis effacé du serveur.")}</>}
            </div>
          </div>
        </div>
        <ul className="proposition-remise-points">
          <li>{tr("Copie gardée dans <1>{emplacement}</1>, toujours chiffrée.", { emplacement: ici.emplacement }, [<b />])}</li>
          <li>{tr("Ces messages ne s’afficheront plus dans le navigateur, ni sur un appareil qui ne garde pas le courrier.")}</li>
          <li>{tr("Ils n’existeront plus que sur vos appareils : réinstaller ou perdre ce PC sans copie de ce dossier, c’est les perdre.")}</li>
          {impose ? <>
            <li>{tr("Le courrier reçu jusqu’ici dans le navigateur est copié lui aussi.")}</li>
            <li>{tr("Gardez une seconde copie : une archive sur clé USB, votre box, ou un second appareil (l’application Android garde aussi le courrier).")}</li>
            {!impose.delaiEcoule && <li>{tr("Il vous reste {joursRestants} jour{v2} : ensuite, le courrier ne se lira plus dans le navigateur.", { joursRestants: impose.joursRestants, v2: impose.joursRestants > 1 ? 's' : '' })}</li>}
          </> : <li>{tr("Vous pourrez changer d’avis dans Paramètres → Confidentialité → Remise directe.")}</li>}
        </ul>
        {erreur && <div className="conservation-message">{erreur}</div>}
        <div className="modal-foot">
          {!impose?.delaiEcoule && <button className="btn ghost" disabled={busy} onClick={plusTard}>{tr("Décider plus tard")}</button>}
          <span style={{ flex: 1 }} />
          {!impose && <button className="btn ghost" disabled={busy} onClick={refuser}>{tr("Non, laisser sur le serveur")}</button>}
          <button className="btn" disabled={busy} onClick={garder} autoFocus>
            <Icon name="download" size={15} /> {tr("Garder mon courrier sur ce PC")}
          </button>
        </div>
      </div>
    </div>
  );
}

const jour = (s) => {
  const d = new Date(String(s || '').replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' });
};
const PLATEFORMES = { bureau: tr("Ordinateur"), box: tr("Box maison"), android: tr("Téléphone") };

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
  const impose = etat?.horsServeur || null; // L7
  const appareils = etat?.appareils || [];
  const gardiens = appareils.filter((a) => a.plateforme === 'bureau' || a.plateforme === 'box');
  const ceDispositif = ici && appareils.find((a) => a.cle === ici.cle);

  async function activer() {
    if (!window.confirm(
      tr("Le serveur effacera chaque nouveau message dès que vos appareils qui gardent le courrier (ce PC, votre box) l’auront copié.\n\n")
      + tr("Ces messages ne seront plus visibles dans le navigateur ni sur le téléphone, et ils n’existeront plus que sur ces appareils : ")
      + tr("perdre ou réinstaller ce PC sans copie de son dossier, c’est les perdre.\n\nLe courrier déjà reçu n’est pas touché. Activer ?"),
    )) return;
    setBusy(true); setMsg('');
    try { setMsg(await activerIci({ ici, privateKey, user })); }
    catch (e) { setMsg(tr("Activation impossible : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }

  async function desactiver() {
    setBusy(true); setMsg('');
    try {
      await api.post('/appareils/remise-directe', { actif: false });
      annoncerEtat();
      setMsg(tr("Remise directe désactivée : le serveur garde de nouveau vos messages. Ceux déjà gardés sur vos appareils y restent."));
    } catch (e) { setMsg(tr("Désactivation impossible : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }

  async function retirer(a) {
    if (!window.confirm(tr("Retirer « {v1} » ? Le serveur n’attendra plus sa confirmation : les messages que vos autres appareils ont déjà gardés pourront être effacés. Ce qu’il a sur son disque n’est pas touché.", { v1: a.nom || PLATEFORMES[a.plateforme] || 'cet appareil' }))) return;
    setBusy(true);
    try { await api.del(`/appareils/${a.id}`); annoncerEtat(); }
    catch (e) { setMsg(tr("Impossible de retirer cet appareil : {v1}", { v1: e.message || e })); }
    finally { setBusy(false); }
  }

  return (
    <div className="ss-section ss-confidentialite conservation">
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="download" size={19} /></div>
        <div>
          <div className="conservation-titre">{tr("Remise directe")}</div>
          <div className="conservation-raison">
            {tr("Le serveur ne lit déjà pas votre courrier chiffré. Avec la remise directe, il ne le garde plus : chaque nouveau message est copié sur vos appareils qui gardent le courrier, puis effacé du serveur — le chiffré, sa clé et sa place dans la boîte.")}
          </div>
        </div>
      </div>

      <div className={`encart-etat ${actif ? 'accent' : 'neutre'}`} role="status">
        <Icon name={actif ? 'check' : 'info'} size={16} />
        <div>
          {!etat && <>{tr("État inconnu (serveur injoignable).")}</>}
          {etat && actif && <>{tr("<1>Activée.</1>  {v1}", { v1: gardiens.length ? tr("{length} appareil(s) gardent votre courrier.", { length: gardiens.length }) : tr("Aucun appareil ne garde encore votre courrier : le serveur garde donc tout, comme sans l’option.") }, [<b />])}</>}
          {etat && !actif && <>{tr("Désactivée : le serveur garde vos messages, chiffrés.")}</>}
          {bureau && etat && <><br />{ceDispositif ? <>{tr("Ce PC garde une copie chiffrée dans <1>{emplacement}</1>.", { emplacement: ici.emplacement }, [<b />])}</> : <>{tr("Ce PC ne garde pas encore de copie.")}</>}</>}
        </div>
      </div>

      <div className="conservation-actions">
        {bureau && !actif && <button className="btn" disabled={busy || !ici || !etat} onClick={activer}><Icon name="download" size={15} /> {tr("Garder mon courrier sur ce PC")}</button>}
        {bureau && actif && !ceDispositif && <button className="btn" disabled={busy || !ici} onClick={activer}><Icon name="download" size={15} /> {tr("Garder aussi sur ce PC")}</button>}
        {actif && !impose && <button className="btn ghost" disabled={busy} onClick={desactiver}>{tr("Désactiver")}</button>}
      </div>
      {!bureau && !actif && (
        <div className="conservation-message">
          {tr("Disponible avec l’application de bureau Crymios : c’est elle qui garde le courrier, sur le disque du PC. Un navigateur ne compte pas comme appareil qui garde — son stockage peut être vidé à tout moment.")}
        </div>
      )}
      {impose && (
        <div className="conservation-message">
          {tr("Sur ce serveur, un nouveau compte garde son courrier sur ses appareils : la remise directe ne se désactive pas. Le courrier qu’aucun appareil n’a relevé attend au plus {joursMax} jours, ou {v2} Mo ; au-delà, les nouveaux messages vous sont refusés et l’expéditeur en est prévenu.", { joursMax: impose.transit.joursMax, v2: Math.round(impose.transit.limite / 1048576) })}
        </div>
      )}
      {msg && <div className="conservation-message">{msg}</div>}

      {appareils.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div className="conservation-etiquette">{tr("Appareils qui confirment la réception")}</div>
          {appareils.map((a) => (
            <div key={a.id} className="setting-row" style={{ gap: 10, padding: '6px 0' }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                {tr("<1>{v1}</1>{v2}<2> · vu le {v3}</2>", { v1: a.nom || PLATEFORMES[a.plateforme] || tr("Appareil"), v2: ici && a.cle === ici.cle && tr(" — ce PC"), v3: jour(a.vu_a) }, [<b />, <span style={{ fontSize: 12, opacity: 0.7 }} />])}
              </span>
              <button className="btn ghost" disabled={busy} onClick={() => retirer(a)}>{tr("Retirer")}</button>
            </div>
          ))}
        </div>
      )}

      <div className="conservation-note">
        <Icon name="alert" size={13} />
        <div>
          {tr("Les messages effacés du serveur n’existent plus que sur ces appareils : ni le navigateur ni le téléphone ne les affichent. Copiez de temps en temps le dossier « Courrier-local » (il reste chiffré). Restent sur le serveur : vos envois, vos brouillons, les messages éphémères (ils gardent leur propre échéance),{v1}{v2}et tout message qu’aucun appareil n’a encore copié. Un appareil muet depuis 30 jours n’est plus attendu.", { v1: impose ? '' : tr(" le courrier reçu avant l’activation,"), v2: ' ' })}
        </div>
      </div>
    </div>
  );
}

// ── L7 : le courrier hors du serveur, obligatoire pour un compte neuf ─────────────────
// (docs/stockage-et-fichiers.md). Le navigateur ne garde rien : 14 jours pour installer une
// app qui garde le courrier, puis un écran qui y renvoie. Ce n'est qu'un écran — ce qui
// protège le disque du serveur, ce sont les bornes du transit, appliquées par le serveur.

/** L'état L7 du compte (null s'il ne s'applique pas). */
export function useHorsServeur() {
  return useEtat()?.horsServeur || null;
}

function InstallerApp() {
  return (
    <div className="hors-serveur-liens">
      <a className="btn" href="/api/download/desktop/win"><Icon name="download" size={15} /> {tr("Application Windows")}</a>
      {tr("<1>macOS</1><2>Linux</2>", null, [<a className="btn ghost" href="/api/download/desktop/mac" />, <a className="btn ghost" href="/api/download/desktop/linux" />])}
    </div>
  );
}

/** Rappel dans le navigateur, pendant les 14 jours. */
export function RappelHorsServeur() {
  const hs = useHorsServeur();
  if (pontLocal() || !hs || hs.delaiEcoule) return null;
  const j = hs.joursRestants;
  return (
    <div className="encart-etat accent hors-serveur-rappel" role="status">
      <Icon name="download" size={16} />
      <div style={{ flex: 1 }}>
        {tr("Sur ce serveur, votre courrier se garde sur vos appareils, pas sur le serveur. Il vous reste <1>{j} jour{v2}</1>{v3}pour installer l’application de bureau ou Android ; ensuite, il ne se lira plus dans le navigateur.", { j, v2: j > 1 ? 's' : '', v3: ' ' }, [<b />])}
        <InstallerApp />
      </div>
    </div>
  );
}

/** Après les 14 jours, dans le navigateur : à la place de la boîte. */
export function EcranHorsServeur() {
  const hs = useHorsServeur();
  if (!hs) return null;
  return (
    <section className="hors-serveur-ecran" aria-labelledby="hors-serveur-titre">
      <div className="hors-serveur-carte">
        <div className="conservation-pictogramme"><Icon name="download" size={22} /></div>
        <h2 id="hors-serveur-titre">{tr("Votre courrier se lit dans l’application")}</h2>
        <p>
          {tr("Sur ce serveur, un compte neuf garde son courrier sur ses appareils : le serveur n’a pas la place de tout conserver, et un navigateur ne garde rien. Installez l’application de bureau ou Android, connectez-vous : elle relève le courrier qui vous attend, le garde chiffré, et le serveur l’efface.")}
        </p>
        <InstallerApp />
        <p className="hors-serveur-note">
          {tr("Le courrier qu’aucun appareil n’a relevé attend au plus {joursMax} jours, ou {v2} Mo. Au-delà, les nouveaux messages vous sont refusés et l’expéditeur en est prévenu ; rien de ce qui attend n’est effacé.", { joursMax: hs.transit.joursMax, v2: Math.round(hs.transit.limite / 1048576) })}
        </p>
      </div>
    </section>
  );
}
