// Espace de fichiers chiffré : dossiers, envoi et lecture du contenu, versions, corbeille,
// partage entre membres. Tout ce que le serveur reçoit est déjà chiffré par l'appareil ; voir
// services/fichiers.js pour le modèle de clés et docs/stockage-et-fichiers.md (lot 2).
import { Router } from 'express';
import { existsSync } from 'node:fs';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { db } from '../db.js';
import { authRequired } from '../auth.js';
import { receiveUpload, streamBlob } from './attachments.js';
import { blobPath, touchTransfer, storageError, UPLOAD_LIMITS } from '../services/attachment-storage.js';
import { adresseEnregistree } from '../services/address-reservation.js';
import {
  acces, auMoins, ancetres, descendants, idValide, nouvelId, profondeur, purgerArbre, elaguerVersions,
  quota, tailleClaire, lienValide, sousLien, LIMITES_FICHIERS, AVEC_TAILLE, vue,
  metaValide, renommerNoeud, listerVersions, restaurerVersion, arreterEnvoisSansDroit, creerNoeud, retirerVide, jeterNoeud, jetePar, arreterEnvoisHorsDroit, signatureSure,
} from '../services/fichiers.js';
import {
  demanderEnvoi, lireEnvoi, vueEnvoi, ecrirePaquet, abandonnerEnvoi, envoisDe, envoisDans, publierVersion, changerBase, opaque, lireChiffrement,
} from '../services/fichiers-envois.js';
import { federationActive, decouper, estDomaineDistant } from '../federation/config.js';
import { adresseDe } from '../federation/service.js';
import {
  membreDistant, annoncerPartage, annoncerRetrait, listerDistants, dossierDistant, contenuDistant, quitterDistant, ErreurDistante,
} from '../federation/fichiers.js';
import {
  CAPACITE_ECRITURE, renommerDistant, restaurerDistant, versionsDistantes, envoisDistants, ouvrirEnvoiDistant, envoiDistant,
  abandonDistant, paquetDistant, creerDistant, retirerVideDistant, jeterDistant, envoisDuDossierDistant,
} from '../federation/fichiers-ecriture.js';
import { saitFaire, ErreurFederation } from '../federation/pairs.js';

const router = Router();

const cleValide = (c) => opaque(c, 8192);

const lireNoeud = (id) => db.prepare(`${AVEC_TAILLE} WHERE n.id = ?`).get(id);

// Le nœud demandé, si `req.user` a au moins `requis` dessus ; sinon la réponse est déjà partie.
function exiger(req, res, requis, { corbeille = false, id = req.params.id } = {}) {
  const a = acces(req.user.id, id);
  if (!a) { res.status(404).json({ error: 'Fichier introuvable' }); return null; }
  if (!auMoins(a.droit, requis)) { res.status(403).json({ error: 'Vous n’avez pas ce droit sur ce fichier' }); return null; }
  if (a.dansCorbeille && !corbeille) { res.status(409).json({ error: 'Ce fichier est dans la corbeille', code: 'corbeille' }); return null; }
  return a;
}

function compteMembre(email) {
  const adresse = adresseEnregistree(String(email || ''));
  if (!adresse) return null;
  return db.prepare('SELECT id, email, display_name, public_key FROM users WHERE email = ? AND is_box = 0 AND is_system = 0 AND distant_domaine IS NULL').get(adresse) || null;
}

// Un membre d'un AUTRE serveur Crymios (docs/stockage-et-fichiers.md, L8) : le correspondant
// que l'appareil vient de résoudre par /users/recipients (clé attestée par son serveur).
function membreAutreServeur(email) {
  const p = decouper(String(email || ''));
  if (!p || !federationActive() || !estDomaineDistant(p.domaine)) return null;
  return membreDistant(p.adresse);
}

// ── Liens de partage : lecture publique, sans session ────────────────────────
// Qui a le lien lit l'élément partagé et tout ce qu'il contient, rien d'autre. La clé de
// l'élément est enveloppée sous la clé du lien, qui reste dans le fragment de l'adresse :
// le serveur rend des octets qu'il ne sait pas ouvrir.
const MAX_LIENS = 50;
const publique = (res) => res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
const vuePublique = (n, extra = {}) => {
  const v = vue(n, { partages: 0, ...extra });
  delete v.corbeilleLe;
  return v;
};

