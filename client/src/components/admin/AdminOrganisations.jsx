// Administration → Place des organisations : ce qu'occupent les fichiers et pièces jointes des
// membres de chaque organisation, et son plafond commun (services/attachment-storage.js).
// Le serveur ne voit que des blocs chiffrés : il les compte, il ne les lit pas.
import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { octets, Jauge } from './AdminStockage.jsx';
import { tr as trd, unite } from '../../i18n.js';

const GO = 1024 ** 3;

function Plafond({ org, parDefaut }) {
  if (org.limite > 0) return <>{octets(org.limite)}{org.parDefaut ? <span className="adm-muet"> {trd("(défaut)")}</span> : null}</>;
  if (org.parDefaut) return <span className="adm-muet">{trd("{v1} (défaut)", { v1: parDefaut > 0 ? octets(parDefaut) : 'aucun' })}</span>;
  return <span className="adm-muet">{trd("aucun")}</span>;
}

const SOURCES_SERVEUR = {
  disques: () => trd("la somme des places réglées pour les disques"),
  environnement: () => trd("la variable COMET_UPLOAD_TOTAL_QUOTA_BYTES"),
  defaut: () => trd("la valeur par défaut, faute de place réglée pour chaque disque"),
};

/** La place de chaque compte : réglée ici, ou toute la place du serveur. */
function PlaceParCompte({ etat, setEtat, setMsg }) {
  const [go, setGo] = useState(null);
  const [occupe, setOccupe] = useState(false);
  const fixeParVariable = etat.parCompteSource === 'environnement';
  async function regler(octetsVoulus) {
    setOccupe(true); setMsg(null);
    try {
      const r = await api.put('/admin/quota-compte', { octets: octetsVoulus });
      setEtat((e) => ({ ...e, ...r }));
      setGo(null);
      setMsg({ texte: trd("Place de chaque compte enregistrée : {v1}.", { v1: octets(r.parCompte) }) });
    } catch (e) { setMsg({ erreur: true, texte: e.message }); } finally { setOccupe(false); }
  }
  function enregistrer() {
    const n = Number(String(go).trim().replace(',', '.'));
    if (!String(go).trim() || !Number.isFinite(n) || n <= 0) { setMsg({ erreur: true, texte: trd("Indiquez une place en Go, plus grande que zéro.") }); return; }
    regler(Math.round(n * GO));
  }
  return (
    <section className="adm-carte" style={{ padding: '14px 16px', marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <strong>{trd("Place de chaque compte")}</strong>
        {go !== null ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <input className="input" style={{ width: 90 }} inputMode="decimal" autoFocus value={go} aria-label={trd("Place de chaque compte en Go")}
              onChange={(e) => setGo(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') enregistrer(); if (e.key === 'Escape') setGo(null); }} />
            {unite('Go')}
            <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={enregistrer}>{trd("Enregistrer")}</button>
            {etat.parCompteSource === 'administration' && <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={() => regler(null)}>{trd("Toute la place du serveur")}</button>}
            <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={() => setGo(null)}>{trd("Annuler")}</button>
          </span>
        ) : (
          <>
            <span>{octets(etat.parCompte)}</span>
            {etat.parCompteSource === 'serveur' && <span className="adm-muet">{trd("(toute la place du serveur)")}</span>}
            {fixeParVariable && <span className="adm-muet">{trd("(variable COMET_UPLOAD_USER_QUOTA_BYTES)")}</span>}
            {!fixeParVariable && <button type="button" className="adm-bouton-discret" onClick={() => { setMsg(null); setGo(String(+(etat.parCompte / GO).toFixed(2))); }}>{trd("Modifier")}</button>}
          </>
        )}
      </div>
      <div className="adm-muet" style={{ fontSize: 12.5, marginTop: 6 }}>
        {trd("Place du serveur : {v1}, d’après {v2}. Chaque compte la voit comme « Votre espace » dans ses Fichiers.", { v1: octets(etat.placeServeur), v2: (SOURCES_SERVEUR[etat.placeServeurSource] || SOURCES_SERVEUR.defaut)() })}
      </div>
    </section>
  );
}

export default function AdminOrganisations() {
  const [etat, setEtat] = useState(null);
  const [msg, setMsg] = useState(null);
  const [edition, setEdition] = useState(null); // { id, go }
  const [occupe, setOccupe] = useState(false);

  const charger = () => api.get('/admin/organisations').then(setEtat).catch((e) => setMsg({ erreur: true, texte: e.message }));
  useEffect(() => { charger(); }, []);

  async function regler(id, valeur) {
    setOccupe(true); setMsg(null);
    try {
      const org = await api.put(`/admin/organisations/${id}/quota`, { octets: valeur });
      setEtat((e) => ({ ...e, organisations: e.organisations.map((o) => (o.id === id ? org : o)) }));
      setEdition(null);
      setMsg({ texte: trd("Plafond enregistré pour {v1}. Il vaut pour les prochains envois ; rien de ce qui est déjà rangé n’est effacé.", { v1: org.nom || `l’organisation n° ${id}` }) });
    } catch (e) { setMsg({ erreur: true, texte: e.message }); } finally { setOccupe(false); }
  }
  function enregistrer() {
    const go = Number(String(edition.go).trim().replace(',', '.'));
    if (!String(edition.go).trim() || !Number.isFinite(go) || go <= 0) { setMsg({ erreur: true, texte: trd("Indiquez une place en Go, plus grande que zéro.") }); return; }
    regler(edition.id, Math.round(go * GO));
  }

  if (!etat) return msg ? <div className="alert">{msg.texte}</div> : <div className="adm-muet">{trd("Chargement…")}</div>;
  return (
    <>
      {msg && <div className={msg.erreur ? 'alert' : 'fichiers-info'} onClick={() => setMsg(null)}>{msg.texte}</div>}
      <PlaceParCompte etat={etat} setEtat={setEtat} setMsg={setMsg} />
      <section className="adm-carte">
        {etat.organisations.length === 0 ? (
          <div className="adm-muet adm-vide">{trd("Aucun compte de ce serveur ne fait partie d’une organisation.")}</div>
        ) : (
          <table className="adm-tableau">
            <thead><tr><th>{trd("Organisation")}</th><th>{trd("Membres")}</th><th style={{ width: '32%' }}>{trd("Place occupée")}</th><th>{trd("Plafond commun")}</th><th /></tr></thead>
            <tbody>
              {etat.organisations.map((o) => (
                <tr key={o.id}>
                  <td>
                    {o.nom || <span className="adm-muet">n° {o.id}</span>}{' '}
                    <span className="adm-etat neutre" title={o.origine === 'crymios' ? 'Entreprise créée dans Crymios' : 'Organisation importée'}>{o.origine === 'crymios' ? 'Crymios' : 'Importée'}</span>
                  </td>
                  <td>{o.membres}</td>
                  <td>
                    <div style={{ fontSize: 12.5, marginBottom: 4 }}>{octets(o.utilise)}{o.limite > 0 ? trd(" sur {v1}", { v1: octets(o.limite) }) : ''}</div>
                    {o.limite > 0 && <Jauge part={o.utilise / o.limite} />}
                  </td>
                  <td>
                    {edition?.id === o.id ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <input className="input" style={{ width: 90 }} inputMode="decimal" autoFocus value={edition.go} aria-label={trd("Plafond en Go")}
                          onChange={(e) => setEdition({ ...edition, go: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') enregistrer(); if (e.key === 'Escape') setEdition(null); }} />
                        {unite('Go')}
                      </span>
                    ) : <Plafond org={o} parDefaut={etat.parDefaut} />}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {edition?.id === o.id ? (
                      <>
                        <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={enregistrer}>{trd("Enregistrer")}</button>
                        {!o.parDefaut && <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={() => regler(o.id, null)} title={trd("Revenir au réglage du serveur")}>{trd("Défaut")}</button>}
                        {!(o.limite === 0 && !o.parDefaut) && <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={() => regler(o.id, 0)}>{trd("Aucun plafond")}</button>}
                        <button type="button" className="adm-bouton-discret" disabled={occupe} onClick={() => setEdition(null)}>{trd("Annuler")}</button>
                      </>
                    ) : (
                      <button type="button" className="adm-bouton-discret" onClick={() => { setMsg(null); setEdition({ id: o.id, go: o.limite > 0 ? String(+(o.limite / GO).toFixed(2)) : '' }); }}>{trd("Modifier")}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <p className="adm-intro">
        {trd("Un envoi qui ferait dépasser le plafond est refusé, et le membre voit le plafond commun dans ses Fichiers. La place suit les membres actuels : un compte qui quitte l’organisation emporte la sienne.{v1}{v2}", { v1: etat.parDefaut > 0 ? trd(" Sans réglage, une organisation a {v1} (réglage du serveur).", { v1: octets(etat.parDefaut) }) : trd(" Sans réglage, une organisation n’a pas de plafond commun."), v2: trd(" Chaque compte reste limité à sa propre place ({v1}).", { v1: octets(etat.parCompte) }) })}
      </p>
    </>
  );
}
