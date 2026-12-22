// Relais de courrier personnel (docs/domaine-personnel.md) : le passage vers Internet.
//
// La page signe ses requêtes et ouvre elle-même les messages, mais sa politique de sécurité ne
// lui permet de joindre que son propre serveur. L'app de bureau transporte donc ses requêtes
// jusqu'au relais de la personne, sans passer par le serveur Crymios. Elle ne lit rien : ce qui
// passe ici est scellé.
//
// Ce n'est pas un accès libre au réseau : https seulement, un nom public (jamais une adresse IP
// ni une machine du réseau local), les seules routes du relais, aucun cookie, aucune
// redirection suivie, une réponse de taille bornée.
const REPONSE_MAX = 40 * 1024 * 1024; // un message de 25 Mo, scellé, tient largement
const REQUETE_MAX = 64 * 1024;
const DELAI_MS = 120_000;
const METHODES = ['GET', 'PUT', 'POST', 'DELETE'];
const COMPTE_SUR = /^[a-f0-9]{16,64}$/;

/** L'adresse d'un relais, ramenée à son origine. Lève si elle n'est pas acceptable. */
function origineRelais(brut) {
  let u;
  try { u = new URL(String(brut)); } catch { throw new Error('adresse_invalide'); }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || u.port) throw new Error('adresse_invalide');
  // Un nom à points qui finit par des lettres : ni IP, ni « localhost », ni nom de réseau local.
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(h) || /\.(local|localhost|internal|lan|home|arpa)$/.test(h)) throw new Error('adresse_invalide');
  return u.origin;
}

async function lireBorne(reponse) {
  const morceaux = []; let total = 0;
  for await (const m of reponse.body || []) {
    total += m.byteLength;
    if (total > REPONSE_MAX) throw new Error('reponse_trop_grosse');
    morceaux.push(m);
  }
  return new Uint8Array(Buffer.concat(morceaux));
}

/** Transporte une requête. Rend { statut, type, corps } ou { erreur } ; ne lève pas pour une panne. */
async function demander({ url, methode = 'GET', autorisation = '', corps = null } = {}, { fetch: aller = globalThis.fetch, origine = origineRelais } = {}) {
  let cible;
  try { cible = new URL(String(url)); origine(cible.origin); } catch { return { erreur: 'adresse_invalide' }; }
  if (!METHODES.includes(methode) || !cible.pathname.startsWith('/v1/')) return { erreur: 'requete_refusee' };
  const octets = corps ? new Uint8Array(corps) : undefined;
  if (octets && octets.byteLength > REQUETE_MAX) return { erreur: 'requete_refusee' };
  try {
    const r = await aller(cible, {
      method: methode, body: octets, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(DELAI_MS),
      headers: { Authorization: String(autorisation).slice(0, 1000), ...(octets ? { 'Content-Type': 'application/json' } : {}) },
    });
    return { statut: r.status, type: r.headers.get('content-type') || '', corps: await lireBorne(r) };
  } catch (e) { return { erreur: e.message === 'reponse_trop_grosse' ? e.message : 'injoignable' }; }
}

/** Branche les canaux IPC. Le réglage (l'adresse du relais) est rangé par compte dans les préférences. */
function installerRelaisCourrier({ gardeHandle, lirePrefs, ecrirePrefs }) {
  const ranger = (compte, calculer) => {
    if (!COMPTE_SUR.test(String(compte))) throw new Error('Compte invalide.');
    const prefs = lirePrefs();
    const relais = { ...(prefs.relais || {}) };
    const suivant = calculer(relais[compte]);
    if (suivant) relais[compte] = suivant; else delete relais[compte];
    ecrirePrefs({ ...prefs, relais });
    return suivant || null;
  };
  gardeHandle('relais:demander', (_e, requete) => demander(requete));
  gardeHandle('relais:lire', (_e, { compte }) => (COMPTE_SUR.test(String(compte)) && lirePrefs().relais?.[compte]) || null);
  gardeHandle('relais:regler', (_e, { compte, url }) => ranger(compte, (ancien) => {
    if (!url) return null;
    const origine = origineRelais(url);
    return { ...(ancien?.url === origine ? ancien : {}), url: origine };
  }));
  // Notes de l'assistant (installer-relais.cjs) : `avant`, l'ancienne messagerie, écrit avant d'y
  // toucher ; `domaine`, le domaine dirigé vers ce relais, écrit une fois que c'est fait.
  const noter = (compte, notes) => ranger(compte, (ancien) => ({ ...ancien, ...notes }));
  return { noter };
}

module.exports = { origineRelais, demander, installerRelaisCourrier, REPONSE_MAX };