// Lien protégé par un mot de passe. La clé de l'élément est enveloppée sous une clé tirée du
// fragment ET du mot de passe (sur l'appareil) : sans le mot de passe, le lien seul n'ouvre
// rien. Pour que ce mot de passe ne se devine pas hors ligne, le serveur ne rend rien (ni la
// clé enveloppée, ni la liste, ni le contenu) sans la PREUVE que l'appareil en dérive
// (en-tête X-Lien-Preuve) ; il n'en garde que le SHA-256, et compte les erreurs.
const ESSAIS_MDP = 10;
const FENETRE_MDP_MS = 15 * 60 * 1000;
const echecsMdp = new Map(); // id du lien → { n, depuis }
function tropDEchecs(id) {
  const e = echecsMdp.get(id);
  if (e && Date.now() - e.depuis > FENETRE_MDP_MS) { echecsMdp.delete(id); return false; }
  return !!e && e.n >= ESSAIS_MDP;
}
function noterEchec(id) {
  const e = echecsMdp.get(id);
  if (!e || Date.now() - e.depuis > FENETRE_MDP_MS) echecsMdp.set(id, { n: 1, depuis: Date.now() });
  else e.n += 1;
  if (echecsMdp.size > 10000) echecsMdp.delete(echecsMdp.keys().next().value); // mémoire bornée
}
function preuveJuste(lien, brute) {
  if (typeof brute !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(brute)) return false;
  const recue = createHash('sha256').update(Buffer.from(brute, 'base64')).digest();
  const attendue = Buffer.from(lien.mdp_preuve, 'hex');
  return attendue.length === recue.length && timingSafeEqual(attendue, recue);
}

function lienOuvert(req, res) {
  publique(res);
  const l = lienValide(String(req.params.lien));
  if (!l) { res.status(404).json({ error: 'Ce lien n’existe pas, a expiré ou a été retiré', code: 'lien_mort' }); return null; }
  if (l.lien.mdp_preuve) {
    if (tropDEchecs(l.lien.id)) {
      res.status(429).json({ error: 'Trop d’essais de mot de passe pour ce lien : réessayez dans un quart d’heure.', code: 'mot_de_passe_bloque' });
      return null;
    }
    const brute = req.get('X-Lien-Preuve');
    if (!brute) {
      res.status(401).json({ error: 'Ce partage est protégé par un mot de passe.', code: 'mot_de_passe', sel: l.lien.mdp_sel, iterations: l.lien.mdp_iter });
      return null;
    }
    if (!preuveJuste(l.lien, brute)) {
      noterEchec(l.lien.id);
      res.status(403).json({ error: 'Mot de passe incorrect.', code: 'mot_de_passe_faux', sel: l.lien.mdp_sel, iterations: l.lien.mdp_iter });
      return null;
    }
    echecsMdp.delete(l.lien.id);
  }
  return l;
}

router.get('/publics/:lien', (req, res) => {
  const l = lienOuvert(req, res);
  if (!l) return;
  res.json({ noeud: vuePublique(lireNoeud(l.noeud.id), { parent: null, cle: l.lien.cle }), expireLe: l.lien.expire_le || null });
});

router.get('/publics/:lien/dossier/:id', (req, res) => {
  const l = lienOuvert(req, res);
  if (!l) return;
  const id = String(req.params.id);
  if (!sousLien(l.lien, id)) return res.status(404).json({ error: 'Introuvable dans ce partage' });
  const d = db.prepare('SELECT type FROM fichiers_noeuds WHERE id = ?').get(id);
  if (d?.type !== 'dossier') return res.status(400).json({ error: 'Ce n’est pas un dossier' });
  const noeuds = db.prepare(`${AVEC_TAILLE} WHERE n.parent_id = ? AND n.corbeille_le IS NULL ORDER BY n.type, n.cree_le`).all(id);
  res.json({ dossier: id, noeuds: noeuds.map((n) => vuePublique(n)) });
});

