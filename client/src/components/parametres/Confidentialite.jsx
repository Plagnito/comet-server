// Paramètres → Confidentialité : ce que le serveur voit, images des messages, annuaire.
import { useState } from 'react';
import { api } from '../../api.js';
import { useAuth } from '../../auth.jsx';
import { expediteursDeConfiance, imagesAutoActif, retirerConfiance, setImagesAuto } from '../MailHtmlView.jsx';
import Icon from '../Icon.jsx';
import { tr } from '../../i18n.js';

/** Tableau de bord : ce que le serveur voit et ne voit pas. */
export function CeQueLeServeurVoit() {
  return (
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="shield" size={16} /> {tr("Confidentialité — ce que le serveur voit")}</div>
          <div className="privacy-grid">
            <div className="priv ok"><Icon name="check" size={15} /> {tr("Contenu des mails : <1>chiffré de bout en bout</1> (serveur aveugle)", null, [<b />])}</div>
            <div className="priv ok"><Icon name="check" size={15} /> {tr("Pièces jointes (en ligne) : <1>P2P</1> — jamais sur le serveur", null, [<b />])}</div>
            <div className="priv ok"><Icon name="check" size={15} /> {tr("Coffre-fort & brouillons : <1>chiffrés</1>", null, [<b />])}</div>
            <div className="priv ok"><Icon name="check" size={15} /> {tr("Clé privée : <1>jamais transmise en clair</1>", null, [<b />])}</div>
            <div className="priv warn"><Icon name="clock" size={15} /> {tr("Métadonnées (expéditeur, destinataires, date) : <1>visibles du serveur</1>", null, [<b />])}</div>
            <div className="priv warn"><Icon name="clock" size={15} /> {tr("Pièces jointes (hors ligne) : <1>stockées chiffrées</1> jusqu'à récupération", null, [<b />])}</div>
          </div>
        </div>
  );
}

/** Images distantes des courriers : réglage local à cet appareil (il n'a aucun sens côté
 *  serveur — c'est le navigateur qui émet, ou non, la requête). */
export function ImagesMessages() {
  const [imgAuto, setImgAuto] = useState(imagesAutoActif);
  function toggleImgAuto(v) { setImagesAuto(v); setImgAuto(v); }
  const [trusted, setTrusted] = useState(expediteursDeConfiance);
  return (
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="shield" size={16} /> {tr("Images des messages")}</div>
          <div className="setting-desc">
            {tr("Un courrier commercial contient souvent une image invisible d'un pixel. La charger ne change rien à ce que vous voyez, mais elle signale à son expéditeur que le message a été <1>ouvert</1>, quand, et combien de fois. Tant qu'elle est bloquée, personne n'apprend que vous avez lu.", null, [<b />])}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={imgAuto} onChange={(e) => toggleImgAuto(e.target.checked)} /> {tr("Charger les images automatiquement")}
          </label>
          <div className="setting-desc" style={{ margin: 0 }}>
            {tr("Désactivé (recommandé), chaque message vous demande la permission et <1>nomme les sites</1> qui seront contactés. Le choix vaut pour ce message-là seulement — sauf pour les expéditeurs ci-dessous. Ce réglage ne concerne que cet appareil.", null, [<b />])}
          </div>

          <div className="setting-title" style={{ marginTop: 16 }}>{tr("Expéditeurs toujours affichés")}</div>
          <div className="setting-desc">
            {tr("Ceux pour qui vous avez choisi <1>« Toujours afficher les images de cet expéditeur »</1> en lisant un message. Leurs images se chargent sans vous redemander — mais seulement depuis les sites que leurs messages désignent. À savoir : <2>l'adresse d'un expéditeur n'est pas authentifiée</2>, n'importe qui peut l'écrire dans un message.", null, [<i />, <b />])}
          </div>
          {trusted.length === 0 ? (
            <div className="setting-desc" style={{ margin: '8px 0 0', fontStyle: 'italic' }}>{tr("Aucun pour le moment.")}</div>
          ) : (
            <div className="list" style={{ marginTop: 8 }}>
              {trusted.map((e) => (
                <div key={e} className="setting-row" style={{ padding: '6px 0' }}>
                  <div style={{ flex: 1, minWidth: 0, fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis' }}>{e}</div>
                  <button className="btn ghost" onClick={() => setTrusted(retirerConfiance(e))}>{tr("Retirer")}</button>
                </div>
              ))}
            </div>
          )}
        </div>
  );
}

/** Apparaître (ou non) dans l'annuaire d'entreprise. */
export function Annuaire() {
  const { user, refreshUser } = useAuth();
  const [listed, setListed] = useState(user.listed !== false);
  async function toggleListed(v) { setListed(v); try { const r = await api.patch('/auth/profile', { listed: v }); setListed(r.user.listed); await refreshUser(); } catch { setListed(!v); } }
  return (
        <div className="ss-section ss-confidentialite" style={{ marginTop: 20 }}>
          <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="building" size={16} /> {tr("Annuaire d'entreprise")}</div>
          <div className="setting-desc">{tr("Par défaut, les nouveaux comptes n'apparaissent pas dans l'annuaire ni dans la recherche de collègues. On peut toujours vous écrire si l'on connaît votre adresse exacte.")}</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
            <input type="checkbox" checked={listed} onChange={(e) => toggleListed(e.target.checked)} /> {tr("Apparaître dans l'annuaire d'entreprise")}
          </label>
        </div>
  );
}
