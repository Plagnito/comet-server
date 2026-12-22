import { useState } from 'react';
import Icon from './Icon.jsx';
import { LienFichiers } from './LiensFichiers.jsx';
import HabillagePartage from './HabillagePartage.jsx';
import { lireLienFichiers } from '../fichiers-chiffres.js';
import { tr } from '../i18n.js';

// Page PUBLIQUE d'un lien de partage de l'espace Fichiers (`/partage/<id>#<clé>`,
// docs/stockage-et-fichiers.md, lot 3). Sans compte : le contenu se télécharge chiffré depuis
// ce serveur et se déchiffre ici. La clé reste dans le fragment, que le navigateur n'envoie pas.
export default function PartageFichiers() {
  const [lien] = useState(() => lireLienFichiers(window.location.href));
  return (
    <HabillagePartage>
      <div className="conf-card partage-fichiers-carte">
        <div className="conf-ico"><Icon name={lien ? 'folder' : 'alert'} size={30} /></div>
        {lien
          ? <LienFichiers lien={lien} integre />
          : <p role="alert">{tr("Ce lien est incomplet : il lui manque la clé qui suit le « # ». Demandez à son expéditeur de vous le renvoyer en entier.")}</p>}
        <p style={{ marginTop: 20, fontSize: 12.5 }}>
          <Icon name="lock" size={13} /> {tr("Ces fichiers sont chiffrés de bout en bout. La clé est dans le lien et n’est envoyée à personne : le serveur qui les garde ne peut pas les lire.")}
        </p>
      </div>
    </HabillagePartage>
  );
}