router.get('/publics/:lien/contenu/:id', (req, res) => {
  const l = lienOuvert(req, res);
  if (!l) return;
  const id = String(req.params.id);
  if (!sousLien(l.lien, id)) return res.status(404).json({ error: 'Introuvable dans ce partage' });
  const n = db.prepare('SELECT version_id FROM fichiers_noeuds WHERE id = ?').get(id);
  const v = n?.version_id ? db.prepare('SELECT * FROM fichiers_versions WHERE id = ?').get(n.version_id) : null;
  if (!v) return res.status(404).json({ error: 'Ce fichier n’a pas encore de contenu' });
  let chemin;
  try { chemin = blobPath(v.transfer_id); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  if (!existsSync(chemin)) return res.status(404).json({ error: 'Contenu introuvable sur le disque' });
  touchTransfer(v.transfer_id);
  // Un téléchargement compte une fois : la requête qui part du début (une reprise par plages
  // ne recompte pas). Le compteur dit « combien de fois », jamais « par qui ».
  const plage = req.get('Range');
  if (!plage || /^bytes=0-/.test(plage)) {
    db.prepare('UPDATE fichiers_liens SET telechargements = COALESCE(telechargements, 0) + 1 WHERE id = ? AND telechargements IS NOT NULL').run(l.lien.id);
  }
  res.setHeader('X-Chiffrement', v.chiffrement);
  streamBlob(req, res, { path: chemin, filename: 'fichier.chiffre', mimetype: 'application/octet-stream' });
});

// Tout ce qui suit demande une session.
router.use(authRequired);

// ── Lire ─────────────────────────────────────────────────────────────────────

// Le contenu d'un dossier (ou de sa racine, sans `dossier`).
router.get('/', (req, res) => {
  const dossier = req.query.dossier ? String(req.query.dossier) : null;
  if (!dossier) {
    const noeuds = db.prepare(`${AVEC_TAILLE} WHERE n.proprietaire_id = ? AND n.parent_id IS NULL AND n.corbeille_le IS NULL
      ORDER BY n.type, n.cree_le`).all(req.user.id);
    return res.json({ dossier: null, droit: 'proprietaire', noeuds: noeuds.map((n) => vue(n)) });
  }
  const a = exiger(req, res, 'lecture', { id: dossier });
  if (!a) return;
  if (a.noeud.type !== 'dossier') return res.status(400).json({ error: 'Ce n’est pas un dossier' });
  const noeuds = db.prepare(`${AVEC_TAILLE} WHERE n.parent_id = ? AND n.corbeille_le IS NULL ORDER BY n.type, n.cree_le`).all(dossier);
  // Un membre ne voit pas qui d'autre a accès : le compte des partages est au propriétaire.
  const voitPartages = a.droit === 'proprietaire';
  res.json({ dossier, droit: a.droit, noeuds: noeuds.map((n) => vue(n, voitPartages ? {} : { partages: 0 })) });
});

// Ce que d'autres membres m'ont partagé. La clé rendue est celle enveloppée pour moi.
router.get('/partages-avec-moi', async (req, res) => {
  const rows = db.prepare(`SELECT n.*, v.taille AS taille, v.chiffrement AS chiffrement, p.cle AS cle_pour_moi, p.droit AS droit, p.signature AS signature,
      u.email AS proprio_email, u.display_name AS proprio_nom
    FROM fichiers_partages p JOIN fichiers_noeuds n ON n.id = p.noeud_id
    JOIN users u ON u.id = n.proprietaire_id
    LEFT JOIN fichiers_versions v ON v.id = n.version_id
    WHERE p.membre_id = ? ORDER BY p.cree_le DESC`).all(req.user.id);
  const noeuds = rows.filter((n) => !ancetres(n.id).some((x) => x.corbeille_le)).map((n) => vue(n, {
    cle: n.cle_pour_moi, partages: 0, droit: n.droit, ...(n.signature ? { signature: JSON.parse(n.signature) } : {}),
    proprietaire: { email: n.proprio_email, nom: n.proprio_nom || '' },
  }));
  // Et ce que des membres d'autres serveurs m'ont partagé (relayé, rafraîchi auprès d'eux).
  let distants = [];
  try { distants = await listerDistants(req.user.id); } catch (e) { console.error('[fichiers] partages distants :', e.message); }
  res.json({ noeuds: [...noeuds, ...distants] });
});

// ── Éléments d'un autre serveur, relayés pour la session ─────────────────────
const relayer = (traiter) => async (req, res) => {
  try {
    const r = await traiter(req, res);
    if (r) res.json(r);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof ErreurDistante) return res.status(e.statut).json({ error: e.message, ...e.details });
    console.error('[fichiers] distant :', e);
    res.status(500).json({ error: 'Erreur interne' });
  }
};
router.get('/distants/:domaine/dossier/:id', relayer((req) => dossierDistant(req.user.id, req.params.domaine, req.params.id)));
router.get('/distants/:domaine/contenu/:id', relayer((req, res) => {
  const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''));
  return contenuDistant(req.user.id, req.params.domaine, req.params.id, {
    version: req.query.version ? Number(req.query.version) : null, debut: m ? Number(m[1]) : 0,
  }, res);
}));
// Modifier, si le propriétaire l'a permis (federation/fichiers-ecriture.js) : c'est son serveur qui décide.
const D = '/distants/:domaine';
const deD = (req) => [req.user.id, req.params.domaine];
router.post(`${D}/noeuds`, relayer(async (req, res) => { res.status(201).json(await creerDistant(...deD(req), req.body)); }));
router.delete(`${D}/noeuds/:id/vide`, relayer((req) => retirerVideDistant(...deD(req), req.params.id)));
router.get(`${D}/envois`, relayer((req) => envoisDuDossierDistant(...deD(req), String(req.query.dossier || ''))));
router.patch(`${D}/noeuds/:id`, relayer((req) => renommerDistant(...deD(req), req.params.id, req.body)));
router.post(`${D}/noeuds/:id/corbeille`, relayer((req) => jeterDistant(...deD(req), req.params.id, req.body)));
router.get(`${D}/noeuds/:id/versions`, relayer((req) => versionsDistantes(...deD(req), req.params.id)));
router.post(`${D}/noeuds/:id/versions/:vid/restaurer`, relayer((req) => restaurerDistant(...deD(req), req.params.id, req.params.vid)));
router.get(`${D}/noeuds/:id/envois`, relayer((req) => envoisDistants(...deD(req), req.params.id)));
router.post(`${D}/noeuds/:id/envois`, relayer(async (req, res) => { res.status(201).json(await ouvrirEnvoiDistant(...deD(req), req.params.id, req.body)); }));
router.get(`${D}/envois/:eid`, relayer((req) => envoiDistant(...deD(req), req.params.eid)));
router.delete(`${D}/envois/:eid`, relayer((req) => abandonDistant(...deD(req), req.params.eid)));
router.put(`${D}/envois/:eid`, async (req, res) => {
  await relayer(async () => {
    const r = await paquetDistant(req, res, ...deD(req), req.params.eid);
    res.status(r.statut).json(r.corps);
  })(req, res);
  if (!req.readableEnded) req.resume(); // refusé avant lecture : ne pas laisser la connexion en suspens
});
router.delete('/distants/:domaine/:id', relayer((req) => quitterDistant(req.user.id, req.params.domaine, req.params.id)));

