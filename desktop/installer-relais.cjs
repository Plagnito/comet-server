// L'assistant d'installation du relais (docs/domaine-personnel.md, P4) : pose le relais dans le
// compte Cloudflare de la personne, puis lui envoie le courrier du domaine.
//
// Deux temps séparés, dans cet ordre : poser() ne touche pas au domaine ; diriger() ne vient
// qu'une fois le relais prêt et branché. Chaque geste se rejoue sans dommage : après une coupure,
// recommencer reprend. Rien de l'ancienne messagerie n'est remplacé sans l'accord exact de la personne.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { connecterCloudflare } = require('./connexion-cloudflare.cjs');

const API = 'https://api.cloudflare.com/client/v4';
const NOM = 'crymios-courrier';
const SOURCES = path.join(__dirname, '..', 'relais-courrier', 'src');
const MODULES = ['index.js', 'boite.js', 'format.js', 'page.js'];
// Les mêmes que dans relais-courrier/wrangler.jsonc : un test vérifie qu'ils ne divergent pas.
const REGLAGES = { compatibility_date: '2026-12-01', bindings: [{ type: 'durable_object_namespace', name: 'BOITE', class_name: 'Boite' }], migration: { new_tag: 'v1', steps: [{ new_sqlite_classes: ['Boite'] }] } };
const INACTIF_MS = 30 * 60_000;
const TEMOIN = '/zones?per_page=1';

class ErreurCloudflare extends Error {
  constructor(raison, detail = '') { super(detail || raison); this.raison = raison; this.detail = detail; }
}

function clientCloudflare(jeton, aller = globalThis.fetch) {
  return async function demander(methode, chemin, corps, { absent = false } = {}) {
    const formulaire = corps instanceof FormData;
    let r; let j;
    try {
      r = await aller(API + chemin, {
        method: methode, redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { Authorization: `Bearer ${jeton}`, ...(corps && !formulaire ? { 'Content-Type': 'application/json' } : {}) },
        body: corps ? (formulaire ? corps : JSON.stringify(corps)) : undefined,
      });
      j = await r.json();
    } catch { throw new ErreurCloudflare('injoignable'); }
    if (r.ok && j.success !== false) return j;
    if (absent && r.status === 404) return null;
    const e = j.errors?.[0] || {};
    // Cloudflare répond aussi 403 à un accès rendu ou expiré. Lister les domaines est toujours permis :
    // si même cela est refusé, l'accès est mort ; sinon, il manque vraiment un droit.
    const mort = r.status === 401 || (r.status === 403 && (chemin === TEMOIN || !(await demander('GET', TEMOIN).then(() => true, (x) => x.raison !== 'connexion_perdue'))));
    const raison = mort ? 'connexion_perdue' : r.status === 403 ? 'droits' : r.status === 429 ? 'trop_de_demandes' : 'cloudflare';
    throw new ErreurCloudflare(raison, [e.message, e.code && `(${e.code})`].filter(Boolean).join(' ').slice(0, 300) || `HTTP ${r.status}`);
  };
}

async function tout(cf, chemin) {
  const lignes = [];
  for (let page = 1; page <= 20; page++) {
    const j = await cf('GET', `${chemin}${chemin.includes('?') ? '&' : '?'}per_page=50&page=${page}`);
    lignes.push(...(j.result || []));
    if (page >= (j.result_info?.total_pages || 1)) break;
  }
  return lignes;
}

const domaines = async (cf) => (await tout(cf, '/zones')).map((z) => ({ id: z.id, nom: z.name, compte: z.account?.id, chez: z.account?.name || '', actif: z.status === 'active' }));

const deCloudflare = (mx) => /\.mx\.cloudflare\.net\.?$/i.test(mx.content);
const versNous = (regle) => !!regle?.enabled && regle.actions?.[0]?.type === 'worker' && regle.actions[0].value?.[0] === NOM;
const lireRegle = async (cf, z) => (await cf('GET', `/zones/${z.id}/email/routing/rules/catch_all`, null, { absent: true }))?.result || null;
const lireMx = async (cf, z) => (await tout(cf, `/zones/${z.id}/dns_records?type=MX&name=${encodeURIComponent(z.nom)}`)).filter((m) => !deCloudflare(m))
  .map(({ id, content, priority, ttl }) => ({ id, content, priority, ttl }));
const destination = (regle) => (regle?.enabled && !versNous(regle) ? regle.actions?.[0]?.value?.[0] || regle.actions?.[0]?.type || null : null);

