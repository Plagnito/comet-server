import { tr } from '../i18n.js';
// Métadonnées et composants partagés par AppShell ET les modules.
// IMPORTANT : ce fichier n'importe RIEN depuis modules/ → il casse la dépendance
// circulaire (AppShell ↔ modules) qui plaçait `MODULES`/`PRESENCE` (des `const`)
// dans la zone morte temporelle (TDZ) au runtime → « Cannot access before initialization ».

export const MODULES = [
  { key: 'mail', icon: 'mail', label: tr("Courrier") },
  { key: 'chat', icon: 'chat', label: tr("Équipe") },
  { key: 'conf', icon: 'video', label: tr("Conférence") },
  { key: 'calendar', icon: 'calendar', label: tr("Calendrier") },
  { key: 'contacts', icon: 'users', label: tr("Contacts") },
  { key: 'directory', icon: 'building', label: tr("Annuaire") },
  { key: 'tasks', icon: 'tasks', label: tr("Tâches") },
  { key: 'board', icon: 'board', label: tr("Tableau") },
  { key: 'pipelines', icon: 'flow', label: tr("Pipelines") },
  { key: 'notes', icon: 'notes', label: tr("Notes") },
  { key: 'assistant', icon: 'comet', label: tr("Assistant IA") },
  { key: 'fichiers', icon: 'folder', label: tr("Fichiers") },
  { key: 'vault', icon: 'lock', label: tr("Coffre-fort") },
  { key: 'admin', icon: 'sliders', label: tr("Administration"), adminOnly: true },
  // Modules du mode Gestion
  { key: 'dashboard', icon: 'board', label: tr("Tableau de bord") },
  { key: 'reports', icon: 'badge', label: tr("Rapports") },
  { key: 'okr', icon: 'check', label: tr("Objectifs") },
  { key: 'projects', icon: 'building', label: tr("Projets") },
  { key: 'time', icon: 'clock', label: tr("Temps") },
];

// Rail du mode « Gestion » (plateforme de pilotage) — séparé du mode habituel.
export const GESTION_GROUPS = [
  { id: 'pilotage', label: tr("Pilotage"), keys: ['dashboard', 'reports', 'okr'] },
  { id: 'projets', label: tr("Projets"), keys: ['projects', 'pipelines', 'time'] },
  { id: 'gouvernance', label: tr("Gouvernance"), keys: ['protools', 'admin'] },
];

// Regroupement des modules par catégorie pour alléger le rail latéral.
// Chaque groupe liste des clés de MODULES (l'ordre d'affichage suit ces clés).
export const MODULE_GROUPS = [
  { id: 'comm', label: tr("Communication"), keys: ['mail', 'chat', 'conf'] },
  { id: 'org', label: tr("Organisation"), keys: ['calendar', 'tasks', 'board', 'pipelines', 'notes'] },
  { id: 'people', label: tr("Personnes"), keys: ['contacts', 'directory'] },
  { id: 'tools', label: 'Outils', keys: ['fichiers', 'assistant', 'vault'] },
  { id: 'admin', label: tr("Administration"), keys: ['admin'] },
];

export const initials = (name = '') =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?';

export const PRESENCE = {
  available: { color: '#16a34a', label: tr("Disponible") },
  busy: { color: '#e11d48', label: tr("Occupé") },
  away: { color: '#f59e0b', label: tr("Absent") },
};

export function Avatar({ name, color, size = 36, presence }) {
  const inner = (
    <div className="avatar" style={{ width: size, height: size, background: color || 'var(--accent)', fontSize: size * 0.38 }}>
      {initials(name)}
    </div>
  );
  if (!presence || !PRESENCE[presence]) return inner;
  return (
    <div className="avatar-wrap" style={{ width: size, height: size }}>
      {inner}
      <span className="presence-dot" style={{ background: PRESENCE[presence].color, width: Math.max(8, size * 0.28), height: Math.max(8, size * 0.28) }} />
    </div>
  );
}