// La corbeille, avec pour chaque élément la chaîne de ses dossiers : l'appareil en a besoin
// pour ouvrir sa clé (enveloppée par celle de son dossier).
router.get('/corbeille', (req, res) => {
  const rows = db.prepare(`${AVEC_TAILLE} WHERE n.proprietaire_id = ? AND n.corbeille_le IS NOT NULL ORDER BY n.corbeille_le DESC`)
    .all(req.user.id);
  const noeuds = rows.map((n) => {
    const chaine = ancetres(n.id).slice(1).reverse().map((x) => {
      const d = db.prepare('SELECT id, parent_id, cle, meta, meta_iv FROM fichiers_noeuds WHERE id = ?').get(x.id);
      return { id: d.id, parent: d.parent_id, cle: d.cle, meta: d.meta, metaIv: d.meta_iv };
    });
    return vue(n, { chaine, jetePar: jetePar(n) });
  });
  res.json({ noeuds, joursAvantEffacement: LIMITES_FICHIERS.corbeilleJours });
});

router.get('/quota', (req, res) => res.json(quota(req.user.id)));

// ── Créer ────────────────────────────────────────────────────────────────────

// Un dossier, ou un fichier encore vide (son contenu suit par PUT …/contenu).
router.post('/noeuds', (req, res) => {
  const b = req.body || {};
  let parent = null;
  if (b.parent) {
    const a = exiger(req, res, 'ecriture', { id: String(b.parent) });
    if (!a) return;
    parent = a.noeud;
  }
  try { res.status(201).json({ noeud: vue(creerNoeud(req.user.id, b, parent)) }); } catch (e) { refuser(res, e, 'Création impossible'); }
});

// Un fichier créé puis resté sans contenu (envoi refusé, abandonné) : qui l'a créé le retire.
router.delete('/noeuds/:id/vide', (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (!a) return;
  if (!retirerVide(req.user.id, a.noeud)) return res.status(409).json({ error: 'Ce fichier a déjà un contenu' });
  res.json({ ok: true });
});

// Le contenu chiffré d'un fichier : chaque envoi fait une version.
router.put('/noeuds/:id/contenu', async (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (!a) { req.resume(); return; }
  if (a.noeud.type !== 'fichier') { req.resume(); return res.status(400).json({ error: 'Un dossier n’a pas de contenu' }); }
  const chiffrement = lireChiffrement(req.get('X-Chiffrement'));
  if (!chiffrement) { req.resume(); return res.status(400).json({ error: 'Paramètres de chiffrement absents ou invalides' }); }
  const transferId = `fic-${randomUUID()}`;
  const noeudId = a.noeud.id;
  const reponse = {};
  await receiveUpload(req, res, transferId, UPLOAD_LIMITS.file, async (_partiel, taille) => ({
    response: reponse,
    commit() {
      // Jeté ou effacé pendant l'envoi : refuser, receiveUpload efface le blob.
      const n = db.prepare('SELECT id FROM fichiers_noeuds WHERE id = ? AND corbeille_le IS NULL').get(noeudId);
      if (!n) throw storageError(404, 'Fichier introuvable');
      const v = db.prepare('INSERT INTO fichiers_versions (noeud_id, transfer_id, taille, chiffrement, auteur_id) VALUES (?, ?, ?, ?, ?)')
        .run(noeudId, transferId, taille, chiffrement, req.user.id);
      db.prepare("UPDATE fichiers_noeuds SET version_id = ?, maj_le = datetime('now') WHERE id = ?").run(v.lastInsertRowid, noeudId);
      Object.assign(reponse, { ok: true, versionId: Number(v.lastInsertRowid), taille: tailleClaire(taille, chiffrement) });
    },
  }));
  if (res.statusCode === 201) elaguerVersions(noeudId);
});

// ── Envois qui se reprennent (services/fichiers-envois.js) ───────────────────
// Le même contenu chiffré que ci-dessus, mais en plusieurs requêtes : une coupure ne perd que
// le paquet en cours. Seul l'auteur d'un envoi le poursuit, le consulte ou l'abandonne (le
// propriétaire du fichier peut aussi l'abandonner).

