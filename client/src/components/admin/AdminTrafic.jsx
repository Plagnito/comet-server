// Administration → Vue d'ensemble : les données reçues et envoyées par le serveur, en Mo,
// sur 24 heures, 7 jours ou 30 jours (server/src/services/trafic.js). Le serveur compte les
// octets de ses connexions, heure par heure : jamais ce qu'ils contiennent ni à qui ils vont.
import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { Courbes, MiniCourbe, CarteGraphe, Pastille, TableauSerie, mo } from './graphiques.jsx';
import { tr as trd } from '../../i18n.js';

const PERIODES = [
  { jours: 1, libelle: () => trd("24 heures") },
  { jours: 7, libelle: () => trd("7 jours") },
  { jours: 30, libelle: () => trd("30 jours") },
];
const RECU = 'var(--serie-1)';
const ENVOYE = 'var(--serie-2)';

/** Le flux sur `jours` jours ; recharge quand `cle` change (bouton Actualiser). */
export function useTrafic(jours, cle = 0) {
  const [etat, setEtat] = useState(null);
  useEffect(() => {
    let vivant = true;
    api.get(`/admin/trafic?jours=${jours}`).then((r) => { if (vivant) setEtat(r); }).catch(() => { if (vivant) setEtat({ erreur: true }); });
    return () => { vivant = false; };
  }, [jours, cle]);
  return etat;
}

/** Ce qui entre et sort : celui des visiteurs, plus celui du serveur vers Internet. */
export const total = (p, sens) => (sens === 'recus' ? p.recus + p.internetRecus : p.envoyes + p.internetEnvoyes);
export const avecTotaux = (points) => points.map((p) => ({ ...p, entre: total(p, 'recus'), sort: total(p, 'envoyes') }));

export function MiniTrafic({ trafic, sens }) {
  if (!trafic?.points) return null;
  return <MiniCourbe points={avecTotaux(trafic.points)} cle={sens === 'recus' ? 'entre' : 'sort'} couleur={sens === 'recus' ? RECU : ENVOYE} />;
}

export default function CarteTrafic({ cle }) {
  const [jours, setJours] = useState(1);
  const trafic = useTrafic(jours, cle);
  const parJour = jours > 2;
  const points = trafic?.points ? avecTotaux(trafic.points) : [];
  const t = trafic?.totaux;
  const choix = (
    <span className="adm-segments" role="group" aria-label={trd("Période")}>
      {PERIODES.map((p) => (
        <button key={p.jours} type="button" className="adm-bouton-discret" aria-pressed={jours === p.jours}
          style={jours === p.jours ? { fontWeight: 600, color: 'var(--text)' } : undefined} onClick={() => setJours(p.jours)}>{p.libelle()}</button>
      ))}
    </span>
  );
  return (
    <CarteGraphe titre={trd("Données reçues et envoyées")} actions={choix}
      legende={t && <>
        <Pastille couleur={RECU} libelle={trd("Reçues")} valeur={mo(t.recus + t.internetRecus)} />
        <Pastille couleur={ENVOYE} libelle={trd("Envoyées")} valeur={mo(t.envoyes + t.internetEnvoyes)} />
      </>}
      tableau={trafic?.points && <TableauSerie parJour={parJour} points={points} colonnes={[
        { cle: 'recus', libelle: trd("Reçu des visiteurs"), format: mo },
        { cle: 'envoyes', libelle: trd("Envoyé aux visiteurs"), format: mo },
        { cle: 'internetRecus', libelle: trd("Reçu d’Internet"), format: mo },
        { cle: 'internetEnvoyes', libelle: trd("Envoyé vers Internet"), format: mo },
      ]} />}>
      {!trafic ? <div className="adm-muet adm-vide">{trd("Chargement…")}</div>
        : trafic.erreur ? <div className="adm-muet adm-vide">{trd("Le flux n’a pas pu être lu.")}</div>
          : <>
            <Courbes points={points} parJour={parJour} format={mo} formatAxe={mo} series={[
              { cle: 'entre', libelle: trd("Reçues"), couleur: RECU },
              { cle: 'sort', libelle: trd("Envoyées"), couleur: ENVOYE },
            ]} />
            <p className="adm-muet" style={{ fontSize: 12.5, margin: '8px 2px 0' }}>
              {trd("Par {v1}. Dont échanges du serveur avec Internet (autres serveurs, relève du courrier externe, notifications) : {v2} reçus, {v3} envoyés. Compté sur les connexions, en-têtes compris : ni contenu ni adresse.", {
                v1: parJour ? trd("jour") : trd("heure"), v2: mo(t.internetRecus), v3: mo(t.internetEnvoyes),
              })}
            </p>
          </>}
    </CarteGraphe>
  );
}
