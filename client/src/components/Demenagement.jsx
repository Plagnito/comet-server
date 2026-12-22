import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { signerRedirection } from '../crypto.js';
import { passkeysPossibles, preuvePasskey, messagePasskey } from '../passkey.js';
import { tr } from '../i18n.js';

// Déménager son compte vers un autre serveur Crymios (docs/demenagement.md).
// Tout part : courrier, contacts, agenda, tâches, notes, coffre — chiffré, avec les mêmes clés
// et le même mot de passe. L'ancienne adresse reste ici comme redirection.
const CLE_SUIVI = 'crymios-demenagement';
/** Un départ confirmé depuis cet appareil attend d'être suivi (l'accueil ouvre alors la connexion). */
export const demenagementEnSuivi = () => { try { return !!localStorage.getItem(CLE_SUIVI); } catch { return false; } };
const ETATS = {
  confirme: tr("Le serveur d’arrivée va chercher votre compte…"),
  transfert: tr("Transfert en cours…"),
  termine: tr("Terminé : votre compte est sur son nouveau serveur."),
  annule: tr("Ce départ a été annulé."),
};

export default function Demenagement({ adresse, facteurRequis, passkeyIci }) {
  const { signIdentity, preuveMotDePasse, logout } = useAuth();
  const [etape, setEtape] = useState('repos'); // repos | adresse | confirmer
  const [vers, setVers] = useState('');
  const [annonce, setAnnonce] = useState(null);
  const [compris, setCompris] = useState(false);
  const [motDePasse, setMotDePasse] = useState('');
  const [code, setCode] = useState('');
  const [preuvePk, setPreuvePk] = useState(null);
  const [erreur, setErreur] = useState('');
  const [occupe, setOccupe] = useState(false);
  function annuler() {
    setEtape('repos'); setVers(''); setAnnonce(null); setCompris(false); setMotDePasse(''); setCode(''); setPreuvePk(null); setErreur('');
  }

  async function verifier(e) {
    e.preventDefault(); setErreur(''); setOccupe(true);
    try {
      const r = await api.post('/demenagement/depart', { vers: vers.trim() });
      // Ce que l'appareil signera est construit depuis ce que la personne a tapé et lu ici.
      if (r.vers !== vers.trim().toLowerCase() || (adresse && r.de !== adresse.toLowerCase())) throw new Error(tr("Le serveur a répondu pour une autre adresse : départ arrêté."));
      setAnnonce(r); setEtape('confirmer');
    } catch (err) { setErreur(err.message); }
    setOccupe(false);
  }

  async function prouverParPasskey() {
    setErreur('');
    try { setPreuvePk(await preuvePasskey()); setCode(''); } catch (err) { setErreur(err?.status ? err.message : messagePasskey(err)); }
  }

  async function confirmer() {
    setErreur(''); setOccupe(true);
    try {
      if (!signIdentity) throw new Error(tr("L’identité de signature de cet appareil n’est pas ouverte : rechargez la page, puis recommencez."));
      const signature = await signerRedirection(signIdentity, annonce);
      await api.post('/demenagement/depart/confirmer', {
        id: annonce.id, signature,
        currentPassword: await preuveMotDePasse(motDePasse), currentCode: code, currentPasskey: preuvePk || undefined,
      });
      // Les sessions de ce serveur sont fermées : la suite se lit sur l'écran de connexion.
      try { localStorage.setItem(CLE_SUIVI, JSON.stringify({ id: annonce.id, vers: annonce.vers, domaine: annonce.domaine, site: annonce.site || null })); } catch {}
      logout();
    } catch (err) { setPreuvePk(null); setErreur(err?.status ? err.message : (err.message || messagePasskey(err))); }
    setOccupe(false);
  }

  if (etape === 'repos') {
    return (
      <div style={{ marginTop: 16 }}>
        <div className="setting-title">{tr("Déménager mon compte")}</div>
        <div className="setting-desc">{tr("Emportez tout votre compte sur un autre serveur Crymios (celui de votre entreprise, par exemple) : courrier, contacts, agenda, tâches, notes et coffre, toujours chiffrés. Votre mot de passe ne change pas, et votre adresse actuelle renverra vers la nouvelle.")}</div>
        {!adresse
          ? <div className="setting-desc" style={{ marginTop: 6 }}>{tr("Votre adresse n’est pas joignable depuis les autres serveurs : le déménagement n’est pas possible depuis ce compte.")}</div>
          : <button className="btn ghost" style={{ marginTop: 10 }} onClick={() => setEtape('adresse')}>{tr("Déménager vers un autre serveur…")}</button>}
      </div>
    );
  }

  return (
    <div style={{ marginTop: 16, border: '1px solid var(--line, #2a2e42)', borderRadius: 12, padding: 14 }}>
      <div className="setting-title">{tr("Déménager mon compte")}</div>
      {erreur && <div className="alert" style={{ marginTop: 10 }}>{erreur}</div>}

      {etape === 'adresse' && (
        <form onSubmit={verifier}>
          <div className="setting-desc">{tr("Votre nouvelle adresse, sur l’autre serveur. Son administrateur doit accepter les arrivées ; le nom doit y être libre.")}</div>
          <input className="input" value={vers} onChange={(e) => setVers(e.target.value)} placeholder="prenom@entreprise.fr" style={{ marginTop: 10 }} autoFocus />
          <div className="modal-foot"><button type="button" className="btn ghost" onClick={annuler}>{tr("Annuler")}</button><button className="btn" disabled={occupe || !vers.includes('@')}>{occupe ? tr("Vérification…") : tr("Vérifier")}</button></div>
        </form>
      )}

      {etape === 'confirmer' && annonce && (<>
        <div className="setting-desc">{tr("Le serveur <1>{domaine}</1> accepte votre arrivée sous l’adresse <2>{vers}</2>.", { domaine: annonce.domaine, vers: annonce.vers }, [<b />, <b />])}</div>
        {annonce.empreinte && (<>
          <div className="setting-desc" style={{ marginTop: 8 }}>{tr("Empreinte de ce serveur — demandez à son administrateur de vous confirmer qu’il voit la même :")}</div>
          <div className="secret-box" style={{ fontSize: 14, letterSpacing: 1 }}>{annonce.empreinte}</div>
        </>)}
        <ul className="setting-desc" style={{ marginTop: 8, paddingLeft: 18 }}>
          <li>{tr("Tout votre compte part sur {domaine}, puis il est effacé d’ici.", { domaine: annonce.domaine })}</li>
          <li>{tr("Vous serez déconnecté partout ; reconnectez-vous ensuite sur le nouveau serveur avec <1>{vers}</1> et votre mot de passe actuel.", { vers: annonce.vers }, [<b />])}</li>
          <li>{tr("Le courrier envoyé à <1>{de}</1> sera redirigé vers votre nouvelle adresse.", { de: annonce.de }, [<b />])}</li>
          <li>{tr("Les pièces jointes des courriels venus de l’extérieur (hors Crymios) ne suivent pas encore.")}</li>
        </ul>
        <label style={{ display: 'flex', gap: 8, marginTop: 10 }}><input type="checkbox" checked={compris} onChange={(e) => setCompris(e.target.checked)} /> {tr("J’ai compris : mon compte quitte ce serveur.")}</label>
        <input className="input" type="password" value={motDePasse} onChange={(e) => setMotDePasse(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" style={{ marginTop: 10 }} />
        {facteurRequis && (preuvePk
          ? <div className="setting-desc" style={{ marginTop: 10 }}>{tr("Passkey vérifiée.")} <button type="button" className="btn ghost" style={{ marginLeft: 6 }} onClick={() => setPreuvePk(null)}>{tr("Utiliser un code")}</button></div>
          : (<>
            <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder={tr("Code 2FA actuel ou code de récupération")} style={{ marginTop: 10 }} />
            {passkeyIci && passkeysPossibles() && <button type="button" className="btn ghost" style={{ marginTop: 8 }} disabled={occupe} onClick={prouverParPasskey}>{tr("Utiliser une passkey à la place")}</button>}
          </>))}
        <div className="modal-foot">
          <button className="btn ghost" onClick={annuler}>{tr("Annuler")}</button>
          <button className="btn" style={{ background: 'var(--danger)' }} disabled={occupe || !compris || !motDePasse || (facteurRequis && !preuvePk && !code)} onClick={confirmer}>{occupe ? tr("Envoi…") : tr("Déménager")}</button>
        </div>
      </>)}
    </div>
  );
}

/**
 * Sur l'écran de connexion de l'ancien serveur, après un départ confirmé : où en est le
 * transfert, puis où se reconnecter. L'identifiant du départ, aléatoire, sert de laissez-passer.
 */
export function SuiviDemenagement() {
  const [d] = useState(() => { try { return JSON.parse(localStorage.getItem(CLE_SUIVI) || 'null'); } catch { return null; } });
  const [suivi, setSuivi] = useState(null);
  const minuterie = useRef(null);
  useEffect(() => {
    if (!d?.id) return undefined;
    let fini = false;
    const suivre = async () => {
      try {
        const e = await api.get(`/demenagement/depart/${encodeURIComponent(d.id)}/etat`);
        setSuivi(e);
        if (e.etat === 'termine' || e.etat === 'annule') return;
      } catch (err) {
        if (err?.status === 404) { oublier(); return; }
      }
      if (!fini) minuterie.current = setTimeout(suivre, 3000);
    };
    suivre();
    return () => { fini = true; clearTimeout(minuterie.current); };
  }, [d?.id]);
  const [masque, setMasque] = useState(false);
  function oublier() { try { localStorage.removeItem(CLE_SUIVI); } catch {} setMasque(true); }
  if (!d?.id || masque) return null;
  const site = suivi?.site || d.site;
  return (
    <div className={suivi?.etat === 'annule' ? 'alert' : 'note-info'} style={{ marginBottom: 14, textAlign: 'left' }}>
      {tr("<1>Déménagement vers {vers}</1>{el2}", { vers: d.vers, el2: <div style={{ marginTop: 4 }}>{ETATS[suivi?.etat] || tr("Départ confirmé.")}</div> }, [<b />])}
      {suivi?.etat === 'termine' && (
        <div style={{ marginTop: 4 }}>{tr("Connectez-vous")} {site ? <>{tr("sur <1>{site}</1>", { site }, [<a href={site} target="_blank" rel="noreferrer" />])}</> : <>{tr("sur le serveur de {domaine}", { domaine: d.domaine })}</>} {tr("avec <1>{vers}</1> et votre mot de passe actuel.", { vers: d.vers }, [<b />])}</div>
      )}
      {(suivi?.etat === 'termine' || suivi?.etat === 'annule') && <button type="button" className="btn ghost" style={{ marginTop: 8 }} onClick={oublier}>{tr("Masquer")}</button>}
    </div>
  );
}
