// Paramètres → Mon domaine : recevoir le courrier de son propre nom de domaine par un relais à
// soi (docs/domaine-personnel.md), et la relève automatique de l'app de bureau.
//
// Pensé pour quelqu'un qui n'a jamais touché un réglage de domaine : une étape, un geste, et
// l'écran dit ce qu'on doit voir ensuite. Rien ici ne passe par le serveur Crymios.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth.jsx';
import { clePubliqueDe } from '../crypto.js';
import { dossierCompte, pontLocal } from '../courrier-local.js';
import { codeInstallation } from '../relais-courrier.js';
import { messageErreur, monRelais, pontRelais, releverRelais } from '../relais-releve.js';
import AssistantDomaine, { useAssistant } from './AssistantDomaine.jsx';
import Icon from './Icon.jsx';
import { useCopie } from './parametres/outils.js';
import { tr, locale } from '../i18n.js';

const RELANCE_MS = 2 * 60_000;
const EVT_REGLAGE = 'crymios:relais-reglage';
const EVT_PASSAGE = 'crymios:relais-passage';

/** Cet appareil sait-il relever un relais ? (app de bureau assez récente) */
export const domainePossible = () => !!pontRelais() && !!pontLocal();

// ── Le relais réglé pour ce compte, et les passages, partagés dans toute l'app ───────────────

function useRelais() {
  const { user, privateKey, signIdentity } = useAuth();
  const [reglage, setReglage] = useState(undefined); // undefined : on ne sait pas encore ; null : aucun
  const url = reglage && reglage.url;
  const [relais, setRelais] = useState(null);
  useEffect(() => {
    if (!domainePossible() || !user?.email) { setReglage(null); return undefined; }
    let vivant = true;
    const lire = async () => { const r = await pontRelais().lire(await dossierCompte(user.email)); if (vivant) setReglage(r?.url ? r : null); };
    lire().catch(() => { if (vivant) setReglage(null); });
    window.addEventListener(EVT_REGLAGE, lire);
    return () => { vivant = false; window.removeEventListener(EVT_REGLAGE, lire); };
  }, [user?.email]);
  useEffect(() => {
    let vivant = true;
    setRelais(null);
    if (url && signIdentity) monRelais({ url, identite: signIdentity }).then((r) => { if (vivant) setRelais(r); }).catch(() => {});
    return () => { vivant = false; };
  }, [url, signIdentity]);
  const opts = useMemo(() => (relais && privateKey && user?.publicKey ? { relais, email: user.email, publicKey: user.publicKey, privateKey } : null),
    [relais, privateKey, user?.email, user?.publicKey]);
  return { reglage, url, relais, opts };
}

let enCours = null;
let passage = { le: null, echecs: 0, erreur: null, illisibles: 0 };
function lancerPassage(opts) {
  enCours ||= releverRelais(opts).catch((e) => ({ gardes: 0, illisibles: 0, erreur: messageErreur(e) })).then((b) => {
    passage = { le: Date.now(), echecs: b.erreur ? passage.echecs + 1 : 0, erreur: b.erreur, illisibles: b.illisibles };
    window.dispatchEvent(new CustomEvent(EVT_PASSAGE));
    return b;
  }).finally(() => { enCours = null; });
  return enCours;
}
function usePassage() {
  const [p, setP] = useState(passage);
  useEffect(() => { const h = () => setP(passage); window.addEventListener(EVT_PASSAGE, h); return () => window.removeEventListener(EVT_PASSAGE, h); }, []);
  return p;
}

/** Relève automatique, montée une fois dans l'app : à l'ouverture, puis toutes les deux minutes. */
export function ReleveRelais() {
  const { opts } = useRelais();
  useEffect(() => {
    if (!opts) return undefined;
    const passer = () => { lancerPassage(opts); };
    passer();
    const t = setInterval(passer, RELANCE_MS);
    window.addEventListener('online', passer);
    return () => { clearInterval(t); window.removeEventListener('online', passer); };
  }, [opts]);
  return null;
}

/** Dans la boîte de réception, seulement si la relève échoue pour de bon : une coupure d'une minute n'est pas un événement. */
export function AlerteRelais() {
  const p = usePassage();
  const [fermee, setFermee] = useState(false);
  if (fermee || p.echecs < 3) return null;
  return (
    <div className="encart-etat alerte" role="status" style={{ margin: '8px 12px' }}>
      <Icon name="alert" size={16} />
      <div style={{ flex: 1 }}>{tr("Le courrier de votre domaine n’est plus relevé. {v1}", { v1: p.erreur })}</div>
      <button className="btn ghost" onClick={() => setFermee(true)} aria-label={tr("Fermer")}><Icon name="close" size={14} /></button>
    </div>
  );
}

