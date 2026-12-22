// Un Cloudflare de poche, qui garde ses règles gênantes : onboarding refusé tant qu'un MX étranger
// existe (erreur 2008), migration rejouée refusée, page d'accord OAuth avec PKCE.
import { createHash } from 'node:crypto';

const rep = (statut, result, errors = []) => Response.json({ success: statut < 400, result, errors, result_info: { total_pages: 1 } }, { status: statut });
const non = (statut, code, message) => rep(statut, null, [{ code, message }]);

export function fauxCloudflare({ mx = [], regle = null, regles = [], sousDomaine = null, scripts = {}, casser = () => false, sts = false } = {}) {
  let n = 0;
  const e = {
    journal: [], sousDomaine, scripts, regle, actif: false, jetons: new Set(['bon']),
    mx: mx.map((m) => ({ id: `mx${++n}`, type: 'MX', ttl: 1, ...m })),
  };
  const routes = [
    ['GET', /^\/zones$/, () => rep(200, [{ id: 'z1', name: 'acme.test', status: 'active', account: { id: 'c1', name: 'Acme' } }, { id: 'z2', name: 'attend.test', status: 'pending', account: { id: 'c1', name: 'Acme' } }])],
    ['GET', /^\/zones\/z1\/dns_records$/, (u) => rep(200, u.searchParams.get('type') === 'MX' ? e.mx : sts ? [{ id: 't' }] : [])],
    ['DELETE', /^\/zones\/z1\/dns_records\/(\w+)$/, (u, c, id) => { e.mx = e.mx.filter((m) => m.id !== id); return rep(200, { id }); }],
    ['POST', /^\/zones\/z1\/dns_records$/, (u, c) => { e.mx.push({ id: `mx${++n}`, ...c }); return rep(200, {}); }],
    ['GET', /^\/zones\/z1\/email\/routing$/, () => rep(200, { enabled: e.actif, status: e.actif ? 'ready' : 'unconfigured' })],
    ['POST', /^\/zones\/z1\/email\/routing\/dns$/, () => {
      if (e.mx.some((m) => !m.content.endsWith('.mx.cloudflare.net'))) return non(400, 2008, 'Non-Cloudflare MX records exist');
      e.actif = true; e.mx.push({ id: `mx${++n}`, type: 'MX', content: 'route1.mx.cloudflare.net', priority: 1, ttl: 1 }); return rep(200, { enabled: true });
    }],
    ['GET', /^\/zones\/z1\/email\/routing\/rules\/catch_all$/, () => (e.regle ? rep(200, e.regle) : non(404, 2015, 'not found'))],
    ['PUT', /^\/zones\/z1\/email\/routing\/rules\/catch_all$/, (u, c) => { e.regle = c; return rep(200, c); }],
    ['GET', /^\/zones\/z1\/email\/routing\/rules$/, () => rep(200, regles)],
    ['GET', /^\/accounts\/c1\/workers\/subdomain$/, () => (e.sousDomaine ? rep(200, { subdomain: e.sousDomaine }) : non(404, 10007, 'no subdomain'))],
    ['PUT', /^\/accounts\/c1\/workers\/subdomain$/, (u, c) => { e.sousDomaine = c.subdomain; return rep(200, c); }],
    ['GET', /^\/accounts\/c1\/workers\/scripts$/, () => rep(200, Object.entries(e.scripts).map(([id, s]) => ({ id, migration_tag: s.etiquette })))],
    ['GET', /^\/accounts\/c1\/workers\/scripts\/([\w-]+)\/settings$/, (u, c, id) => rep(200, { bindings: e.scripts[id].bindings })],
    ['PUT', /^\/accounts\/c1\/workers\/scripts\/([\w-]+)$/, async (u, f, id) => {
      const meta = JSON.parse(await f.get('metadata').text()); const avant = e.scripts[id];
      if (meta.migrations && (meta.migrations.old_tag || '') !== (avant?.etiquette || '')) return non(412, 10079, 'migration tag precondition failed');
      if (!meta.migrations && !avant?.etiquette) return non(400, 10061, 'missing Durable Object class');
      const modules = {}; for (const [k, v] of f) if (k !== 'metadata') modules[k] = { type: v.type, texte: await v.text(), nom: v.name };
      e.scripts[id] = { etiquette: meta.migrations?.new_tag || avant.etiquette, bindings: meta.bindings, meta, modules }; return rep(200, { id });
    }],
    ['POST', /^\/accounts\/c1\/workers\/scripts\/([\w-]+)\/subdomain$/, (u, c, id) => { e.scripts[id].enLigne = c.enabled; return rep(200, c); }],
  ];
  e.fetch = async (adresse, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(adresse);
    if (u.hostname === 'dash.cloudflare.com') {
      if (u.pathname === '/oauth2/revoke') { e.jetons.delete(body.get('token')); return new Response(''); }
      const { code, code_verifier: v, redirect_uri: retour, client_id: client } = Object.fromEntries(body);
      const a = e.accord; e.accord = null;
      if (!a || code !== 'C' || a.retour !== retour || a.client !== client || a.defi !== createHash('sha256').update(v).digest('base64url')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      e.jetons.add('J'); return Response.json({ access_token: 'J' });
    }
    const chemin = u.pathname.replace('/client/v4', '');
    if (u.origin !== 'https://api.cloudflare.com' || !e.jetons.has(headers.Authorization?.replace('Bearer ', ''))) return non(403, 9109, 'Invalid access token'); // 403, pas 401 : vu sur le vrai Cloudflare
    if (method !== 'GET') e.journal.push(`${method} ${chemin}`);
    const panne = casser(method, chemin, e); if (panne) return panne === true ? non(500, 1, 'panne') : panne;
    for (const [m, re, f] of routes) { const x = m === method && re.exec(chemin); if (x) return f(u, typeof body === 'string' ? JSON.parse(body) : body, x[1]); }
    return non(404, 7003, `No route ${method} ${chemin}`);
  };
  /** Le navigateur : la personne accepte (ou refuse), et Cloudflare renvoie vers l'app. */
  e.naviguer = (decision = 'oui') => async (adresse) => {
    const q = new URL(adresse).searchParams; e.demande = q;
    e.accord = { retour: q.get('redirect_uri'), client: q.get('client_id'), defi: q.get('code_challenge') };
    const r = new URL(q.get('redirect_uri')); r.hostname = '127.0.0.1'; r.searchParams.set('state', q.get('state'));
    if (decision === 'oui') r.searchParams.set('code', 'C'); else r.searchParams.set('error', 'access_denied');
    e.page = fetch(r).then((x) => x.text());
  };
  return e;
}
export { non };
