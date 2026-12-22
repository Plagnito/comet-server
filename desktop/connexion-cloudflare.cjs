// « Se connecter à Cloudflare » : la personne accepte dans SON navigateur, l'app reçoit un accès
// limité (OAuth, code d'autorisation avec PKCE, sans secret). Elle ne voit ni mot de passe ni jeton
// à copier, et l'accès est rendu dès que l'installation est finie.
//
// L'identifiant public de Crymios chez Cloudflare et les permissions demandées sont dans
// connexion-cloudflare.json. Tant que `public` y est faux, l'assistant ne se montre pas.
const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');

const SITE = 'https://dash.cloudflare.com';
// Cloudflare exige l'adresse de retour exacte. Trois ports : Windows en réserve parfois des plages.
const PORTS = [8979, 18979, 28979];
const DELAI_MS = 10 * 60_000;
const b64url = (o) => Buffer.from(o).toString('base64url');
const erreur = (raison) => Object.assign(new Error(raison), { raison });

const PAGE = (titre, texte) => `<!doctype html><html lang="fr"><meta charset="utf-8"><title>Crymios</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:32rem;margin:18vh auto;padding:0 1.25rem;color:#1c2333}@media(prefers-color-scheme:dark){body{background:#10141f;color:#e8ecf6}}</style>
<h1>${titre}</h1><p>${texte}</p></html>`;
const PAGES = {
  oui: PAGE('C’est fait', 'Revenez dans Crymios : l’installation continue là-bas.<br><span lang="en">Done. Go back to Crymios to continue.</span>'),
  non: PAGE('Connexion annulée', 'Rien n’a été changé. Vous pouvez recommencer depuis Crymios.<br><span lang="en">Cancelled. Nothing was changed; try again from Crymios.</span>'),
};

async function ecouter(ports) {
  for (const port of ports) {
    const s = http.createServer();
    const ok = await new Promise((r) => { s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => r(true)); });
    if (ok) return { s, port: s.address().port };
  }
  throw erreur('port_occupe');
}

/** Ouvre le navigateur et attend l'accord. Rend { jeton, rendre }. `signal` annule l'attente. */
async function connecterCloudflare({ client, portees, ouvrir, signal, ports = PORTS, site = SITE, fetch: aller = globalThis.fetch, delai = DELAI_MS }) {
  if (!client) throw erreur('assistant_absent');
  const { s, port } = await ecouter(ports);
  const retour = `http://localhost:${port}/retour`;
  const [etat, preuve] = [b64url(randomBytes(24)), b64url(randomBytes(48))];
  let minuteur; let annuler;
  try {
    const code = await new Promise((ok, non) => {
      annuler = () => non(erreur('annule'));
      if (signal?.aborted) return annuler();
      signal?.addEventListener('abort', annuler);
      minuteur = setTimeout(() => non(erreur('trop_long')), delai);
      s.on('request', (q, r) => {
        const u = new URL(q.url, retour);
        // Une autre page du navigateur peut viser ce port : sans notre état exact, on ignore.
        if (q.method !== 'GET' || u.pathname !== '/retour' || u.searchParams.get('state') !== etat) { r.writeHead(404); r.end(); return; }
        const c = u.searchParams.get('code');
        r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        r.end(c ? PAGES.oui : PAGES.non, () => (c ? ok(c) : non(erreur('refuse'))));
      });
      Promise.resolve(ouvrir(`${site}/oauth2/auth?${new URLSearchParams({
        response_type: 'code', client_id: client, redirect_uri: retour, scope: portees.join(' '), state: etat,
        code_challenge: b64url(createHash('sha256').update(preuve).digest()), code_challenge_method: 'S256',
      })}`)).catch(() => non(erreur('navigateur')));
    });
    const envoyer = (chemin, champs) => aller(`${site}${chemin}`, { method: 'POST', body: new URLSearchParams({ client_id: client, ...champs }), redirect: 'error', signal: AbortSignal.timeout(30_000) });
    let recu;
    try { const r = await envoyer('/oauth2/token', { grant_type: 'authorization_code', code, redirect_uri: retour, code_verifier: preuve }); recu = r.ok ? await r.json() : null; } catch { throw erreur('injoignable'); }
    if (!recu?.access_token) throw erreur('refuse');
    return { jeton: recu.access_token, rendre: () => envoyer('/oauth2/revoke', { token: recu.access_token }).then((r) => r.ok, () => false) };
  } finally {
    clearTimeout(minuteur);
    signal?.removeEventListener('abort', annuler);
    s.close(); s.closeAllConnections();
  }
}

module.exports = { connecterCloudflare, PORTS };