async function relaisPose(cf, compte) {
  const script = ((await cf('GET', `/accounts/${compte}/workers/scripts`)).result || []).find((s) => s.id === NOM);
  if (!script) return null;
  const { bindings = [] } = (await cf('GET', `/accounts/${compte}/workers/scripts/${NOM}/settings`)).result || {};
  const sous = (await cf('GET', `/accounts/${compte}/workers/subdomain`, null, { absent: true }))?.result?.subdomain;
  return {
    etiquette: script.migration_tag || '',
    anous: bindings.some((b) => b.type === 'durable_object_namespace' && b.name === 'BOITE'),
    code: bindings.some((b) => b.name === 'CODE_INSTALLATION'),
    url: sous ? `https://${NOM}.${sous}.workers.dev` : null,
  };
}

/** Ce qui existe déjà, pour le dire AVANT de changer quoi que ce soit. */
async function examiner(cf, z) {
  const [relais, mx, regle, regles, sts] = await Promise.all([
    relaisPose(cf, z.compte), lireMx(cf, z), lireRegle(cf, z), cf('GET', `/zones/${z.id}/email/routing/rules?per_page=50`, null, { absent: true }), cf('GET', `/zones/${z.id}/dns_records?type=TXT&name=${encodeURIComponent(`_mta-sts.${z.nom}`)}`),
  ]);
  if (relais && !relais.anous) throw new ErreurCloudflare('nom_pris');
  // Une règle qui vise une adresse précise passe avant « toutes les adresses » : on la laisse, et on le dit.
  const ailleurs = (regles?.result || []).filter((r) => r.enabled && r.matchers?.[0]?.type === 'literal' && !versNous(r)).map((r) => r.matchers[0].value);
  return { relais: relais && { url: relais.url, code: relais.code }, mx, redirection: destination(regle), ailleurs, mtaSts: !!sts.result?.length };
}

/** Met le relais en ligne dans le compte, avec le code d'installation. Ne touche pas au domaine. */
async function poser(cf, z, code, { lire = (f) => readFileSync(path.join(SOURCES, f)) } = {}) {
  if (!/^crymios1\.[A-Za-z0-9_-]{100,4000}$/.test(String(code))) throw new ErreurCloudflare('code_invalide');
  const deja = await relaisPose(cf, z.compte);
  if (deja && !deja.anous) throw new ErreurCloudflare('nom_pris');

  let sous = (await cf('GET', `/accounts/${z.compte}/workers/subdomain`, null, { absent: true }))?.result?.subdomain;
  // L'adresse workers.dev est publique : un nom tiré au hasard ne dit rien de la personne.
  sous ||= (await cf('PUT', `/accounts/${z.compte}/workers/subdomain`, { subdomain: `crymios-${randomBytes(5).toString('hex')}` })).result.subdomain;

  const { migration, ...reglages } = REGLAGES;
  const f = new FormData();
  f.append('metadata', new Blob([JSON.stringify({
    ...reglages, main_module: MODULES[0], observability: { enabled: false },
    bindings: [...reglages.bindings, { type: 'secret_text', name: 'CODE_INSTALLATION', text: code }],
    keep_bindings: ['plain_text', 'json'], // TAILLE_MAX_MO et PLACE_MAX_MO, si la personne les a réglés
    ...(deja?.etiquette === migration.new_tag ? {} : { migrations: { ...(deja?.etiquette ? { old_tag: deja.etiquette } : {}), ...migration } }),
  })], { type: 'application/json' }));
  for (const m of MODULES) f.append(m, new Blob([lire(m)], { type: 'application/javascript+module' }), m);
  await cf('PUT', `/accounts/${z.compte}/workers/scripts/${NOM}`, f);
  await cf('POST', `/accounts/${z.compte}/workers/scripts/${NOM}/subdomain`, { enabled: true, previews_enabled: false });
  return { url: `https://${NOM}.${sous}.workers.dev` };
}

/**
 * Envoie le courrier du domaine au relais. `accord` = ce que la personne a accepté de remplacer,
 * tel qu'examiner() le lui a montré ; si le domaine a changé entre-temps, on s'arrête.
 */
