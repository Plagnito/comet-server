import { useEffect, useState } from 'react';
import Icon from './Icon.jsx';
import HabillagePartage from './HabillagePartage.jsx';
import { lireLien, ouvrirLien, telechargerLien } from '../fichiers-box.js';
import { tr, locale, unite } from '../i18n.js';

// Page PUBLIQUE d'un fichier partagé depuis une box maison (`/f/<relais>/<id>#<clé>`).
// Sans compte : le fichier se télécharge depuis la box de l'expéditeur, à travers le serveur,
// et se déchiffre ici. La clé reste dans le fragment du lien, que le navigateur n'envoie pas.
const taille = (o) => (o >= 1024 ** 3 ? `${(o / 1024 ** 3).toFixed(1)} ${unite('Go')}` : o >= 1048576 ? `${(o / 1048576).toFixed(1)} ${unite('Mo')}` : `${Math.max(1, Math.round(o / 1024))} ${unite('Ko')}`);

export default function FichierPartage() {
  const [lien] = useState(() => lireLien(window.location.href));
  const [info, setInfo] = useState(null);
  const [erreur, setErreur] = useState(lien ? '' : tr("Ce lien est incomplet : il lui manque la clé qui suit le « # ». Demandez à son expéditeur de vous le renvoyer en entier."));
  const [progres, setProgres] = useState(null);

  useEffect(() => {
    if (!lien) return;
    ouvrirLien(lien).then(setInfo).catch((e) => setErreur(e.status === 503
      ? tr("La box qui sert ce fichier est éteinte pour l’instant. Réessayez plus tard.")
      : e.status === 404 ? tr("Ce fichier n’existe plus : il a expiré ou son expéditeur l’a retiré.") : e.message));
  }, [lien]);

  async function telecharger() {
    setErreur('');
    setProgres(0);
    try {
      const { blob, nom } = await telechargerLien(lien, { surProgres: (a, b) => setProgres(Math.round((100 * a) / b)) });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = nom; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setProgres(100);
    } catch (e) { setErreur(e.message); setProgres(null); }
  }

  return (
    <HabillagePartage>
      <div className="conf-card partage-fichiers-carte">
        <div className="conf-ico"><Icon name={erreur ? 'alert' : 'download'} size={30} /></div>
        {!info && !erreur && <p>{tr("Ouverture du lien…")}</p>}
        {info && (
          <>
            <h2 style={{ wordBreak: 'break-word' }}>{info.nom}</h2>
            <p>{tr("{v1} · disponible jusqu’au {v2}", { v1: taille(info.taille), v2: new Date(`${info.expireLe}Z`).toLocaleDateString(locale(), { day: 'numeric', month: 'long' }) })}</p>
            <button className="btn" onClick={telecharger} disabled={progres !== null && progres < 100}>
              <Icon name="download" size={16} /> {progres === null ? tr("Télécharger") : progres < 100 ? tr("Téléchargement… {progres} %", { progres }) : tr("Téléchargé")}
            </button>
          </>
        )}
        {erreur && <p role="alert">{erreur}</p>}
        <p style={{ marginTop: 20, fontSize: 12.5 }}>
          <Icon name="lock" size={13} /> {tr("Ce fichier est hébergé chez son expéditeur, sur sa box Crymios. Il est chiffré de bout en bout : la clé est dans le lien et n’est envoyée à personne, ni au serveur, ni à la box.")}
        </p>
      </div>
    </HabillagePartage>
  );
}
