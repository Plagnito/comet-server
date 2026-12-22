// L'assistant de Paramètres → Mon domaine : la personne se connecte à Cloudflare, choisit son
// domaine, lit ce qui va changer, accepte. Crymios fait le reste (desktop/installer-relais.cjs).
//
// Rien n'est changé avant l'écran « Voici ce qui va se passer », et l'ancienne messagerie n'est
// remplacée qu'une fois la case cochée. Recommencer après une panne reprend sans dommage.
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth.jsx';
import { dossierCompte } from '../courrier-local.js';
import { messageErreur, monRelais, pontRelais } from '../relais-releve.js';
import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

const ATTENTE_RELAIS_MS = 3 * 60_000; // une adresse workers.dev neuve met parfois une à deux minutes
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

class Refus extends Error { constructor(raison, detail = '') { super(raison); this.raison = raison; this.detail = detail; } }
async function demander(geste, p) {
  const r = await pontRelais().assistant(geste, p);
  if (!r?.ok) throw new Refus(r?.raison, r?.detail);
  return r;
}

/** L'assistant existe-t-il dans cette version de l'app ? null : on ne sait pas encore. */
export function useAssistant() {
  const [possible, setPossible] = useState(pontRelais()?.assistant ? null : false);
  useEffect(() => { if (pontRelais()?.assistant) demander('possible').then((r) => setPossible(!!r.possible), () => setPossible(false)); }, []);
  return possible;
}

function dire(e) {
  if (!(e instanceof Refus)) return messageErreur(e);
  switch (e.raison) {
    case 'annule': return '';
    case 'refuse': return tr("Cloudflare n’a pas donné l’accord. Rien n’a été changé.");
    case 'trop_long': return tr("Le navigateur n’a pas répondu. Recommencez quand vous voulez.");
    case 'port_occupe': case 'navigateur': return tr("Le navigateur n’a pas pu s’ouvrir. Redémarrez Crymios, puis réessayez.");
    case 'injoignable': return tr("Cloudflare ne répond pas. Vérifiez votre connexion, puis réessayez : l’installation reprendra.");
    case 'connexion_perdue': return tr("La connexion à Cloudflare a expiré. Reconnectez-vous : l’installation reprendra.");
    case 'droits': return tr("Votre compte Cloudflare n’a pas le droit de faire ce réglage. Demandez à la personne qui le gère. ({v1})", { v1: e.detail });
    case 'nom_pris': return tr("Votre compte Cloudflare contient déjà un Worker nommé crymios-courrier qui n’est pas ce relais. Renommez-le ou supprimez-le, puis réessayez.");
    case 'autre_compte': return tr("Un relais est déjà installé dans ce compte Cloudflare, pour un autre compte Crymios. Demandez à cette personne de partager le domaine avec vous.");
    case 'domaine_change': return tr("Les réglages du domaine ont changé entre-temps. Relisez, puis confirmez.");
    case 'retour_incomplet': return tr("L’installation a échoué et l’ancienne messagerie n’a pas pu être remise en entier. Remettez ceci dans Cloudflare, DNS, Records : {v1}", { v1: e.detail });
    default: return tr("Cloudflare a répondu : {v1}. Réessayez : l’installation reprendra.", { v1: e.detail || e.raison });
  }
}

function Domaines({ domaines, busy, choisir }) {
  return (
    <>
      <div className="domaine-etape-titre">{tr("Quel domaine ?")}</div>
      {domaines.length > 0 && (
        <div className="card">
          {domaines.map((d) => (
            <div key={d.id} className="alias-row">
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{d.nom}</b>
                {!d.actif && <div className="setting-desc" style={{ margin: 0 }}>{tr("Pas encore actif chez Cloudflare : il attend ses nouveaux serveurs de noms.")}</div>}
              </div>
              <button className="btn" disabled={busy || !d.actif} onClick={() => choisir(d)} aria-label={tr("Choisir {v1}", { v1: d.nom })}>{tr("Choisir")}</button>
            </div>
          ))}
        </div>
      )}
      <details className="domaine-plus" open={!domaines.some((d) => d.actif)}>
        <summary>{tr("Mon domaine n’est pas dans la liste")}</summary>
        <ol className="domaine-gestes">
          <li>{tr("<1>Ajoutez-le à Cloudflare</1> (gratuit). Cloudflare vous donne deux « serveurs de noms ».", null, [<a href="https://dash.cloudflare.com/?to=/:account/add-site" target="_blank" rel="noreferrer" />])}</li>
          <li>{tr("Sur le site où vous avez acheté le domaine, remplacez les serveurs de noms par ces deux-là.")}</li>
          <li>{tr("Attendez le courriel de Cloudflare qui dit que le domaine est actif, puis revenez ici.")}</li>
        </ol>
      </details>
    </>
  );
}