// Un refus des services : son message, et ce que l'appareil doit savoir pour continuer.
const refuser = (res, e, sinon, extra = {}) => res.status(e.status || 500).json({
  error: e.status ? e.message : sinon, code: e.code || null, ...(e.versionActuelle === undefined ? {} : { versionActuelle: e.versionActuelle, par: e.parUtilisateur?.email || null }), ...extra,
});

// `versionBase` (facultatif) : la version que l'appareil remplace. Une autre depuis : 409 « conflit ».
router.post('/noeuds/:id/envois', (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (!a) return;
  try { res.status(201).json({ envoi: vueEnvoi(demanderEnvoi(a.noeud, req.user.id, req.body)) }); } catch (e) { refuser(res, e, 'Envoi impossible'); }
});
router.get('/noeuds/:id/envois', (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (a) res.json({ envois: envoisDe(req.user.id, a.noeud.id).map(vueEnvoi) });
});

// Mes envois inachevés dans un dossier (`dossier`, ou la racine sans) : de quoi reconnaître,
// sur l'appareil, un fichier qu'on redépose après un rechargement.
router.get('/envois', (req, res) => {
  const dossier = req.query.dossier ? String(req.query.dossier) : null;
  if (dossier && !exiger(req, res, 'lecture', { id: dossier })) return;
  const lignes = envoisDans(req.user.id, dossier);
  res.json({ envois: lignes.map((e) => ({ ...vueEnvoi(e), noeud: vue(lireNoeud(e.noeud_id)) })) });
});

function monEnvoi(req, res, { proprietaireAussi = false } = {}) {
  const e = lireEnvoi(req.params.eid);
  const ok = e && (e.auteur_id === req.user.id
    || (proprietaireAussi && acces(req.user.id, e.noeud_id)?.droit === 'proprietaire'));
  if (!ok) { res.status(404).json({ error: 'Envoi introuvable ou abandonné', code: 'envoi_perdu' }); return null; }
  return e;
}

router.get('/envois/:eid', (req, res) => {
  const e = monEnvoi(req, res);
  if (e) res.json({ envoi: vueEnvoi(e) });
});

// Un paquet, à la position `X-Debut` (qui doit être la position confirmée, `recu`).
router.put('/envois/:eid', async (req, res) => {
  let e = monEnvoi(req, res);
  if (!e) { req.resume(); return; }
  const a = exiger(req, res, 'ecriture', { id: e.noeud_id });
  if (!a) { req.resume(); return; }
  const debut = Number(req.get('X-Debut'));
  try {
    if (req.get('X-Version-Base') !== undefined) e = changerBase(e, Number(req.get('X-Version-Base')));
    const r = await ecrirePaquet(req, e, debut, publierVersion(e.noeud_id, req.user.id));
    if (!r.termine) return res.json({ recu: r.recu, taille: r.taille });
    elaguerVersions(e.noeud_id);
    res.status(201).json({ ok: true, recu: r.recu, ...r.resultat });
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    // Après un refus, fermer plutôt que de lire le reste d'un paquet qu'on n'écrira pas.
    res.setHeader('Connection', 'close');
    const apres = lireEnvoi(e.id);
    refuser(res, err, 'Paquet non enregistré', { recu: apres ? apres.recu : null });
  }
});

router.delete('/envois/:eid', (req, res) => {
  const e = monEnvoi(req, res, { proprietaireAussi: true });
  if (!e) return;
  abandonnerEnvoi(e);
  res.json({ ok: true });
});

// ── Lire le contenu ──────────────────────────────────────────────────────────

