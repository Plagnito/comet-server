// Aides partagées pour les catégories de courrier (Mail.jsx et Settings.jsx).

// Phrase de conservation d'une catégorie, affichée en tête de liste et en infobulle.
export function retentionText(c, categories = []) {
  if (!c?.retentionDays || !c.retentionAction) return '';
  const d = c.retentionDays === 1 ? '1 jour' : `${c.retentionDays} jours`;
  const etoiles = c.keepStarred ? ' (sauf les messages étoilés)' : '';
  if (c.retentionAction === 'trash') return `Après ${d} ici, les messages vont à la corbeille${etoiles}.`;
  const t = c.retentionTarget;
  const nom = t === 'inbox' ? 'la boîte de réception' : t === 'archive' ? 'les archives' : `« ${categories.find((x) => x.folder === t)?.name || 'une autre catégorie'} »`;
  return `Après ${d} ici, les messages passent dans ${nom}${etoiles}.`;
}