// ── L'écran ──────────────────────────────────────────────────────────────────────────────────

const quand = (ms) => new Date(ms).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' });

function Etape({ n, titre, voir, children }) {
  return (
    <li className="domaine-etape">
      <span className="domaine-numero" aria-hidden="true">{n}</span>
      <div className="domaine-etape-corps">
        <div className="domaine-etape-titre">{titre}</div>
        {children}
        {voir && <div className="domaine-voir"><Icon name="info" size={14} /> <span>{voir}</span></div>}
      </div>
    </li>
  );
}

function Code({ code }) {
  const [copie, copier] = useCopie();
  return (
    <div className="domaine-ligne">
      <input className="input" readOnly value={code || ''} aria-label={tr("Code d’installation")} onFocus={(e) => e.target.select()} />
      <button className="btn" disabled={!code} onClick={() => copier(code)}>
        {copie && <Icon name="check" size={15} />} {copie ? tr("Copié") : tr("Copier le code")}
      </button>
    </div>
  );
}

function Routage() {
  return (
    <ol className="domaine-gestes">
      <li>{tr("Sur le site de Cloudflare, ouvrez <1>Email Service</1>, puis <2>Email Routing</2>.", null, [<b />, <b />])}</li>
      <li>{tr("Choisissez votre domaine et acceptez les enregistrements proposés.")}</li>
      <li>{tr("Activez la règle <1>Catch-all</1> (toutes les adresses), action <2>Send to a Worker</2>, et choisissez <3>crymios-courrier</3>.", null, [<b />, <b />, <b />])}</li>
    </ol>
  );
}

