// Petits outils partagés par les sections des Paramètres.
import { useState } from 'react';
import { tr, locale } from '../../i18n.js';

// Découpe une clé en groupes de 4 (lisibilité). NB : ne PAS nommer « groups » —
// l'état des listes de diffusion `groups` masquerait ce helper dans un composant.
export const groupDigits = (s) => (String(s || '').match(/.{1,4}/g) || []).join(' ');

export function deviceLabel(ua = '') {
  const b = /Edg/.test(ua) ? tr("Edge") : /Firefox/.test(ua) ? tr("Firefox") : /Chrome/.test(ua) ? tr("Chrome") : /Safari/.test(ua) ? tr("Safari") : tr("Navigateur");
  const os = /Windows/.test(ua) ? tr("Windows") : /Android/.test(ua) ? tr("Android") : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac/.test(ua) ? 'macOS' : /Linux/.test(ua) ? tr("Linux") : '';
  return os ? `${b} · ${os}` : b;
}

export const fmtWhen = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '');

// Copie dans le presse-papiers, et garde 1,2 s la valeur copiée pour afficher une coche.
export function useCopie() {
  const [copied, setCopied] = useState('');
  function copy(text) { navigator.clipboard?.writeText(text); setCopied(text); setTimeout(() => setCopied(''), 1200); }
  return [copied, copy, setCopied];
}

export const estAppBureau = () => !!(typeof window !== 'undefined' && window.cometDesktop && window.cometDesktop.isDesktop);
