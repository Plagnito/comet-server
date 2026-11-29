// Release « de chantier » : remplace le stockage d'artefacts d'Actions entre les jobs de
// construction (un par OS) et le job de publication de desktop.yml.
//
// Pourquoi : ce stockage compte dans un quota du COMPTE, partagé par tous les dépôts. Plein,
// il fait échouer toute construction (« Artifact storage quota has been hit ») et ne se
// libère qu'après 6 à 12 h. Les fichiers d'une Release ne comptent pas dans ce quota.
//
// Les fichiers déposés portent le suffixe « .envoi » : le serveur Crymios sert la release la
// plus récente qui contient un installateur (.exe/.dmg/.AppImage), et une release de chantier
// à moitié remplie ne doit jamais être prise pour la vraie.
//
//   node scripts/release-chantier.mjs creer     <tag>
//   node scripts/release-chantier.mjs deposer   <tag> <dossier>   (installateurs, .blockmap, latest*.yml)
//   node scripts/release-chantier.mjs recuperer <tag> <dossier>   (retire le suffixe)
//   node scripts/release-chantier.mjs supprimer <tag>
//   node scripts/release-chantier.mjs nettoyer  [heures=6]        (chantiers abandonnés : run annulé…)
//
// Variables : GH_TOKEN (ou GITHUB_TOKEN), GITHUB_REPOSITORY (owner/dépôt).
import fs from 'node:fs';
import path from 'node:path';

export const SUFFIXE = '.envoi';
export const PREFIXE_CHANTIER = 'chantier-';
const A_DEPOSER = /\.(exe|dmg|AppImage|deb|blockmap|yml)$/;

export const nomDepose = (nom) => `${nom}${SUFFIXE}`;
export const nomRecupere = (nom) => (nom.endsWith(SUFFIXE) ? nom.slice(0, -SUFFIXE.length) : null);
export const aDeposer = (nom) => A_DEPOSER.test(nom) && nom !== 'builder-debug.yml' && nom !== 'builder-effective-config.yaml';

const DEPOT = process.env.GITHUB_REPOSITORY || '';
const JETON = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const entetes = (extra = {}) => ({
  Authorization: `Bearer ${JETON}`, Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'crymios-ci', ...extra,
});

async function api(methode, url, corps, extra) {
  const r = await fetch(url.startsWith('http') ? url : `https://api.github.com/repos/${DEPOT}${url}`, {
    method: methode, headers: entetes(extra), body: corps,
  });
  if (!r.ok) throw new Error(`${methode} ${url} → ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

// Les brouillons n'ont pas de tag git : /releases/tags/<tag> ne les trouve pas, on parcourt la liste.
async function releasesDuTag(tag) {
  const trouvees = [];
  for (let page = 1; page <= 10; page++) {
    const liste = await api('GET', `/releases?per_page=100&page=${page}`);
    trouvees.push(...liste.filter((r) => r.tag_name === tag));
    if (liste.length < 100) break;
  }
  return trouvees;
}
async function uneRelease(tag) {
  const r = await releasesDuTag(tag);
  if (r.length !== 1) throw new Error(`release de chantier ${tag} : ${r.length} trouvée(s), 1 attendue`);
  return r[0];
}

const commandes = {
  async creer(tag) {
    if (!tag.startsWith(PREFIXE_CHANTIER)) throw new Error(`le tag doit commencer par ${PREFIXE_CHANTIER}`);
    for (const r of await releasesDuTag(tag)) await api('DELETE', `/releases/${r.id}`);
    const r = await api('POST', '/releases', JSON.stringify({
      tag_name: tag, name: tag, draft: true, body: 'Chantier de construction : supprimée à la publication.',
    }), { 'Content-Type': 'application/json' });
    console.log(`✓ chantier ${tag} (${r.id})`);
  },

  async deposer(tag, dossier) {
    const rel = await uneRelease(tag);
    const fichiers = fs.readdirSync(dossier).filter(aDeposer);
    if (!fichiers.length) throw new Error(`rien à déposer dans ${dossier}`);
    const base = rel.upload_url.replace(/\{.*$/, '');
    for (const nom of fichiers) {
      const contenu = fs.readFileSync(path.join(dossier, nom));
      await api('POST', `${base}?name=${encodeURIComponent(nomDepose(nom))}`, contenu,
        { 'Content-Type': 'application/octet-stream', 'Content-Length': String(contenu.length) });
      console.log(`✓ déposé ${nom} (${contenu.length} o)`);
    }
  },

  async recuperer(tag, dossier) {
    const rel = await uneRelease(tag);
    fs.mkdirSync(dossier, { recursive: true });
    let n = 0;
    for (const a of rel.assets) {
      const nom = nomRecupere(a.name);
      if (!nom) continue;
      const r = await fetch(a.url, { headers: entetes({ Accept: 'application/octet-stream' }), redirect: 'follow' });
      if (!r.ok) throw new Error(`téléchargement ${a.name} → ${r.status}`);
      const octets = Buffer.from(await r.arrayBuffer());
      if (octets.length !== a.size) throw new Error(`${a.name} : ${octets.length} o reçus, ${a.size} attendus`);
      fs.writeFileSync(path.join(dossier, nom), octets);
      console.log(`✓ récupéré ${nom} (${octets.length} o)`);
      n++;
    }
    if (!n) throw new Error(`chantier ${tag} vide`);
  },

  async supprimer(tag) {
    for (const r of await releasesDuTag(tag)) { await api('DELETE', `/releases/${r.id}`); console.log(`✓ supprimé ${tag} (${r.id})`); }
  },

  async nettoyer(heures = '6') {
    const limite = Date.now() - Number(heures) * 3600e3;
    for (let page = 1; page <= 10; page++) {
      const liste = await api('GET', `/releases?per_page=100&page=${page}`);
      for (const r of liste) {
        if (r.draft && r.tag_name.startsWith(PREFIXE_CHANTIER) && Date.parse(r.created_at) < limite) {
          await api('DELETE', `/releases/${r.id}`); console.log(`✓ chantier abandonné supprimé : ${r.tag_name}`);
        }
      }
      if (liste.length < 100) break;
    }
  },
};

const estPrincipal = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (estPrincipal) {
  const [commande, ...args] = process.argv.slice(2);
  if (!commandes[commande]) { console.error('Usage : creer|deposer|recuperer|supprimer|nettoyer …'); process.exit(2); }
  if (!DEPOT || !JETON) { console.error('GITHUB_REPOSITORY et GH_TOKEN requis'); process.exit(2); }
  commandes[commande](...args).catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
}