async function diriger(cf, z, accord = {}, { noter = () => {} } = {}) {
  const [mx, regle] = await Promise.all([lireMx(cf, z), lireRegle(cf, z)]);
  // Comparés à leur contenu : remis en place après un échec, un MX a un nouvel identifiant.
  const ecrit = (m) => `${m.priority} ${m.content}`;
  const accepte = new Set((accord.mx || []).map(ecrit));
  const redirection = destination(regle);
  if (mx.some((m) => !accepte.has(ecrit(m))) || (redirection && redirection !== accord.redirection)) throw new ErreurCloudflare('domaine_change');

  // Noté avant le premier changement : même si l'app se ferme au milieu, on sait revenir en arrière.
  const avant = { domaine: z.nom, mx: mx.map(ecrit), redirection };
  if (mx.length || redirection) noter({ avant });

  const chemin = `/zones/${z.id}/email/routing`;
  const notre = { name: 'Crymios', enabled: true, matchers: [{ type: 'all' }], actions: [{ type: 'worker', value: [NOM] }] };
  // La règle d'abord : dès que les MX pointent ici, une adresse sans règle reçoit un refus DÉFINITIF.
  // Si Cloudflare n'accepte la règle qu'une fois la réception active, on la pose juste après.
  const poseeAvant = await cf('PUT', `${chemin}/rules/catch_all`, notre).then(() => true, (e) => { if (mx.length || redirection) throw e; return false; });
  const retires = [];
  try {
    for (const m of mx) { await cf('DELETE', `/zones/${z.id}/dns_records/${m.id}`); retires.push(m); }
    const etat = (await cf('GET', chemin, null, { absent: true }))?.result;
    if (!etat?.enabled || etat.status !== 'ready') await cf('POST', `${chemin}/dns`, { name: z.nom });
    if (!poseeAvant) await cf('PUT', `${chemin}/rules/catch_all`, notre);
    if (!versNous(await lireRegle(cf, z))) throw new ErreurCloudflare('cloudflare', 'catch_all');
  } catch (e) {
    // Tout remettre comme avant : un domaine sans MX ne reçoit plus rien, nulle part.
    const manques = [];
    for (const { content, priority, ttl } of retires) await cf('POST', `/zones/${z.id}/dns_records`, { type: 'MX', name: z.nom, content, priority, ttl }).catch(() => manques.push(`${priority} ${content}`));
    if (redirection) await cf('PUT', `${chemin}/rules/catch_all`, { name: regle.name || '', enabled: regle.enabled, matchers: regle.matchers, actions: regle.actions }).catch(() => manques.push(redirection));
    if (manques.length) throw new ErreurCloudflare('retour_incomplet', manques.join(', '));
    throw e;
  }
  noter({ domaine: z.nom }); // seulement maintenant : un échec ne doit pas passer pour une installation
  return { domaine: z.nom, avant };
}

/** Les canaux de l'assistant. L'accès à Cloudflare reste ici : la page ne le voit jamais. */
function installerAssistant({ gardeHandle, ouvrir, noter, reglages = require('./connexion-cloudflare.json'), connecter = connecterCloudflare, fetch }) {
  let session = null; let attente = null; let minuteur = null;
  const finir = async () => { attente?.abort(); attente = null; clearTimeout(minuteur); const s = session; session = null; await s?.rendre(); };
  const garder = () => { clearTimeout(minuteur); minuteur = setTimeout(() => { finir(); }, INACTIF_MS); minuteur.unref?.(); };
  const zone = (id) => { garder(); const z = session?.zones.find((x) => x.id === id && x.actif); if (!z) throw new ErreurCloudflare('connexion_perdue'); return z; };
  // Une erreur traverse l'IPC en perdant ses champs : on la rend comme une valeur.
  const canal = (nom, f) => gardeHandle(`assistant:${nom}`, async (_e, p) => { try { return { ok: true, ...(await f(p || {})) }; } catch (e) { return { ok: false, raison: e.raison || 'inconnue', detail: e.detail || '' }; } });

  // Un client OAuth privé ne marche que pour le compte qui l'a créé : le montrer aux autres serait
  // leur donner un bouton qui échoue. CRYMIOS_ASSISTANT_ESSAI=1 le montre pour l'essayer.
  canal('possible', async () => ({ possible: !!reglages.client && (!!reglages.public || process.env.CRYMIOS_ASSISTANT_ESSAI === '1') }));
  canal('connecter', async () => {
    await finir();
    const moi = attente = new AbortController();
    const { jeton, rendre } = await connecter({ ...reglages, ouvrir, signal: moi.signal });
    if (attente !== moi) { await rendre(); throw new ErreurCloudflare('annule'); }
    attente = null;
    session = { cf: clientCloudflare(jeton, fetch), rendre, zones: [] };
    garder();
    try { session.zones = await domaines(session.cf); } catch (e) { await finir(); throw e; }
    return { domaines: session.zones.map(({ id, nom, chez, actif }) => ({ id, nom, chez, actif })) };
  });
  canal('examiner', async ({ domaine }) => { const z = zone(domaine); return examiner(session.cf, z); });
  canal('poser', async ({ domaine, code }) => { const z = zone(domaine); return poser(session.cf, z, code); });
  canal('diriger', async ({ domaine, accord, compte }) => { const z = zone(domaine); return diriger(session.cf, z, accord, { noter: (infos) => noter(compte, infos) }); });
  canal('finir', async () => { await finir(); return {}; });
}

module.exports = { NOM, MODULES, REGLAGES, ErreurCloudflare, clientCloudflare, domaines, examiner, poser, diriger, installerAssistant };
