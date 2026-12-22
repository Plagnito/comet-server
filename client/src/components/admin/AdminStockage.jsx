// Administration → Stockage : les disques où le serveur range les fichiers et pièces jointes
// (docs/stockage-et-fichiers.md, lot 1). Rapides : reçoivent tout ; lents : reçoivent ce qu'on
// ne lit plus. Le serveur ne voit que des blocs chiffrés : il les place, il ne les lit pas.
import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import Icon from '../Icon.jsx';
import { tr as trd, locale, unite } from '../../i18n.js';

export const octets = (o) => {
  if (o == null) return '—';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'].map(unite);
  let v = o; let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toLocaleString(locale(), { maximumFractionDigits: v < 10 && i ? 1 : 0 })} ${u[i]}`;
};
const GO = 1024 ** 3;

/** Place utilisable d'un volume : sa limite si elle est réglée, sinon le disque entier. */
export function capacite(v) {
  if (v.place > 0) return v.place;
  if (v.total != null) return v.occupe + v.reserve + (v.libre ?? 0);
  return null;
}

export function Jauge({ part }) {
  const p = Math.max(0, Math.min(1, part || 0));
  return <div className={`adm-jauge${p > 0.95 ? ' plein' : p > 0.8 ? ' haut' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p * 100)}><span style={{ width: `${p * 100}%` }} /></div>;
}

