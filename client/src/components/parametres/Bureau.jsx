// Paramètres → Application de bureau : serveur, démarrage, téléchargements, torrent.
// Rien ne s'affiche hors de l'application de bureau.
import { useEffect, useState } from 'react';
import Icon from '../Icon.jsx';
import { estAppBureau } from './outils.js';
import { tr } from '../../i18n.js';

export default function Bureau() {
  const isDesktop = estAppBureau();
  const [autoStart, setAutoStart] = useState(false);
  const [dlDir, setDlDir] = useState('');
  const [torrent, setTorrent] = useState({ enabled: false, retentionDays: 7, maxDownloads: 0 });
  useEffect(() => { if (isDesktop) window.cometDesktop.getAutoStart().then((v) => setAutoStart(!!v)).catch(() => {}); }, [isDesktop]);
  async function toggleAutoStart(v) { setAutoStart(v); try { const r = await window.cometDesktop.setAutoStart(v); setAutoStart(!!r); } catch { setAutoStart(!v); } }
  useEffect(() => { if (isDesktop && window.cometDesktop.downloads) window.cometDesktop.downloads.get().then((d) => setDlDir(d || '')).catch(() => {}); }, [isDesktop]);
  async function chooseDlDir() { try { setDlDir((await window.cometDesktop.downloads.choose()) || ''); } catch {} }
  async function clearDlDir() { try { await window.cometDesktop.downloads.clear(); setDlDir(''); } catch {} }
  useEffect(() => { if (isDesktop && window.cometDesktop.torrent) window.cometDesktop.torrent.get().then(setTorrent).catch(() => {}); }, [isDesktop]);
  async function saveTorrent(patch) { setTorrent((t) => ({ ...t, ...patch })); try { const r = await window.cometDesktop.torrent.set(patch); setTorrent(r); } catch {} }

  if (!isDesktop) return null;
  return (
    <>
        {/* Application de bureau : serveur utilisé */}
        {window.cometDesktop.serveur && (
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="globe" size={16} /> {tr("Serveur")}</div>
            <div className="setting-desc">{tr("Cette application est connectée à <1>{origin}</1>. Vous pouvez la relier à un autre serveur Crymios ; vos réglages de bureau sont conservés.", { origin: location.origin }, [<b />])}</div>
            <button className="btn ghost" style={{ marginTop: 10 }} onClick={() => window.cometDesktop.serveur.changer()}>{tr("Changer de serveur")}</button>
          </div>
        )}

        {/* Application de bureau : démarrage auto */}
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="comet" size={16} /> {tr("Démarrage")}</div>
            <div className="setting-desc">{tr("Lancer Crymios automatiquement à l'ouverture de session (utile pour rester joignable en visio/P2P).")}</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
              <input type="checkbox" checked={autoStart} onChange={(e) => toggleAutoStart(e.target.checked)} /> {tr("Démarrer Crymios au démarrage du PC")}
            </label>
          </div>

        {/* Application de bureau : répertoire de téléchargement */}
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="inbox" size={16} /> {tr("Téléchargements")}</div>
            <div className="setting-desc">{tr("Choisissez un dossier pour <1>ne plus avoir à indiquer l'emplacement</1> à chaque fichier téléchargé. Sinon, l'emplacement est demandé à chaque fois.", null, [<b />])}</div>
            {dlDir ? (
              <div className="card" style={{ marginTop: 10 }}>
                <div className="alias-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{tr("Dossier par défaut")}</div>
                    <div className="setting-desc" style={{ margin: 0, wordBreak: 'break-all' }}>{dlDir}</div>
                  </div>
                  <button className="icon-btn" onClick={chooseDlDir} title={tr("Changer")}>{tr("Changer")}</button>
                  <button className="icon-btn" onClick={clearDlDir} title={tr("Demander à chaque fois")}>{tr("Réinitialiser")}</button>
                </div>
              </div>
            ) : (
              <button className="btn" style={{ marginTop: 10 }} onClick={chooseDlDir}><Icon name="inbox" size={15} /> {tr("Choisir un dossier de téléchargement")}</button>
            )}
          </div>

        {/* Application de bureau : transfert par torrent (> 50 Mo) */}
          <div className="ss-section ss-bureau" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="flow" size={16} /> {tr("Transfert des gros fichiers (torrent)")}</div>
            <div className="setting-desc">{tr("Les fichiers de <1>plus de 50 Mo</1> sont partagés en <2>pair-à-pair (torrent chiffré)</2> depuis ce poste — jamais sur le serveur. À l'envoi, vous réglez la durée de conservation et un nombre maximal de téléchargements. <3>Le destinataire doit aussi avoir le client Crymios.</3>", null, [<b />, <b />, <b />])}</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13.5 }}>
              <input type="checkbox" checked={torrent.enabled} onChange={(e) => saveTorrent({ enabled: e.target.checked })} /> {tr("Activer le transfert par torrent")}
            </label>
            {torrent.enabled && (
              <div className="row2">
                <div className="field"><label>{tr("Conservation par défaut")}</label>
                  <select value={torrent.retentionDays} onChange={(e) => saveTorrent({ retentionDays: Number(e.target.value) })}>
                    <option value={1}>{tr("1 jour")}</option><option value={7}>{tr("7 jours")}</option><option value={30}>{tr("30 jours")}</option><option value={0}>{tr("Tant que l'app tourne")}</option>
                  </select>
                </div>
                <div className="field"><label>{tr("Téléchargements max (0 = illimité)")}</label>
                  <input type="number" min="0" value={torrent.maxDownloads} onChange={(e) => saveTorrent({ maxDownloads: Number(e.target.value) || 0 })} />
                </div>
              </div>
            )}
          </div>
    </>
  );
}