function Plan({ domaine, vu, busy, accord, setAccord, installer, retour }) {
  const remplace = vu.mx.length > 0 || !!vu.redirection;
  return (
    <>
      <div className="domaine-etape-titre">{tr("Voici ce qui va se passer pour {v1}", { v1: domaine.nom })}</div>
      <ul className="domaine-gestes">
        <li>{vu.relais ? tr("Le relais déjà présent dans votre compte Cloudflare est mis à jour.") : tr("Un relais est créé dans votre compte Cloudflare. Il chiffre chaque message dès son arrivée.")}</li>
        <li>{tr("Tout le courrier envoyé à une adresse en @{v1} arrive dans votre boîte de réception, sur ce PC.", { v1: domaine.nom })}</li>
        {vu.ailleurs.length > 0 && <li>{tr("Ces adresses ont déjà leur propre règle et ne changent pas : {v1}.", { v1: vu.ailleurs.join(', ') })}</li>}
      </ul>
      {remplace && (
        <div className="encart-etat alerte">
          <Icon name="alert" size={16} />
          <div>
            {tr("<1>Ce domaine reçoit déjà du courrier ailleurs :</1> {v1}. Les nouveaux messages n’y arriveront plus, et vous ne pourrez pas encore répondre depuis Crymios. Vos anciens messages y restent.", { v1: [...vu.mx.map((m) => m.content), vu.redirection].filter(Boolean).join(', ') }, [<b />])}
            {vu.mtaSts && <p>{tr("Il annonce aussi une règle MTA-STS, faite pour l’ancienne messagerie : supprimez-la, sinon certains expéditeurs seront refusés.")}</p>}
            <label className="domaine-accord"><input type="checkbox" checked={accord} onChange={(e) => setAccord(e.target.checked)} /> {tr("Je veux remplacer cette messagerie. Crymios garde ses réglages pour pouvoir revenir en arrière.")}</label>
          </div>
        </div>
      )}
      <div className="conservation-actions">
        <button className="btn" disabled={busy || (remplace && !accord)} onClick={installer}>{tr("Installer")}</button>
        <button className="btn ghost" disabled={busy} onClick={retour}>{tr("Retour")}</button>
      </div>
    </>
  );
}

export default function AssistantDomaine({ code, onFini, bouton }) {
  const { user, signIdentity } = useAuth();
  const [domaines, setDomaines] = useState(null);
  const [choix, setChoix] = useState(null); // { domaine, vu }
  const [accord, setAccord] = useState(false);
  const [enCours, setEnCours] = useState('');
  const [erreur, setErreur] = useState('');
  const vivant = useRef(true);
  useEffect(() => { vivant.current = true; return () => { vivant.current = false; demander('finir').catch(() => {}); }; }, []);

  async function faire(texte, f) {
    setEnCours(texte); setErreur('');
    try { await f(); } catch (e) {
      if (!vivant.current) return;
      setErreur(dire(e));
      if (e.raison === 'connexion_perdue') { setDomaines(null); setChoix(null); }
      if (e.raison === 'domaine_change') { setAccord(false); await demander('examiner', { domaine: choix.domaine.id }).then((vu) => setChoix({ ...choix, vu }), () => setChoix(null)); }
    } finally { if (vivant.current) setEnCours(''); }
  }

  const connecter = () => faire('navigateur', async () => { setDomaines((await demander('connecter')).domaines); setChoix(null); });
  const choisir = (domaine) => faire(tr("Lecture des réglages du domaine…"), async () => { setAccord(false); setChoix({ domaine, vu: await demander('examiner', { domaine: domaine.id }) }); });

  async function installer() {
    const { domaine, vu } = choix;
    await faire(tr("Installation du relais dans votre compte Cloudflare…"), async () => {
      const compte = await dossierCompte(user.email);
      const relaisA = (url) => monRelais({ url, identite: signIdentity });
      // Donner notre code à un relais qui sert déjà quelqu'un d'autre lui prendrait son courrier.
      if (vu.relais?.code && vu.relais.url) {
        await (await relaisA(vu.relais.url)).etat().catch((e) => { if (e.raison === 'code_installation') return; throw e.raison === 'compte_inconnu' ? new Refus('autre_compte') : e; });
      }
      const { url } = await demander('poser', { domaine: domaine.id, code });
      setEnCours(tr("Le relais démarre. La première fois, cela prend une à deux minutes…"));
      const relais = await relaisA(url);
      for (const limite = Date.now() + ATTENTE_RELAIS_MS; ;) {
        try { await relais.etat(); break; } catch (e) {
          if (!vivant.current) return;
          if (e.raison === 'horloge' || Date.now() > limite) throw e;
          await pause(3000);
        }
      }
      await relais.inscrireAppareil(relais.nom);
      await pontRelais().regler(compte, url);
      // Le domaine en dernier : il n'est touché que si tout le reste est prêt à recevoir.
      setEnCours(tr("Le courrier de {v1} est dirigé vers votre relais…", { v1: domaine.nom }));
      await demander('diriger', { domaine: domaine.id, accord: { mx: vu.mx, redirection: vu.redirection }, compte });
      await demander('finir').catch(() => {});
      onFini();
    });
  }

  return (
    <div className="domaine-assistant">
      {enCours === 'navigateur' ? (
        <>
          <div className="domaine-attente" role="status"><span className="spinner" /> {tr("Votre navigateur s’est ouvert. Choisissez votre compte Cloudflare, puis acceptez.")}</div>
          <button className="btn ghost" onClick={() => demander('finir').catch(() => {})}>{tr("Annuler")}</button>
        </>
      ) : enCours ? <div className="domaine-attente" role="status"><span className="spinner" /> {enCours}</div>
        : choix ? <Plan {...choix} busy={!code || !signIdentity} accord={accord} setAccord={setAccord} installer={installer} retour={() => { setChoix(null); setErreur(''); }} />
        : domaines ? <Domaines domaines={domaines} choisir={choisir} />
        : <button className="btn" onClick={connecter}><Icon name="globe" size={15} /> {bouton || tr("Se connecter à Cloudflare")}</button>}
      {erreur && <div className="domaine-erreur" role="alert">{erreur}</div>}
    </div>
  );
}
