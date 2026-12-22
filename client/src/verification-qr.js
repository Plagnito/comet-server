import { tr } from './i18n.js';
// Vérification EN PERSONNE par QR code : l'équivalent scannable du numéro de sécurité.
//
// Le code que j'affiche dit : « je suis <mon adresse>, mes clés ont telle empreinte ; et pour
// <ton adresse>, mon appareil voit des clés de telle empreinte ». Celui qui le scanne vérifie
// les DEUX moitiés : que je vois bien SES vraies clés (son appareil les connaît), et que les
// miennes sont bien celles que SON appareil voit. Une substitution par un serveur, dans un
// sens ou dans l'autre, fait échouer l'une des deux.
//
// Module pur (WebCrypto seulement) : testé en Node (server/test/verification-qr.test.js).

export const PREFIXE = 'crymios-verif:1:';
const te = new TextEncoder();
const subtle = globalThis.crypto.subtle;

const b64url = (u8) => {
  let s = '';
  for (const o of u8) s += String.fromCharCode(o);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const deB64url = (t) => {
  const s = atob(String(t).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const norm = (a) => String(a || '').trim().toLowerCase();

/**
 * Empreinte (128 bits) des clés d'une personne : son adresse, sa clé de chiffrement RSA et,
 * quand les deux correspondants en ont une, sa clé de signature (même règle que le numéro
 * de sécurité v2).
 */
export async function empreinteCles(adresse, cleRsa, cleSign = null) {
  const texte = `crymios-empreinte-v1\n${norm(adresse)}\n${cleRsa || ''}\n${cleSign || ''}`;
  return b64url(new Uint8Array(await subtle.digest('SHA-256', te.encode(texte))).slice(0, 16));
}

/**
 * Le texte à mettre dans le QR code. `moi` et `autre` : { adresse, cle, sign }.
 * Les clés de signature ne comptent que si les deux en ont une (comme le numéro v2).
 */
export async function codeVerification({ moi, autre }) {
  const v2 = !!(moi.sign && autre.sign);
  const charge = {
    a: norm(moi.adresse), fa: await empreinteCles(moi.adresse, moi.cle, v2 ? moi.sign : null),
    b: norm(autre.adresse), fb: await empreinteCles(autre.adresse, autre.cle, v2 ? autre.sign : null),
  };
  return PREFIXE + b64url(te.encode(JSON.stringify(charge)));
}

/** Décode un texte scanné ; null s'il n'est pas un code de vérification Crymios. */
export function lireCode(texte) {
  const t = String(texte || '').trim();
  if (!t.startsWith(PREFIXE)) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(deB64url(t.slice(PREFIXE.length))));
    if (!c || typeof c.a !== 'string' || typeof c.b !== 'string' || typeof c.fa !== 'string' || typeof c.fb !== 'string') return null;
    return c;
  } catch { return null; }
}

export const RAISONS = {
  format: tr("Ce n’est pas un code de vérification Crymios."),
  'pas-pour-vous': tr("Ce code a été affiché pour quelqu’un d’autre : demandez à votre correspondant d’ouvrir votre conversation."),
  'autre-personne': tr("Ce code est celui d’une autre personne que ce correspondant."),
  'sa-cle': tr("Les clés que votre appareil voit pour cette personne ne sont pas les siennes : une clé a été substituée. N’écrivez rien de sensible."),
  'votre-cle': tr("Son appareil ne voit pas vos vraies clés : une clé a été substituée entre vous. N’écrivez rien de sensible."),
};

/**
 * Contrôle un code scanné chez `autre`, depuis mon appareil (`moi` = mes clés, `autre` = les
 * siennes telles que je les vois). Rend { ok: true } ou { ok: false, raison, message }.
 */
export async function controlerCode(texte, { moi, autre }) {
  const c = lireCode(texte);
  const non = (raison) => ({ ok: false, raison, message: RAISONS[raison] });
  if (!c) return non('format');
  if (c.b !== norm(moi.adresse)) return non('pas-pour-vous');
  if (c.a !== norm(autre.adresse)) return non('autre-personne');
  const v2 = !!(moi.sign && autre.sign);
  if (c.fa !== await empreinteCles(autre.adresse, autre.cle, v2 ? autre.sign : null)) return non('sa-cle');
  if (c.fb !== await empreinteCles(moi.adresse, moi.cle, v2 ? moi.sign : null)) return non('votre-cle');
  return { ok: true };
}