router.get('/noeuds/:id/contenu', (req, res) => {
  const a = exiger(req, res, 'lecture');
  if (!a) return;
  const vid = req.query.version ? Number(req.query.version) : a.noeud.version_id;
  const v = db.prepare('SELECT * FROM fichiers_versions WHERE id = ? AND noeud_id = ?').get(vid, a.noeud.id);
  if (!v) return res.status(404).json({ error: 'Ce fichier n’a pas encore de contenu' });
  let chemin;
  try { chemin = blobPath(v.transfer_id); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  // Contenu absent : le dire, sans rien effacer (un fichier n'est pas une pièce jointe à usage unique).
  if (!existsSync(chemin)) return res.status(404).json({ error: 'Contenu introuvable sur le disque' });
  touchTransfer(v.transfer_id);
  res.setHeader('X-Chiffrement', v.chiffrement);
  res.setHeader('X-Version', String(v.id));
  res.setHeader('Cache-Control', 'no-store');
  streamBlob(req, res, { path: chemin, filename: 'fichier.chiffre', mimetype: 'application/octet-stream' });
});

router.get('/noeuds/:id/versions', (req, res) => {
  const a = exiger(req, res, 'lecture');
  if (!a) return;
  res.json(listerVersions(a.noeud));
});

router.post('/noeuds/:id/versions/:vid/restaurer', (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (!a) return;
  if (!restaurerVersion(a.noeud.id, req.params.vid)) return res.status(404).json({ error: 'Version introuvable' });
  res.json({ noeud: vue(lireNoeud(a.noeud.id)) });
});

// ── Modifier ─────────────────────────────────────────────────────────────────

// Renommer ({ meta, metaIv }) ou déplacer ({ parent, cle } : la clé ré-enveloppée pour le
// nouveau dossier, ou pour le propriétaire à la racine). Déplacer est au propriétaire.
router.patch('/noeuds/:id', (req, res) => {
  const b = req.body || {};
  const renommer = b.meta !== undefined || b.metaIv !== undefined;
  const deplacer = b.parent !== undefined;
  if (!renommer && !deplacer) return res.status(400).json({ error: 'Rien à modifier' });
  if (renommer && !metaValide(b)) return res.status(400).json({ error: 'Nom chiffré mal formé' });
  const a = exiger(req, res, deplacer ? 'proprietaire' : 'ecriture');
  if (!a) return;
  if (deplacer) {
    if (!cleValide(b.cle)) return res.status(400).json({ error: 'Clé ré-enveloppée manquante' });
    const parent = b.parent ? String(b.parent) : null;
    if (parent) {
      const p = acces(req.user.id, parent);
      if (!p || p.droit !== 'proprietaire' || p.dansCorbeille) return res.status(404).json({ error: 'Dossier de destination introuvable' });
      if (p.noeud.type !== 'dossier') return res.status(400).json({ error: 'On ne range que dans un dossier' });
      if (descendants(a.noeud.id).includes(parent)) return res.status(400).json({ error: 'Un dossier ne peut pas entrer dans lui-même' });
      if (profondeur(parent) + 1 >= LIMITES_FICHIERS.profondeur) return res.status(400).json({ error: 'Trop de dossiers imbriqués' });
    }
    db.prepare("UPDATE fichiers_noeuds SET parent_id = ?, cle = ?, maj_le = datetime('now') WHERE id = ?").run(parent, b.cle, a.noeud.id);
    arreterEnvoisHorsDroit(a.noeud.id);
  }
  if (renommer) {
    try { renommerNoeud(a.noeud.id, b, b.base); } catch (e) { return refuser(res, e, 'Renommage impossible'); }
  }
  res.json({ noeud: vue(lireNoeud(a.noeud.id)) });
});

// ── Corbeille ────────────────────────────────────────────────────────────────

// À la corbeille du propriétaire, par lui ou par un membre qui peut modifier le dossier.
router.post('/noeuds/:id/corbeille', (req, res) => {
  const a = exiger(req, res, 'ecriture');
  if (!a) return;
  try { jeterNoeud(req.user.id, a, req.body?.versionBase); } catch (e) { return refuser(res, e, 'Mise à la corbeille impossible'); }
  arreterEnvoisHorsDroit(a.noeud.id);
  res.json({ ok: true, joursAvantEffacement: LIMITES_FICHIERS.corbeilleJours });
});

router.post('/noeuds/:id/restaurer', (req, res) => {
  const a = exiger(req, res, 'proprietaire', { corbeille: true });
  if (!a) return;
  if (!a.noeud.corbeille_le) return res.status(409).json({ error: 'Cet élément n’est pas dans la corbeille' });
  if (ancetres(a.noeud.id).slice(1).some((x) => x.corbeille_le)) {
    return res.status(409).json({ error: 'Son dossier est aussi dans la corbeille : restaurez d’abord le dossier', code: 'parent_corbeille' });
  }
  db.prepare('UPDATE fichiers_noeuds SET corbeille_le = NULL, corbeille_par = NULL WHERE id = ?').run(a.noeud.id);
  res.json({ noeud: vue(lireNoeud(a.noeud.id)) });
});

// Effacer pour de bon : seulement ce qui est déjà dans la corbeille.
router.delete('/noeuds/:id', (req, res) => {
  const a = exiger(req, res, 'proprietaire', { corbeille: true });
  if (!a) return;
  if (!a.noeud.corbeille_le) return res.status(409).json({ error: 'Mettez d’abord cet élément à la corbeille' });
  res.json({ ok: true, effaces: purgerArbre(a.noeud.id) });
});

router.post('/corbeille/vider', (req, res) => {
  const ids = db.prepare('SELECT id FROM fichiers_noeuds WHERE proprietaire_id = ? AND corbeille_le IS NOT NULL').all(req.user.id);
  let effaces = 0;
  for (const { id } of ids) if (db.prepare('SELECT 1 FROM fichiers_noeuds WHERE id = ?').get(id)) effaces += purgerArbre(id);
  res.json({ ok: true, effaces });
});

// ── Partage entre membres ────────────────────────────────────────────────────

router.get('/noeuds/:id/partages', (req, res) => {
  const a = exiger(req, res, 'proprietaire');
  if (!a) return;
  const rows = db.prepare(`SELECT p.droit, p.cree_le, p.signature, u.email, u.display_name, u.distant_domaine FROM fichiers_partages p
    JOIN users u ON u.id = p.membre_id WHERE p.noeud_id = ? ORDER BY p.cree_le`).all(a.noeud.id);
  res.json({ partages: rows.map((p) => ({ email: p.email, nom: p.display_name || '', droit: p.droit, creeLe: p.cree_le, distant: p.distant_domaine || null, signe: !!p.signature })) });
});

// Partager (ou changer le droit) : `cle` est la clé du nœud enveloppée pour le membre.
router.put('/noeuds/:id/partages', async (req, res) => {
  const { email, droit, cle } = req.body || {};
  const signature = signatureSure(req.body?.signature);
  if (!['lecture', 'ecriture'].includes(droit) || !cleValide(cle) || (req.body.signature != null && !signature)) return res.status(400).json({ error: 'Partage mal formé' });
  const a = exiger(req, res, 'proprietaire');
  if (!a) return;
  const local = compteMembre(email);
  const m = local || membreAutreServeur(email);
  if (!m || !m.public_key) return res.status(404).json({ error: 'Aucun membre de ce serveur à cette adresse', code: 'membre_inconnu' });
  if (m.id === req.user.id) return res.status(400).json({ error: 'Ce fichier est déjà à vous' });
  const proprio = local ? null : db.prepare('SELECT id, email, display_name, distant_domaine FROM users WHERE id = ?').get(req.user.id);
  if (!local) {
    if (!adresseDe(proprio)) return res.status(400).json({ error: 'Votre compte n’a pas d’adresse joignable depuis les autres serveurs.', code: 'sans_adresse' });
    // Un serveur plus ancien ne saurait pas relayer une modification : le dire maintenant, plutôt
    // que de laisser la personne d'en face devant un partage qui ne tient pas sa promesse.
    if (droit === 'ecriture') {
      const d = m.distant_domaine;
      const partage = () => JSON.stringify(db.prepare('SELECT droit, cle FROM fichiers_partages WHERE noeud_id = ? AND membre_id = ?').get(a.noeud.id, m.id) || null);
      const avant = partage();
      try {
        if (!(await saitFaire(d, CAPACITE_ECRITURE))) return res.status(409).json({ error: `Le serveur ${d} n’est pas encore à jour : ses membres peuvent seulement lire.`, code: 'distant_lecture' });
      } catch (e) {
        return res.status(502).json({ error: e instanceof ErreurFederation && e.code === 'bloque' ? e.message : `Le serveur ${d} ne répond pas pour l’instant : réessayez plus tard.` });
      }
      // Le temps de cette question, le fichier a pu changer de mains ou partir à la corbeille.
      if (!exiger(req, res, 'proprietaire')) return;
      if (partage() !== avant) return res.status(409).json({ error: 'Ce partage vient d’être changé ailleurs : vérifiez-le puis recommencez.' });
    }
  }
  db.prepare(`INSERT INTO fichiers_partages (noeud_id, membre_id, droit, cle, par_id, signature) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (noeud_id, membre_id) DO UPDATE SET droit = excluded.droit, cle = excluded.cle, signature = excluded.signature`)
    .run(a.noeud.id, m.id, droit, cle, req.user.id, signature && JSON.stringify(signature));
  if (droit === 'lecture') arreterEnvoisSansDroit(m.id);
  if (!local) annoncerPartage(a.noeud.id, m, proprio);
  res.json({ ok: true, membre: { email: m.email, nom: m.display_name || '', distant: m.distant_domaine || null }, droit });
});

// Ramener une modification à la lecture. À part, parce que cela doit toujours marcher tout de suite :
// sans la clé du membre, donc sans son serveur, même éteint. Ou poser la signature du propriétaire sur
// un partage d'avant elle.
router.patch('/noeuds/:id/partages', (req, res) => {
  const { email, droit } = req.body || {};
  const signature = signatureSure(req.body?.signature);
  if (signature ? droit !== undefined : droit !== 'lecture') return res.status(400).json({ error: 'Partage mal formé' });
  const a = exiger(req, res, 'proprietaire');
  if (!a) return;
  const m = compteMembre(email) || membreAutreServeur(email);
  const r = m && (signature
    ? db.prepare('UPDATE fichiers_partages SET signature = ? WHERE noeud_id = ? AND membre_id = ?').run(JSON.stringify(signature), a.noeud.id, m.id)
    : db.prepare("UPDATE fichiers_partages SET droit = 'lecture' WHERE noeud_id = ? AND membre_id = ? AND droit = 'ecriture'").run(a.noeud.id, m.id));
  if (!r?.changes) return res.status(404).json({ error: 'Partage introuvable' });
  arreterEnvoisSansDroit(m.id);
  if (m.distant_domaine) annoncerPartage(a.noeud.id, m, db.prepare('SELECT id, email, display_name, distant_domaine FROM users WHERE id = ?').get(req.user.id));
  res.json({ ok: true, membre: { email: m.email, nom: m.display_name || '', distant: m.distant_domaine || null }, droit });
});

// Retirer un partage : le propriétaire pour n'importe qui, un membre pour lui-même.
router.delete('/noeuds/:id/partages', (req, res) => {
  if (!idValide(req.params.id)) return res.status(404).json({ error: 'Fichier introuvable' });
  const m = compteMembre(req.query.email) || membreAutreServeur(req.query.email);
  if (!m) return res.status(404).json({ error: 'Partage introuvable' });
  const a = acces(req.user.id, req.params.id);
  const lui = m.id === req.user.id;
  if (!lui && a?.droit !== 'proprietaire') return res.status(404).json({ error: 'Fichier introuvable' });
  const r = db.prepare('DELETE FROM fichiers_partages WHERE noeud_id = ? AND membre_id = ?').run(req.params.id, m.id);
  if (!r.changes) return res.status(404).json({ error: 'Partage introuvable' });
  arreterEnvoisSansDroit(m.id);
  if (m.distant_domaine) annoncerRetrait(req.params.id, m);
  res.json({ ok: true });
});

// ── Liens de partage (au propriétaire) ───────────────────────────────────────

const vueLien = (l) => ({
  id: l.id, noeud: l.noeud_id, expireLe: l.expire_le || null, creeLe: l.cree_le,
  protege: !!l.mdp_preuve,
  // null : lien créé avant le compteur, on ne sait pas.
  telechargements: l.telechargements == null ? null : l.telechargements,
});
// Mot de passe d'un lien, tel que l'appareil l'envoie : sel (16 octets), nombre d'itérations
// PBKDF2, preuve (32 octets). Rend les colonnes à poser, null sans mot de passe, false si abîmé.
function lireMotDePasse(m) {
  if (m == null) return null;
  const sel = typeof m.sel === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(m.sel) ? m.sel : null;
  const iter = m.iterations;
  const preuve = typeof m.preuve === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(m.preuve) ? m.preuve : null;
  if (!sel || !preuve || !Number.isInteger(iter) || iter < 100000 || iter > 5000000) return false;
  return { sel, iter, preuve: createHash('sha256').update(Buffer.from(preuve, 'base64')).digest('hex') };
}

router.get('/noeuds/:id/liens', (req, res) => {
  const a = exiger(req, res, 'proprietaire');
  if (!a) return;
  const rows = db.prepare(`SELECT * FROM fichiers_liens WHERE noeud_id = ? AND (expire_le IS NULL OR expire_le > datetime('now'))
    ORDER BY cree_le DESC`).all(a.noeud.id);
  res.json({ liens: rows.map(vueLien) });
});

// Créer un lien : `cle` est la clé de l'élément enveloppée sous la clé du lien (fragment).
router.post('/noeuds/:id/liens', (req, res) => {
  const { cle, expireJours, motDePasse } = req.body || {};
  if (!cleValide(cle)) return res.status(400).json({ error: 'Clé du lien manquante' });
  const mdp = lireMotDePasse(motDePasse);
  if (mdp === false) return res.status(400).json({ error: 'Mot de passe du lien mal formé' });
  const jours = expireJours == null ? null : Number(expireJours);
  if (jours !== null && (!Number.isInteger(jours) || jours < 1 || jours > 365)) {
    return res.status(400).json({ error: 'Durée de validité invalide (1 à 365 jours, ou sans fin)' });
  }
  const a = exiger(req, res, 'proprietaire');
  if (!a) return;
  const nb = db.prepare('SELECT COUNT(*) AS n FROM fichiers_liens WHERE noeud_id = ?').get(a.noeud.id).n;
  if (nb >= MAX_LIENS) return res.status(429).json({ error: 'Trop de liens pour cet élément : retirez-en d’abord' });
  const id = nouvelId();
  db.prepare(`INSERT INTO fichiers_liens (id, noeud_id, cle, cree_par, expire_le, mdp_sel, mdp_iter, mdp_preuve, telechargements)
    VALUES (?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', '+' || ? || ' days') END, ?, ?, ?, 0)`)
    .run(id, a.noeud.id, cle, req.user.id, jours, jours, mdp?.sel ?? null, mdp?.iter ?? null, mdp?.preuve ?? null);
  res.status(201).json({ lien: vueLien(db.prepare('SELECT * FROM fichiers_liens WHERE id = ?').get(id)) });
});

// Retirer un lien : il cesse de servir aussitôt, même pour qui l'a déjà reçu.
router.delete('/liens/:id', (req, res) => {
  const l = idValide(req.params.id) ? db.prepare('SELECT * FROM fichiers_liens WHERE id = ?').get(req.params.id) : null;
  const a = l ? acces(req.user.id, l.noeud_id) : null;
  if (!l || a?.droit !== 'proprietaire') return res.status(404).json({ error: 'Lien introuvable' });
  db.prepare('DELETE FROM fichiers_liens WHERE id = ?').run(l.id);
  res.json({ ok: true });
});

export default router;
