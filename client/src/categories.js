import { tr } from './i18n.js';
// Aides partagées pour les catégories de courrier (Mail.jsx et Settings.jsx).

// Phrase de conservation d'une catégorie, affichée en tête de liste et en infobulle.
export function retentionText(c, categories = []) {
  if (!c?.retentionDays || !c.retentionAction) return '';
  const d = c.retentionDays === 1 ? tr("1 jour") : tr("{retentionDays} jours", { retentionDays: c.retentionDays });
  const etoiles = c.keepStarred ? tr(" (sauf les messages étoilés)") : '';
  if (c.retentionAction === 'trash') return tr("Après {d} ici, les messages vont à la corbeille{etoiles}.", { d, etoiles });
  const t = c.retentionTarget;
  const nom = t === 'inbox' ? tr("la boîte de réception") : t === 'archive' ? tr("les archives") : tr("« {v1} »", { v1: categories.find((x) => x.folder === t)?.name || 'une autre catégorie' });
  return tr("Après {d} ici, les messages passent dans {nom}{etoiles}.", { d, nom, etoiles });
}