export default function AdminStockage({ surChange }) {
  const [etat, setEtat] = useState(null);
  const [brouillon, setBrouillon] = useState(null); // { apresJours, volumes: [...] } en cours d'édition
  const [msg, setMsg] = useState(null);
  const [occupe, setOccupe] = useState(false);

  const charger = () => api.get('/admin/volumes').then((e) => { setEtat(e); surChange?.(e); }).catch((e) => setMsg({ erreur: true, texte: e.message }));
  useEffect(() => { charger(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!etat) return msg ? <div className="alert">{msg.texte}</div> : <div className="adm-muet">{trd("Chargement…")}</div>;
  const modifiable = etat.source !== 'environnement';

  function editer() {
    setMsg(null);
    setBrouillon({
      apresJours: etat.apresJours,
      courrierApresJours: etat.courrierApresJours || 0,
      volumes: etat.volumes.map((v) => ({ id: v.id, chemin: v.id === 'principal' ? undefined : v.chemin, type: v.type, placeGo: v.place ? String(+(v.place / GO).toFixed(2)) : '', existant: true })),
    });
  }
  async function enregistrer() {
    setOccupe(true); setMsg(null);
    try {
      const corps = {
        apresJours: Number(brouillon.apresJours) || 0,
        // Toujours renvoyé : absent, le serveur le remettrait à 0 et le courrier cesserait d'être rangé.
        courrierApresJours: Number(brouillon.courrierApresJours) || 0,
        volumes: brouillon.volumes.map((v) => ({
          id: v.id.trim(), type: v.type, place: v.placeGo ? Math.round(Number(String(v.placeGo).replace(',', '.')) * GO) : 0,
          ...(v.id === 'principal' ? {} : { chemin: v.chemin.trim() }),
        })),
      };
      await api.put('/admin/volumes', corps);
      setBrouillon(null); setMsg({ texte: trd("Réglage enregistré. Les nouveaux fichiers suivent ce réglage tout de suite.") });
      charger();
    } catch (e) { setMsg({ erreur: true, texte: e.message }); } finally { setOccupe(false); }
  }
  async function hierarchiser() {
    setOccupe(true); setMsg(null);
    try {
      const r = await api.post('/admin/volumes/hierarchiser', {});
      const courrier = r.courrier?.deplaces ? trd(", {deplaces} message(s) archivé(s)", { deplaces: r.courrier.deplaces }) : '';
      const echecs = (r.echecs?.length || 0) + (r.courrier?.echecs?.length || 0);
      setMsg({ texte: trd("{v1} fichier(s) déplacé(s) vers les disques lents{courrier}{v3}.", { v1: r.deplaces ?? 0, courrier, v3: echecs ? `, ${echecs} échec(s)` : '' }) });
      charger();
    } catch (e) { setMsg({ erreur: true, texte: e.message }); } finally { setOccupe(false); }
  }
  async function rapatrier(id) {
    setOccupe(true); setMsg(null);
    try {
      const r = await api.post(`/admin/volumes/${encodeURIComponent(id)}/rapatrier-courrier`, {});
      setMsg(r.echecs?.length || r.raison
        ? { erreur: true, texte: trd("{rapatries} message(s) ramené(s) ; {v2}.", { rapatries: r.rapatries, v2: r.raison || `${r.echecs.length} n’ont pas pu l’être` }) }
        : { texte: trd("{rapatries} message(s) ramené(s) dans la base principale. Le disque peut maintenant être retiré s’il ne porte plus de fichiers.", { rapatries: r.rapatries }) });
      charger();
    } catch (e) { setMsg({ erreur: true, texte: e.message }); } finally { setOccupe(false); }
  }
  const courrierDe = (id) => etat.courrier?.volumes?.find((c) => c.volume === id);
  const maj = (i, champ, valeur) => setBrouillon((b) => ({ ...b, volumes: b.volumes.map((v, j) => (j === i ? { ...v, [champ]: valeur } : v)) }));

  return (
    <>
      {msg && <div className={msg.erreur ? 'alert' : 'fichiers-info'} onClick={() => setMsg(null)}>{msg.texte}</div>}

      <section className="adm-carte">
        <div className="adm-carte-tete">
          <h3>{trd("Disques")}</h3>
          <div className="adm-carte-actions">
            <button type="button" className="adm-bouton-discret" onClick={hierarchiser} disabled={occupe || !etat.volumes.some((v) => v.type === 'lent')}
              title={etat.volumes.some((v) => v.type === 'lent') ? trd("Déplacer maintenant ce qui n’a pas été lu depuis longtemps") : trd("Aucun disque lent")}>
              {trd("Déplacer vers les disques lents")}
            </button>
            {modifiable && !brouillon && <button type="button" className="adm-bouton-discret" onClick={editer}>{trd("Modifier")}</button>}
          </div>
        </div>

        {!brouillon && etat.volumes.map((v) => {
          const cap = capacite(v);
          return (
            <div key={v.id} className="adm-volume">
              <div className="adm-volume-nom">
                <Icon name="folder" size={15} /> {v.id}
                <span className="adm-etat neutre">{v.type}</span>
                {v.disponible ? <span className="adm-etat ok">{trd("branché")}</span> : <span className="adm-etat ko">{trd("absent")}</span>}
              </div>
              <div className="adm-muet" style={{ fontSize: 12.5, textAlign: 'right' }}>
                {octets(v.occupe)}{cap ? trd(" sur {v1}", { v1: octets(cap) }) : ''}{v.reserve ? trd(" · {v1} en cours d’envoi", { v1: octets(v.reserve) }) : ''}
              </div>
              <div style={{ gridColumn: '1 / -1' }}><Jauge part={cap ? (v.occupe + v.reserve) / cap : 0} /></div>
              <div className="adm-volume-detail">
                {trd("<1>{chemin}</1> · {fichiers} fichier(s){v3}{v4}{v5}{v6}", { chemin: v.chemin, fichiers: v.fichiers, v3: v.place ? trd(" · limité à {v1}", { v1: octets(v.place) }) : trd(" · tout le disque"), v4: v.libre != null ? trd(" · {v1} libres sur le disque", { v1: octets(v.libre) }) : '', v5: v.aEffacer ? trd(" · {aEffacer} à effacer à son retour", { aEffacer: v.aEffacer }) : '', v6: courrierDe(v.id) ? ` · courrier : ${courrierDe(v.id).messages} message(s), ${octets(courrierDe(v.id).octets)}` : '' }, [<code />])}
                {courrierDe(v.id) && (
                  <button type="button" className="adm-bouton-discret" style={{ marginLeft: 8 }} disabled={occupe || !v.disponible}
                    title={trd("Remettre le contenu de ces messages dans la base principale, par exemple avant de retirer ce disque")}
                    onClick={() => rapatrier(v.id)}>{trd("Rapatrier le courrier")}</button>
                )}
              </div>
            </div>
          );
        })}

        {brouillon && (
          <div className="adm-edition">
            <table className="adm-tableau">
              <thead><tr><th>{trd("Identifiant")}</th><th>{trd("Dossier")}</th><th>{trd("Type")}</th><th>{trd("Limite (Go, vide = tout)")}</th><th /></tr></thead>
              <tbody>
                {brouillon.volumes.map((v, i) => (
                  <tr key={i}>
                    <td>{v.existant ? <code>{v.id}</code> : <input className="input" value={v.id} placeholder={trd("archives")} onChange={(e) => maj(i, 'id', e.target.value)} />}</td>
                    <td>{v.id === 'principal' ? <span className="adm-muet">{trd("réglé par COMET_ATTACHMENTS_DIR")}</span>
                      : v.existant ? <code>{v.chemin}</code>
                        : <input className="input" value={v.chemin || ''} placeholder="/mnt/disque/crymios" onChange={(e) => maj(i, 'chemin', e.target.value)} />}</td>
                    <td>
                      <select className="input" value={v.type} onChange={(e) => maj(i, 'type', e.target.value)}>
                        <option value="rapide">{trd("rapide")}</option><option value="lent">{trd("lent")}</option>
                      </select>
                    </td>
                    <td><input className="input" inputMode="decimal" value={v.placeGo} onChange={(e) => maj(i, 'placeGo', e.target.value)} /></td>
                    <td>{v.id !== 'principal' && (
                      <button type="button" className="icon-btn" title={trd("Retirer ce disque (refusé s’il contient encore des fichiers)")}
                        onClick={() => setBrouillon((b) => ({ ...b, volumes: b.volumes.filter((_, j) => j !== i) }))}><Icon name="trash" size={15} /></button>
                    )}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="adm-filtre" style={{ marginTop: 12, flexWrap: 'wrap' }}>
              <button type="button" className="btn ghost" onClick={() => setBrouillon((b) => ({ ...b, volumes: [...b.volumes, { id: '', chemin: '', type: 'lent', placeGo: '' }] }))}>
                <Icon name="plus" size={15} /> {trd("Ajouter un disque")}
              </button>
              <label className="adm-muet" style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
                {trd("Vers un disque lent après{el1}jours sans lecture (0 = jamais)", { el1: <input className="input" style={{ width: 80 }} inputMode="numeric" value={brouillon.apresJours} onChange={(e) => setBrouillon((b) => ({ ...b, apresJours: e.target.value }))} /> })}
              </label>
              <label className="adm-muet" style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
                {trd("Courrier vers un disque lent après{el1}jours (0 = jamais)", { el1: <input className="input" style={{ width: 80 }} inputMode="numeric" value={brouillon.courrierApresJours}
                  disabled={etat.courrier && !etat.courrier.possible}
                  onChange={(e) => setBrouillon((b) => ({ ...b, courrierApresJours: e.target.value }))} /> })}
              </label>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn ghost" onClick={() => setBrouillon(null)} disabled={occupe}>{trd("Annuler")}</button>
              <button type="button" className="btn" onClick={enregistrer} disabled={occupe}>{trd("Enregistrer")}</button>
            </div>
            <p className="adm-intro" style={{ marginTop: 10 }}>
              {trd("Le dossier d’un nouveau disque doit déjà exister : le serveur ne le crée jamais, pour ne pas écrire sur le disque système quand un disque est débranché. Un disque qui contient des fichiers ne peut être ni retiré ni déplacé.")}
            </p>
          </div>
        )}
      </section>

      <p className="adm-intro">
        {modifiable
          ? <>{trd("Réglage enregistré dans le fichier <1>volumes.json</1> du serveur.", null, [<code />])} </>
          : <>{trd("Réglé par la variable <1>COMET_VOLUMES</1> sur le serveur : il se modifie là-bas, pas ici.", null, [<code />])} </>}
        {trd("Plusieurs disques répartissent les fichiers, ils ne les dupliquent pas : une copie de sécurité reste à faire ailleurs.{v1}", { v1: etat.apresJours ? trd(" Un fichier non lu depuis {apresJours} jours passe sur un disque lent (passage toutes les 6 heures).", { apresJours: etat.apresJours }) : trd(" Aucun déplacement automatique vers un disque lent.") })}
      </p>
      <p className="adm-intro">
        {etat.courrier && !etat.courrier.possible
          ? trd("Le courrier ne peut pas être rangé sur un disque lent avec cette version de Node : il reste dans la base principale.")
          : etat.courrierApresJours
            ? trd("Le contenu des messages de plus de {courrierApresJours} jours part sur un disque lent ; leur objet, leurs destinataires et leur place dans la boîte restent ici. Si ce disque est absent, la boîte s’affiche quand même, mais ces messages ne s’ouvrent plus jusqu’à son retour. La recherche ne lit pas leur texte, seulement leur objet.", { courrierApresJours: etat.courrierApresJours })
            : trd("Le courrier reste dans la base principale.")}
      </p>
    </>
  );
}
