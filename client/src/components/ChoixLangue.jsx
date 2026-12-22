// Paramètres → Apparence : la langue de l'interface. Changer recharge la page : chaque
// texte est relu dans la nouvelle langue (voir i18n.js).
import Icon from './Icon.jsx';
import { tr, LANGUES, langueChoisie, choisirLangue } from '../i18n.js';

export default function ChoixLangue() {
  const choix = langueChoisie() || 'auto';
  return (
    <>
      <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 15 }}><Icon name="globe" size={17} /> {tr("Langue")}</div>
      <div className="setting-desc">{tr("La langue de l’interface de Crymios sur cet appareil. Vos messages ne sont pas traduits.")}</div>
      <select className="input" style={{ maxWidth: 260 }} value={choix} aria-label={tr("Langue")}
        onChange={(e) => choisirLangue(e.target.value === 'auto' ? null : e.target.value)}>
        <option value="auto">{tr("Celle du navigateur")}</option>
        {LANGUES.map((l) => <option key={l.id} value={l.id} lang={l.id}>{l.nom}</option>)}
      </select>
    </>
  );
}
