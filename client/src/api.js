import { tr, trServeur } from './i18n.js';
// Jeton uniquement en mémoire : recharger/fermer demande une reconnexion.
const TOKEN_KEY = 'comet.token';
let memoryToken = null;
let pendingAuthChanges = 0;
let deferredExpiry = null;
const AUTH_RESPONSES = new Set(['/auth/login', '/auth/register', '/auth/2fa/verify', '/auth/2fa/setup',
  '/auth/2fa/enable', '/auth/2fa/disable', '/auth/keys', '/auth/set-password', '/auth/reset-password',
  '/auth/2fa/passkey/verify', '/auth/passkeys', '/auth/passkeys/supprimer']);
for (const storage of ['localStorage', 'sessionStorage']) {
  for (const key of [TOKEN_KEY, 'comet.privkey']) {
    try { globalThis[storage]?.removeItem(key); } catch {}
  }
}
export const getToken = () => memoryToken;
export const setToken = (token) => {
  const next = token || null;
  if (next === memoryToken) return;
  memoryToken = next;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('comet:token-changed'));
};
const expireSession = () => {
  setToken(null);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('comet:auth-expired'));
};

// ── Box maison : le courrier par le canal chiffré ────────────────────────────
// Quand un canal chiffré vers la box est ouvert (boxcanal-app.js), les lectures et
// modifications du courrier passent par lui : le central ne voit que des octets chiffrés.
// La box répond 409 « central » pour un message que le central garde encore ; la requête
// repart alors au central, normalement. Toute panne du canal fait de même.
let transportBox = null;
export const definirTransportBox = (f) => { transportBox = f; };
const POUR_LA_BOX = [
  ['GET', /^\/mail(\?.*)?$/], ['GET', /^\/mail\/(counts|sync)(\?.*)?$/],
  ['GET', /^\/mail\/\d+$/], ['PATCH', /^\/mail\/\d+$/], ['DELETE', /^\/mail\/\d+$/],
  ['POST', /^\/mail\/\d+\/snooze$/],
];

const pourLaBox = (method, path) => !!transportBox && POUR_LA_BOX.some(([m, re]) => m === method && re.test(path));

async function parLaBox(method, path, body) {
  let r;
  try {
    const chemin = path.slice('/mail'.length);
    r = await transportBox(method, chemin.startsWith('/') ? chemin : `/${chemin}`, body);
  } catch { return undefined; }
  if (!r || r.statut === 409) return undefined;
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('comet:box', { detail: 'canal' }));
  if (r.statut >= 400) {
    const brut = (r.donnees && r.donnees.error) || null;
    const err = new Error(brut ? trServeur(brut) : tr("Erreur {statut}", { statut: r.statut }));
    err.status = r.statut; err.data = r.donnees; err.brut = brut;
    throw err;
  }
  return r.donnees;
}

// ⚠️ Le chemin ordinaire reste SYNCHRONE jusqu'à la lecture du jeton : un `await` ici, même
// vide, ferait partir une requête lancée juste avant un renouvellement de session avec le
// NOUVEAU jeton, et sa vieille réponse 401 l'effacerait (test auth-memory).
function request(method, path, body) {
  if (!pourLaBox(method, path)) return requeteReseau(method, path, body);
  return parLaBox(method, path, body).then((v) => (v !== undefined ? v : requeteReseau(method, path, body)));
}

async function requeteReseau(method, path, body) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const changesAuth = method === 'POST' && AUTH_RESPONSES.has(path);
  if (changesAuth) pendingAuthChanges++;
  try {
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  // Box maison : le serveur dit qui a servi la boîte (la box, ou lui seul parce qu'elle
  // est injoignable). L'interface l'annonce plutôt que de montrer une boîte partielle
  // comme si c'était toute la boîte.
  const parLaBox = res.headers.get('X-Comet-Box');
  if (parLaBox && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('comet:box', { detail: parLaBox }));

  let data = null;
  const text = await res.text();
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }

  if (!res.ok) {
    if (res.status === 401 && token && token === getToken() && !['/auth/login', '/auth/2fa/verify', '/auth/2fa/passkey/options', '/auth/2fa/passkey/verify'].includes(path)) {
      if (pendingAuthChanges) deferredExpiry = token; else expireSession();
    }
    // Le message du serveur est en français : on l'affiche traduit, et `err.brut` garde le
    // texte d'origine pour le code qui reconnaît une erreur à ses mots (Login).
    const brut = (data && data.error) || null;
    const err = new Error(brut ? trServeur(brut) : tr("Erreur {status}", { status: res.status }));
    err.status = res.status;
    err.brut = brut;
    err.data = data;
    throw err;
  }
  // Adopter la nouvelle session avant de livrer la réponse au composant : une
  // réponse concurrente portant l'ancien JWT ne doit pas fermer cette session.
  if (changesAuth && typeof data?.token === 'string') setToken(data.token);
  return data;
  } finally {
    if (changesAuth) pendingAuthChanges--;
    if (!pendingAuthChanges && deferredExpiry) {
      const expired = deferredExpiry; deferredExpiry = null;
      if (expired === getToken()) expireSession();
    }
  }
}

export const api = {
  get: (p) => request('GET', p),
  post: (p, b) => request('POST', p, b ?? {}),
  put: (p, b) => request('PUT', p, b ?? {}),
  patch: (p, b) => request('PATCH', p, b ?? {}),
  del: (p) => request('DELETE', p),
};
