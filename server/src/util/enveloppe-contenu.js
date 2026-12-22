// Enveloppe d'un contenu chiffré de bout en bout pour plusieurs lecteurs : agenda et tâches.
//
//   { v: 1, ct, iv, cles: { "<lecteur>": "<clé AES enveloppée RSA-OAEP>" } }
//
// Le contenu (titre, description, lieu, notes) est chiffré sur l'appareil avec une clé AES
// tirée pour CET élément (client/src/agenda-chiffre.js), et cette clé est enveloppée pour
// chaque lecteur avec sa clé publique — le même schéma que le courrier. L'appareil désigne
// les lecteurs par leur adresse ; le serveur les range par numéro de compte et ne rend à
// chacun que SA clé. Il ne peut rien ouvrir.
import { db } from '../db.js';
import { AppError } from './errors.js';
import { adresseEnregistree } from '../services/address-reservation.js';

const B64 = /^[A-Za-z0-9+/=_-]+$/;
const MAX_CT = 64 * 1024;
const MAX_LECTEURS = 60;

const idDe = (lecteur) => {
  if (/^\d+$/.test(String(lecteur))) return Number(lecteur);
  const email = adresseEnregistree(String(lecteur || '').trim().toLowerCase());
  return email ? db.prepare('SELECT id FROM users WHERE email = ? AND distant_domaine IS NULL').get(email)?.id ?? null : null;
};

/**
 * Valide une enveloppe reçue d'un appareil et la rend prête à stocker (JSON, clés par
 * numéro de compte). `requis` : les comptes qui DOIVENT pouvoir la lire (le propriétaire).
 */
export function validerEnveloppe(brut, { requis = [] } = {}) {
  let e = brut;
  if (typeof e === 'string') { try { e = JSON.parse(e); } catch { e = null; } }
  if (!e || e.v !== 1 || typeof e.ct !== 'string' || typeof e.iv !== 'string'
    || e.ct.length > MAX_CT || e.iv.length > 64 || !B64.test(e.ct) || !B64.test(e.iv)
    || !e.cles || typeof e.cles !== 'object' || Array.isArray(e.cles)) {
    throw new AppError('Contenu chiffré mal formé.', { code: 'chiffre_invalide' });
  }
  const entrees = Object.entries(e.cles);
  if (!entrees.length || entrees.length > MAX_LECTEURS) throw new AppError('Contenu chiffré : lecteurs invalides.', { code: 'chiffre_invalide' });
  const cles = {};
  for (const [lecteur, cle] of entrees) {
    // RSA-OAEP (base64) ou X-Wing (« xw1: » + base64, docs/post-quantique.md).
    const corps = typeof cle === 'string' && cle.startsWith('xw1:') ? cle.slice(4) : cle;
    if (typeof cle !== 'string' || cle.length > 2000 || !B64.test(corps)) throw new AppError('Contenu chiffré : clé invalide.', { code: 'chiffre_invalide' });
    const id = idDe(lecteur);
    if (id) cles[id] = cle;
  }
  for (const id of requis) {
    if (!cles[id]) throw new AppError('Le contenu chiffré doit rester lisible par son propriétaire.', { code: 'chiffre_sans_proprietaire' });
  }
  return JSON.stringify({ v: 1, ct: e.ct, iv: e.iv, cles });
}

/** Ce que voit un compte : le chiffré et SA clé seulement (null s'il n'en a pas). */
export function vuePour(stocke, userId) {
  if (!stocke) return null;
  try {
    const e = JSON.parse(stocke);
    return { v: e.v, ct: e.ct, iv: e.iv, cle: e.cles?.[userId] ?? null };
  } catch { return null; }
}

/** Les comptes qui peuvent lire une enveloppe stockée. */
export function lecteursDe(stocke) {
  try { return Object.keys(JSON.parse(stocke).cles || {}).map(Number); } catch { return []; }
}

export const LIBELLE_CHIFFRE = 'Événement chiffré';
