import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * La signature du code de la box à une version donnée, que le central RELAIE à ses box.
 *
 * Le central ne signe rien : la clé de publication n'est que dans la construction automatique
 * du dépôt (secret COMET_UPDATE_SIGNING_KEY), qui dépose à chaque version un fichier
 * `<commit>.json` sur la branche `box-signatures` (scripts/signer-box.mjs). Le central le lit
 * avec son jeton GitHub, celui de sa propre mise à jour, et le passe tel quel : la box le
 * vérifie elle-même (server/box/maj-signee.js). Un central compromis peut donc retenir une
 * signature, jamais en fabriquer une.
 *
 * Sources, dans l'ordre :
 *   1. COMET_BOX_SIGNATURES : un dossier local de `<version>.json` (serveur auto-hébergé qui
 *      signe ses propres versions, essais) ;
 *   2. la branche `box-signatures` du dépôt, si un jeton GitHub est configuré.
 * Sans signature, la box ne se met pas à jour seule (elle le dit dans son journal) ; relancer
 * l'installation à la main reste possible.
 */
const REPO = process.env.COMET_REPO || process.env.GITHUB_REPO || 'Plagnito/comet-server';
const BRANCHE = process.env.COMET_BOX_SIGNATURES_BRANCHE || 'box-signatures';
const VERSION_SURE = /^[A-Za-z0-9._-]{1,64}$/;
// La construction signe quelques minutes après le déploiement : on redemande souvent tant
// que la signature manque, jamais une fois trouvée (une version ne change pas de contenu).
const ATTENTE_SI_ABSENTE = 5 * 60 * 1000;

const cache = new Map(); // version → { signature, a }

function depuisDossier(version) {
  const dossier = process.env.COMET_BOX_SIGNATURES;
  if (!dossier) return null;
  try { return JSON.parse(readFileSync(join(dossier, `${version}.json`), 'utf8')); } catch { return null; }
}

async function depuisGitHub(version) {
  const jeton = process.env.GITHUB_TOKEN;
  if (!jeton || !/^[0-9a-f]{40}$/.test(version)) return null;
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${version}.json?ref=${encodeURIComponent(BRANCHE)}`, {
    headers: { Authorization: `Bearer ${jeton}`, 'User-Agent': 'comet-server', Accept: 'application/vnd.github.raw+json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return null;
  return JSON.parse(await r.text());
}

/** La signature pour `version`, ou null. Ne lève jamais : sans signature, pas de mise à jour. */
export async function signatureBox(version) {
  if (typeof version !== 'string' || !VERSION_SURE.test(version)) return null;
  // Un fichier d'une autre version ne passe pas, même déposé au mauvais nom.
  const valable = (s) => (s && typeof s === 'object' && s.version === version ? s : null);
  // Le dossier local se relit à chaque fois (une lecture de fichier) : une signature déposée
  // compte tout de suite.
  const locale = valable(depuisDossier(version));
  if (locale) return locale;
  const connue = cache.get(version);
  if (connue && (connue.signature || Date.now() - connue.a < ATTENTE_SI_ABSENTE)) return connue.signature;
  let signature = null;
  try { signature = valable(await depuisGitHub(version)); } catch { signature = null; }
  cache.set(version, { signature, a: Date.now() });
  return signature;
}

/** Pour les tests. */
export const oublierSignaturesBox = () => cache.clear();
