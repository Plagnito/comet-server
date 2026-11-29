// Box maison, étape 4, côté INVITÉ (Paramètres → Confidentialité → Box maison) : accepter
// l'invitation d'un proche qui a une box, voir où en sont la relève et la sauvegarde, reprendre
// la réception sur cet appareil, arrêter.
// Rien ne s'affiche si le dépôt opaque n'est pas actif sur ce serveur.
import { useEffect, useState } from 'react';
import { useAuth } from '../auth.jsx';
import {
  depotDisponible, carnetInvite, accepterInvitation, quitterInvite, releverInvite,
  derniereReleve, suivreInvite, etatSauvegarde, remplaceLe, carnetAuServeur, reprendreInvite,
} from '../invite-app.js';
import Icon from './Icon.jsx';

const heure = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
const pluriel = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;

/** Ce que la dernière relève a rencontré, en une phrase (ou rien si tout s'est bien passé). */
function souci(releve) {
  if (!releve) return null;
  if (releve.echec) return `La dernière relève a échoué : ${releve.echec}`;
  const box = (releve.erreurs || []).filter((e) => e.ou === 'box');
  if (!box.length) return null;
  if (box.some((e) => e.statut === 503)) return 'La box de votre proche est hors ligne : vos messages vous attendent au serveur, en secours, le temps qu’elle revienne.';
  if (box.some((e) => e.statut === 404 || e.statut === 410)) return 'La box de votre proche ne vous accueille plus (invitation retirée, ou box fermée aux invités). Vos correspondants vous écrivent de nouveau par le serveur.';
  if (box.some((e) => e.statut === 429)) return 'La box de votre proche limite le nombre de demandes : la relève reprendra dans une minute.';
  return 'La box de votre proche n’a pas répondu à la dernière relève.';
}

/** Où en est la sauvegarde chez le proche, en une phrase. */
function phraseSauvegarde(carnet, s) {
  if (!carnet.sauvegarde) {
    if (s.statut === 501) return { alerte: true, texte: 'La box de votre proche ne sait pas encore garder de sauvegarde (elle doit se mettre à jour). Vos messages ne sont pour l’instant que sur cet appareil.' };
    return { alerte: true, texte: 'Pas encore de sauvegarde chez votre proche : vos messages ne sont pour l’instant que sur cet appareil. Nouvel essai à la prochaine relève.' };
  }
  if (s.statut === 507) return { alerte: true, texte: 'L’espace que votre proche vous prête est plein : les nouveaux messages ne sont plus sauvegardés. Supprimez-en, ou demandez-lui plus de place.' };
  if (s.statut === 404 || s.statut === 410) return { alerte: true, texte: 'Votre sauvegarde chez votre proche n’existe plus (invitation retirée).' };
  if (s.statut === 503) return { alerte: false, texte: 'Sauvegarde en pause : la box de votre proche est hors ligne.' };
  const morceaux = ['Une copie chiffrée de vos messages est gardée chez votre proche'];
  if (s.le) morceaux.push(`(dernier passage : ${heure(s.le)})`);
  let texte = `${morceaux.join(' ')}.`;
  if (s.enAttente) texte += ` ${pluriel(s.enAttente, 'message attend', 'messages attendent')} le prochain passage.`;
  if (s.tropGros) texte += ` ${pluriel(s.tropGros, 'message trop volumineux n’est', 'messages trop volumineux ne sont')} que sur cet appareil.`;
  return { alerte: false, texte };
}