function InstallerALaMain({ code, onBranche }) {
  const { user, signIdentity } = useAuth();
  const [adresse, setAdresse] = useState('');
  const [busy, setBusy] = useState(false);
  const [erreur, setErreur] = useState('');

  async function brancher(e) {
    e.preventDefault();
    setBusy(true); setErreur('');
    try {
      // On accepte ce que la personne a copié : avec ou sans https://, avec un chemin derrière.
      const saisi = adresse.trim();
      let url; try { url = new URL(/^[a-z]+:\/\//i.test(saisi) ? saisi : `https://${saisi}`).origin; } catch { url = saisi; }
      const relais = await monRelais({ url, identite: signIdentity });
      await relais.etat(); // rien n'est enregistré tant que le relais ne nous reconnaît pas
      await relais.inscrireAppareil(relais.nom);
      await pontRelais().regler(await dossierCompte(user.email), url);
      onBranche();
    } catch (err) {
      setErreur(messageErreur(err instanceof TypeError ? { raison: 'adresse_invalide' } : err));
    } finally { setBusy(false); }
  }

  return (
    <>
      <div className="encart-etat alerte">
        <Icon name="alert" size={16} />
        <div>{tr("<1>Votre domaine reçoit déjà du courrier ?</1> Le relais prendra la place de la messagerie actuelle. Notez d’abord ses enregistrements MX : ce sont eux qui permettent de revenir en arrière.", null, [<b />])}</div>
      </div>
      <ol className="domaine-etapes">
        <Etape n={1} titre={tr("Posez le relais dans votre compte Cloudflare")} voir={tr("Vous devez obtenir une adresse qui finit par workers.dev. Ouverte dans un navigateur, elle dit que le code d’installation manque.")}>
          <p>{tr("Votre domaine doit déjà être dans Cloudflare (compte gratuit). Le guide d’installation donne les commandes à lancer.")}</p>
        </Etape>
        <Etape n={2} titre={tr("Donnez-lui votre code d’installation")} voir={tr("La page du relais doit dire « Le relais est prêt ».")}>
          <p>{tr("Il permet au relais de chiffrer pour vous, pas de vous lire : ce n’est pas un mot de passe.")}</p>
          <Code code={code} />
        </Etape>
        <Etape n={3} titre={tr("Branchez-le à Crymios")}>
          <form className="domaine-ligne" onSubmit={brancher}>
            <input className="input" value={adresse} onChange={(e) => setAdresse(e.target.value)} placeholder="https://crymios-courrier.….workers.dev" aria-label={tr("Adresse du relais")} spellCheck={false} autoComplete="off" />
            <button className="btn" disabled={busy || !adresse.trim() || !signIdentity}>{busy ? tr("Vérification…") : tr("Brancher")}</button>
          </form>
          {erreur && <div className="domaine-erreur" role="alert">{erreur}</div>}
        </Etape>
      </ol>
      <p className="setting-desc">{tr("Une installation à moitié faite ne perd pas de courrier : le relais demande aux expéditeurs de réessayer plus tard.")}</p>
    </>
  );
}

function Installer({ code, onBranche }) {
  const possible = useAssistant();
  if (possible === null) return null;
  if (!possible) return <InstallerALaMain code={code} onBranche={onBranche} />;
  return (
    <>
      <p className="domaine-intro">{tr("Il faut un nom de domaine et un compte Cloudflare gratuit. Votre navigateur s’ouvre, vous acceptez, et Crymios installe le relais tout seul. Il vous montre ce qui va changer avant de toucher à votre domaine, et rend l’accès une fois terminé.")}</p>
      <AssistantDomaine code={code} onFini={onBranche} />
      <details className="domaine-plus">
        <summary>{tr("Installer à la main")}</summary>
        <InstallerALaMain code={code} onBranche={onBranche} />
      </details>
    </>
  );
}

/** Ce que l'assistant a remplacé, et comment le remettre. */
function RetourArriere({ avant }) {
  if (!avant?.mx?.length && !avant?.redirection) return null;
  return (
    <details className="domaine-plus">
      <summary>{tr("Revenir à l’ancienne messagerie")}</summary>
      <ol className="domaine-gestes">
        <li>{tr("Sur le site de Cloudflare, ouvrez <1>Email Service</1>, puis <2>Email Routing</2>, et choisissez {v1}.", { v1: avant.domaine }, [<b />, <b />])}</li>
        {avant.redirection && <li>{tr("Dans la règle <1>Catch-all</1>, remettez : {v1}.", { v1: avant.redirection }, [<b />])}</li>}
        {avant.mx.length > 0 && <li>{tr("Dans <1>Settings</1>, choisissez <2>Disable Email Routing</2>.", null, [<b />, <b />])}</li>}
        {avant.mx.length > 0 && <li>{tr("Dans <1>DNS</1>, <2>Records</2>, ajoutez ces enregistrements MX (priorité, puis serveur) :", null, [<b />, <b />])} <code>{avant.mx.join(', ')}</code></li>}
      </ol>
    </details>
  );
}

function Adresses({ etat, relais, agir, busy }) {
  const [adresse, setAdresse] = useState('');
  const [pour, setPour] = useState('');
  const [invite, setInvite] = useState({ nom: '', code: '' });
  const moi = etat.comptes.find((c) => c.sign === etat.moi);
  const nomDe = (c) => (c.sign === etat.moi ? tr("moi") : c.nom || tr("compte {n}", { n: c.id }));
  const lignes = etat.comptes.flatMap((c) => c.adresses.map((a) => ({ a, c })));
  return (
    <>
      <div className="conservation-etiquette">{tr("Adresses")}</div>
      <div className="card">
        {lignes.map(({ a, c }) => (
          <div key={a} className="alias-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <b>{a === '*' ? tr("Toutes les adresses") : a}</b>
              <div className="setting-desc" style={{ margin: 0 }}>{a === '*' ? tr("Toute adresse du domaine non citée ici arrive à : {nom}", { nom: nomDe(c) }) : tr("Arrive à : {nom}", { nom: nomDe(c) })}</div>
            </div>
            <button className="icon-btn" disabled={busy} title={tr("Retirer")} aria-label={tr("Retirer {v1}", { v1: a === '*' ? tr("Toutes les adresses") : a })} onClick={() => agir(() => relais.retirerAdresse(a))}><Icon name="trash" size={15} /></button>
          </div>
        ))}
      </div>
      <form className="domaine-ligne" onSubmit={(e) => { e.preventDefault(); agir(() => relais.donnerAdresse(adresse.trim(), Number(pour) || moi.id)).then((ok) => ok && setAdresse('')); }}>
        <input className="input" type="email" value={adresse} onChange={(e) => setAdresse(e.target.value)} placeholder={tr("contact@votredomaine.fr")} aria-label={tr("Nouvelle adresse")} />
        {etat.comptes.length > 1 && (
          <select className="input" value={pour} onChange={(e) => setPour(e.target.value)} aria-label={tr("Pour qui")}>
            {etat.comptes.map((c) => <option key={c.id} value={c.id}>{nomDe(c)}</option>)}
          </select>
        )}
        <button className="btn" disabled={busy || !adresse.trim()}>{tr("Ajouter l’adresse")}</button>
      </form>

      <details className="domaine-plus">
        <summary>{tr("Partager le domaine avec quelqu’un")}</summary>
        <p className="setting-desc">{tr("Cette personne ouvre Paramètres → Mon domaine dans son Crymios et vous envoie son code d’installation. Elle recevra son courrier avec sa propre clé : vous ne pourrez pas le lire.")}</p>
        {etat.comptes.filter((c) => c.sign !== etat.moi).map((c) => (
          <div key={c.id} className="alias-row">
            <div style={{ flex: 1 }}>{nomDe(c)}</div>
            {!c.proprietaire && <button className="btn ghost" disabled={busy} onClick={() => window.confirm(tr("Retirer {nom} ? Ses adresses ne lui seront plus livrées.", { nom: nomDe(c) })) && agir(() => relais.retirerCompte(c.id))}>{tr("Retirer")}</button>}
          </div>
        ))}
        <form className="domaine-ligne" onSubmit={(e) => { e.preventDefault(); agir(() => relais.ajouterCompte(invite.code, invite.nom.trim())).then((ok) => ok && setInvite({ nom: '', code: '' })); }}>
          <input className="input" value={invite.nom} onChange={(e) => setInvite({ ...invite, nom: e.target.value })} placeholder={tr("Son nom")} aria-label={tr("Son nom")} />
          <input className="input" value={invite.code} onChange={(e) => setInvite({ ...invite, code: e.target.value })} placeholder="crymios1.…" aria-label={tr("Son code d’installation")} />
          <button className="btn" disabled={busy || !invite.nom.trim() || !invite.code.trim()}>{tr("Ajouter")}</button>
        </form>
      </details>
    </>
  );
}

function Branche({ reglage, relais, opts, code, cle }) {
  const { url, domaine, avant } = reglage;
  const assistant = useAssistant();
  const { user, signIdentity } = useAuth();
  const [etat, setEtat] = useState(null);
  const [erreur, setErreur] = useState('');
  const [busy, setBusy] = useState(false);
  const p = usePassage();

  const charger = useCallback(async () => {
    try { setEtat({ ...(await relais.etat()), moi: signIdentity.publicKey }); setErreur(''); } catch (e) { setErreur(messageErreur(e)); }
  }, [relais, signIdentity]);
  useEffect(() => { charger(); }, [charger, p]);

  // Rend true si tout s'est bien passé : le formulaire peut alors se vider.
  async function agir(f) {
    setBusy(true); setErreur('');
    try { await f(); await charger(); return true; } catch (e) { setErreur(messageErreur(e)); return false; } finally { setBusy(false); }
  }
  async function debrancher() {
    if (!window.confirm(tr("Débrancher ce relais de Crymios ? Il continuera de recevoir le courrier et de le garder, mais ce PC ne le relèvera plus. Les messages déjà sur ce PC y restent."))) return;
    await pontRelais().regler(await dossierCompte(user.email), null);
    window.dispatchEvent(new CustomEvent(EVT_REGLAGE));
  }

  const attend = etat && !etat.dernier;
  const cleChangee = etat && cle && etat.cle !== cle;
  return (
    <>
      <div className={`encart-etat ${erreur || cleChangee ? 'alerte' : etat && !attend ? 'accent' : 'neutre'}`} role="status">
        <Icon name={erreur || cleChangee ? 'alert' : attend ? 'clock' : 'check'} size={16} />
        <div>
          {erreur || (!etat ? tr("Connexion au relais…")
            : cleChangee ? tr("Votre clé Crymios a changé depuis l’installation. Donnez au relais votre nouveau code, sinon les prochains messages seront illisibles.")
            : attend && domaine ? tr("<1>C’est installé.</1> Tout le courrier de {v1} arrivera ici.", { v1: domaine }, [<b />])
            : attend ? tr("Le relais est branché. Il n’a encore reçu aucun message.")
            : tr("<1>Votre domaine reçoit son courrier ici.</1> Dernier message reçu le {v1}.", { v1: quand(etat.dernier) }, [<b />]))}
          <div className="domaine-url">{url}</div>
        </div>
      </div>
      {cleChangee && (assistant ? <AssistantDomaine code={code} bouton={tr("Donner le nouveau code au relais")} onFini={() => { window.dispatchEvent(new CustomEvent(EVT_REGLAGE)); charger(); }} /> : <Code code={code} />)}
      {attend && !cleChangee && (
        <div className="domaine-etape-corps" style={{ marginTop: 14 }}>
          <div className="domaine-etape-titre">{domaine ? tr("Faites un essai") : tr("Dernière étape : envoyez-lui le courrier du domaine")}</div>
          {!domaine && (assistant
            ? <><AssistantDomaine code={code} onFini={() => window.dispatchEvent(new CustomEvent(EVT_REGLAGE))} /><details className="domaine-plus"><summary>{tr("Le faire à la main")}</summary><Routage /></details></>
            : <Routage />)}
          <div className="domaine-voir"><Icon name="info" size={14} /> <span>{domaine ? tr("Écrivez à n’importe quelle adresse en @{v1} depuis une autre boîte. Le message doit arriver dans votre boîte de réception ; la première fois, comptez jusqu’à quelques heures.", { v1: domaine }) : tr("Écrivez-vous ensuite depuis une autre boîte. Le message doit arriver dans votre boîte de réception ; la première fois, comptez jusqu’à quelques heures.")}</span></div>
        </div>
      )}
      {etat && (p.illisibles > 0) && <div className="conservation-message">{tr("{n} message(s) chiffré(s) avec une autre clé restent au relais : ce compte ne peut pas les ouvrir.", { n: p.illisibles })}</div>}
      <div className="conservation-actions">
        <button className="btn" disabled={busy || !opts} onClick={() => agir(async () => { const b = await lancerPassage(opts); if (b.erreur) throw new Error(b.erreur); })}><Icon name="download" size={15} /> {tr("Relever maintenant")}</button>
        <button className="btn ghost" disabled={busy} onClick={debrancher}>{tr("Débrancher")}</button>
      </div>
      {etat?.proprietaire && <Adresses etat={etat} relais={relais} agir={agir} busy={busy} />}
      {etat && !etat.proprietaire && <div className="conservation-message">{tr("Vos adresses : {v1}. La personne qui a installé le relais les gère.", { v1: etat.adresses.join(', ') || tr("aucune pour l’instant") })}</div>}
      <RetourArriere avant={avant} />
      <div className="conservation-note">
        <Icon name="info" size={13} />
        <div>{tr("Les messages relevés n’existent plus que sur vos appareils : pensez à copier le dossier « Courrier-local ». Pour l’instant, ce relais reçoit seulement : on ne peut pas encore répondre depuis l’adresse de votre domaine.")}</div>
      </div>
    </>
  );
}

export default function MonDomaine() {
  const { privateKey, signIdentity } = useAuth();
  const { reglage, relais, opts } = useRelais();
  const [cle, setCle] = useState('');
  const [code, setCode] = useState('');
  useEffect(() => {
    let vivant = true;
    if (!privateKey || !signIdentity) return undefined;
    (async () => {
      // La clé publique se calcule depuis NOTRE clé privée. Celle que le serveur annonce pourrait
      // être la sienne : tout le courrier du domaine serait alors chiffré pour lui.
      const c = await clePubliqueDe(privateKey);
      const k = await codeInstallation(c, signIdentity);
      if (vivant) { setCle(c); setCode(k); }
    })().catch(() => {});
    return () => { vivant = false; };
  }, [privateKey, signIdentity]);

  if (!domainePossible()) return null;
  return (
    <div className="ss-section ss-domaine conservation">
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="mail" size={19} /></div>
        <div>
          <div className="conservation-titre">{tr("Mon domaine")}</div>
          <div className="conservation-raison">{tr("Recevez ici le courrier de votre propre nom de domaine. Un relais installé chez vous, dans votre compte Cloudflare, le chiffre dès son arrivée. Ce PC le relève directement : le serveur Crymios ne le voit jamais passer.")}</div>
        </div>
      </div>
      {!privateKey || !signIdentity ? <div className="conservation-message">{tr("Déverrouillez d’abord votre courrier.")}</div>
        : reglage === undefined ? null
        : !reglage ? <Installer code={code} onBranche={() => window.dispatchEvent(new CustomEvent(EVT_REGLAGE))} />
        : relais && <Branche reglage={reglage} relais={relais} opts={opts} code={code} cle={cle} />}
    </div>
  );
}
