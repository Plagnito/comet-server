import { tr } from './i18n.js';
// Box maison, étape 4 : le texte d'une INVITATION, tel qu'on le remet à un proche (QR code ou
// message chiffré). La box du propriétaire le fabrique (`invitation:creer`, server/box/invites.js) ;
// l'application de l'invité le lira pour ouvrir ses boîtes chez cette box.
//
// Forme : `comet-invitation:1:` suivi du JSON `{ v: 1, relais, code }` en base64url. Un préfixe
// lisible pour qu'un humain reconnaisse ce qu'il colle, une charge compacte pour le QR code.
//
// ⚠️ Le code ouvre des boîtes chez la box, dans les limites de l'invitation : à remettre en main
// propre ou par un message chiffré, jamais sur un canal public.

const PREFIXE = 'comet-invitation:1:';
const HEX64 = /^[0-9a-f]{64}$/;

const versB64url = (texte) => btoa(String.fromCharCode(...new TextEncoder().encode(texte)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const depuisB64url = (b) => {
  const s = atob(b.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
};

/** Le relais doit être une adresse http(s) de relais de box, rien d'autre. */
function relaisValide(relais) {
  let u; try { u = new URL(relais); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password || u.search || u.hash) return false;
  return /^\/api\/box\/relais\/[0-9a-f]{32}\/depot\/v1$/.test(u.pathname);
}

export function encoderInvitation({ relais, code }) {
  if (!relaisValide(relais) || !HEX64.test(String(code))) throw new Error(tr("Invitation invalide."));
  return PREFIXE + versB64url(JSON.stringify({ v: 1, relais, code }));
}

/** Rend `{ relais, code }`, ou lève une erreur lisible. Tolère les espaces autour (copier-coller). */
export function decoderInvitation(texte) {
  const t = String(texte || '').trim();
  if (!t.startsWith(PREFIXE)) throw new Error(tr("Ce n’est pas une invitation Crymios."));
  let o;
  try { o = JSON.parse(depuisB64url(t.slice(PREFIXE.length))); } catch { throw new Error(tr("Invitation illisible.")); }
  if (!o || o.v !== 1 || !relaisValide(o.relais) || !HEX64.test(String(o.code))) throw new Error(tr("Invitation invalide."));
  return { relais: o.relais, code: o.code };
}