export default function RecevoirChezUnProche() {
  const { user, privateKey } = useAuth();
  const moi = user?.email || '';
  const [dispo, setDispo] = useState(false);
  const [carnet, setCarnet] = useState(() => carnetInvite(moi));
  const [releve, setReleve] = useState(() => derniereReleve(moi));
  const [sauvegarde, setSauvegarde] = useState(() => etatSauvegarde(moi));
  const [ailleurs, setAilleurs] = useState(null); // carnet gardé au serveur pour un autre appareil
  const [texte, setTexte] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { depotDisponible().then(setDispo); }, []);
  useEffect(() => suivreInvite(() => {
    setCarnet(carnetInvite(moi)); setReleve(derniereReleve(moi)); setSauvegarde(etatSauvegarde(moi));
  }), [moi]);
  // Sans carnet ici : le compte reçoit-il chez un proche sur un autre appareil ?
  useEffect(() => {
    if (!dispo || carnet) { setAilleurs(null); return; }
    let vivant = true;
    carnetAuServeur().then((c) => { if (vivant) setAilleurs(c); });
    return () => { vivant = false; };
  }, [dispo, carnet]);

  async function faire(fn) {
    setBusy(true); setMsg('');
    try { await fn(); } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  }
  const accepter = () => faire(async () => {
    if (ailleurs && !window.confirm('Votre compte reçoit déjà chez un proche sur un autre appareil. En acceptant cette invitation ici, cet autre appareil cessera de recevoir. Continuer ?')) return;
    await accepterInvitation(texte, moi);
    setTexte('');
    setMsg('Invitation acceptée. Vos correspondants recevront le droit de vous écrire chez votre proche dans le prochain message que vous leur enverrez.');
  });
  const reprendre = () => faire(async () => {
    if (!window.confirm('Recevoir désormais chez votre proche sur CET appareil ? L’autre appareil cessera de recevoir (les messages qu’il a déjà gardent restent sur lui). Vos messages sauvegardés seront copiés ici.')) return;
    const r = await reprendreInvite(moi, privateKey, { progres: (n) => setMsg(`Relecture de la sauvegarde : ${pluriel(n, 'message', 'messages')}…`) });
    setMsg(r.statut
      ? `Réception reprise, mais la sauvegarde n’a pas pu être relue entièrement (${r.statut}) : nouvel essai possible plus tard.`
      : `Réception reprise sur cet appareil. ${pluriel(r.restaures, 'message retrouvé', 'messages retrouvés')} dans la sauvegarde.`);
  });
  const relever = () => faire(async () => {
    const r = await releverInvite(moi);
    setMsg(r?.nouveaux ? `${r.nouveaux} nouveau${r.nouveaux > 1 ? 'x' : ''} message${r.nouveaux > 1 ? 's' : ''}.` : 'Rien de nouveau.');
  });
  const quitter = () => faire(async () => {
    if (!window.confirm('Ne plus recevoir chez ce proche ? Ce qui y attend encore est relevé d’abord, puis vos boîtes chez lui sont fermées, et votre sauvegarde chez lui est effacée. Les messages déjà reçus restent sur cet appareil ; vos correspondants vous écriront de nouveau par le serveur.')) return;
    await quitterInvite(moi);
    setMsg('Vous ne recevez plus chez ce proche.');
  });

  if (!dispo && !carnet) return null;
  const n = Object.keys(carnet?.correspondants || {}).length;
  const probleme = souci(releve);
  const remplace = !carnet && remplaceLe(moi);
  const phrase = carnet ? phraseSauvegarde(carnet, sauvegarde) : null;

  return (
    <div style={{ marginTop: 14 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>Recevoir chez un proche</div>
      {!carnet ? (
        <>
          {remplace && (
            <div className="encart-etat alerte" role="status">
              <Icon name="alert" size={16} />
              <div>Depuis le {heure(remplace)}, un autre appareil de votre compte reçoit chez votre proche : celui-ci a cessé de
                recevoir. Les messages qu’il avait déjà reçus y restent (Courrier → Reçus chez un proche).</div>
            </div>
          )}
          {ailleurs && (
            <div className="encart-etat accent" role="status" style={{ marginBottom: 8 }}>
              <Icon name="inbox" size={16} />
              <div>
                <b>Votre compte reçoit chez un proche sur un autre appareil</b> (mis à jour le {heure(String(ailleurs.majLe).replace(' ', 'T') + 'Z')}).
                {' '}Si cet appareil est perdu ou remplacé, reprenez la réception ici : vos messages sauvegardés chez votre proche
                y seront copiés, et vos correspondants continueront de vous écrire sans rien changer.
                <div className="conservation-actions">
                  <button className="btn" disabled={busy || !privateKey} onClick={reprendre}><Icon name="check" size={15} /> Reprendre sur cet appareil</button>
                </div>
              </div>
            </div>
          )}
          <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
            Sans box à vous, vous pouvez recevoir votre courrier chez celle d’un proche qui vous a invité. Il vous
            arrive chiffré pour cet appareil : sa box le garde sans pouvoir le lire, jusqu’à ce que cet appareil le
            relève, puis en garde une sauvegarde chiffrée que lui non plus ne peut pas lire. Elle voit en revanche
            combien de correspondants vous avez, quand ils vous écrivent et ce que pèse votre sauvegarde : n’acceptez
            que l’invitation de quelqu’un en qui vous avez confiance.
          </div>
          <textarea className="input" rows={3} style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
            placeholder="Collez ici l’invitation (elle commence par comet-invitation:1:)"
            value={texte} onChange={(e) => setTexte(e.target.value)} aria-label="Texte de l’invitation" />
          <div className="conservation-actions">
            <button className="btn" disabled={busy || !texte.trim()} onClick={accepter}><Icon name="check" size={15} /> Accepter l’invitation</button>
          </div>
        </>
      ) : (
        <>
          <div className={`encart-etat ${probleme ? 'alerte' : 'accent'}`} role="status">
            <Icon name={probleme ? 'alert' : 'check'} size={16} />
            <div>
              <b>Cet appareil reçoit chez un proche</b> depuis le {heure(carnet.accepteLe)}.
              {' '}{n === 0
                ? 'Aucun correspondant n’a encore le droit de vous y écrire : il le recevra dans le prochain message que vous lui enverrez.'
                : `${n} correspondant${n > 1 ? 's ont' : ' a'} le droit de vous y écrire.`}
              {releve?.le && <><br />Dernière relève : {heure(releve.le)}.</>}
              {probleme && <><br />{probleme}</>}
              <br />Ces messages sont gardés sur cet appareil (Courrier → Reçus chez un proche), pas sur vos autres
              appareils. Un appareil perdu ou remplacé peut reprendre la réception depuis ce même écran.
            </div>
          </div>
          {phrase && (
            <div className={`encart-etat ${phrase.alerte ? 'alerte' : 'accent'}`} role="status" style={{ marginTop: 6 }}>
              <Icon name={phrase.alerte ? 'alert' : 'lock'} size={16} />
              <div>{phrase.texte}</div>
            </div>
          )}
          <div className="conservation-actions">
            <button className="btn ghost" disabled={busy} onClick={relever}><Icon name="inbox" size={15} /> Relever maintenant</button>
            <button className="btn ghost" disabled={busy} onClick={quitter}>Ne plus recevoir chez ce proche</button>
          </div>
        </>
      )}
      {msg && <div className="setting-desc" style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}
