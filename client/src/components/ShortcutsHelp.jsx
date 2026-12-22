import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

// Liste des raccourcis — réutilisée par le gestionnaire clavier (AppShell) et l'aide.
export const SHORTCUTS = [
  { keys: [tr("Ctrl"), 'K'], label: tr("Recherche & commandes") },
  { keys: ['c'], label: tr("Nouveau message") },
  { keys: ['/'], label: tr("Recherche du module") },
  { keys: ['g', 'm'], label: tr("Aller au Courrier") },
  { keys: ['g', 'e'], label: tr("Aller à l’Équipe") },
  { keys: ['g', 'v'], label: tr("Aller à la Conférence") },
  { keys: ['g', 'a'], label: tr("Aller à l’Agenda") },
  { keys: ['g', 't'], label: tr("Aller aux Tâches") },
  { keys: ['g', 'b'], label: tr("Aller au Tableau") },
  { keys: ['g', 'p'], label: tr("Aller aux Pipelines") },
  { keys: ['g', 'n'], label: tr("Aller aux Notes") },
  { keys: ['g', 'c'], label: tr("Aller aux Contacts") },
  { keys: ['g', 'd'], label: tr("Aller à l’Annuaire") },
  { keys: ['?'], label: tr("Afficher cette aide") },
];

export default function ShortcutsHelp({ onClose }) {
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="shortcuts-modal">
        <div className="compose-bar">
          {tr("Raccourcis clavier")}
          <button onClick={onClose} title={tr("Fermer")}><Icon name="close" size={18} /></button>
        </div>
        <div className="shortcuts-list">
          {SHORTCUTS.map((s) => (
            <div className="shortcut-row" key={s.label}>
              <span className="shortcut-keys">
                {s.keys.map((k, i) => (
                  <span key={i}>{i > 0 && <span className="shortcut-then">{tr("puis")}</span>}<kbd>{k}</kbd></span>
                ))}
              </span>
              <span className="shortcut-label">{s.label}</span>
            </div>
          ))}
        </div>
        <div className="shortcuts-foot">{tr("Les raccourcis sont inactifs pendant la saisie dans un champ.")}</div>
      </div>
    </div>
  );
}
