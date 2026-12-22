import { Router } from 'express';
import { db } from '../db.js';
import { authRequired } from '../auth.js';

// Étape 2 du post-quantique (docs/post-quantique.md) : ré-envelopper en X-Wing les clés AES
// des contenus DÉJÀ stockés. L'appareil lit ici ses propres clés encore en RSA, les ouvre,
// les ré-enveloppe pour sa clé X-Wing, VÉRIFIE qu'il sait rouvrir la nouvelle, et l'envoie.
// Le serveur ne voit que des clés enveloppées, avant comme après ; il ne remplace une clé que
// si c'est toujours celle que l'appareil a lue (deux appareils en même temps, une écriture
// entre-temps : la seconde ne fait rien).
//
// Les contenus eux-mêmes ne changent pas : seule l'enveloppe de leur clé change.
const router = Router();
router.use(authRequired);

// Les clés enveloppées POUR UN COMPTE, par source. `id` : ce qui désigne la ligne pour ce compte.
const COLONNES = [
  { t: 'm', table: 'message_keys', id: 'message_id', compte: 'user_id' },
  { t: 'v', table: 'vault_entries', id: 'id', compte: 'owner_id' },
  { t: 'p', table: 'vault_pending', id: 'id', compte: 'user_id' },
  { t: 'c', table: 'channel_members', id: 'channel_id', compte: 'user_id' },
  { t: 's', table: 'shared_mailbox_members', id: 'box_id', compte: 'user_id' },
];
// Agenda et tâches : la clé de chaque lecteur est dans l'enveloppe JSON `chiffre`.
const ENVELOPPES = [
  { t: 'e', table: 'events' },
  { t: 'x', table: 'event_exceptions' },
  { t: 't', table: 'tasks' },
];
const ORDRE = [...COLONNES.map((s) => s.t), ...ENVELOPPES.map((s) => s.t)];
const XWING = /^xw1:[A-Za-z0-9+/]+={0,2}$/;
const chemin = (uid) => `$.cles."${uid}"`;

function aMigrer(src, uid, apresId, limite) {
  if (src.table && src.compte) {
    return db.prepare(`SELECT ${src.id} AS id, enc_key AS k FROM ${src.table}
      WHERE ${src.compte} = ? AND ${src.id} > ? AND enc_key NOT LIKE 'xw1:%' ORDER BY ${src.id} LIMIT ?`).all(uid, apresId, limite);
  }
  return db.prepare(`SELECT id, json_extract(chiffre, ?) AS k FROM ${src.table}
    WHERE chiffre IS NOT NULL AND id > ? AND json_extract(chiffre, ?) IS NOT NULL
      AND json_extract(chiffre, ?) NOT LIKE 'xw1:%' ORDER BY id LIMIT ?`).all(chemin(uid), apresId, chemin(uid), chemin(uid), limite);
}

function compter(src, uid) {
  if (src.compte) return db.prepare(`SELECT COUNT(*) AS n FROM ${src.table} WHERE ${src.compte} = ? AND enc_key NOT LIKE 'xw1:%'`).get(uid).n;
  return db.prepare(`SELECT COUNT(*) AS n FROM ${src.table} WHERE chiffre IS NOT NULL AND json_extract(chiffre, ?) IS NOT NULL
    AND json_extract(chiffre, ?) NOT LIKE 'xw1:%'`).get(chemin(uid), chemin(uid)).n;
}

const source = (t) => COLONNES.find((s) => s.t === t) || ENVELOPPES.find((s) => s.t === t);

function pret(req, res) {
  const u = db.prepare('SELECT pq_public_key FROM users WHERE id = ?').get(req.user.id);
  if (!u?.pq_public_key) { res.status(409).json({ error: 'Ce compte n’a pas encore de clé post-quantique.', code: 'pq_absente' }); return false; }
  return true;
}

/**
 * GET /api/cles-pq?apres=<t>:<id>&limite=100 → { elements: [{ t, id, k }], suivant, restant }
 * `suivant` : le curseur à repasser, null quand tout a été parcouru.
 */
router.get('/', (req, res) => {
  if (!pret(req, res)) return;
  const uid = req.user.id;
  const limite = Math.min(Math.max(Number(req.query.limite) || 100, 1), 500);
  const [tC, idC] = String(req.query.apres || '').split(':');
  let debut = Math.max(ORDRE.indexOf(tC), 0);
  let apresId = ORDRE.includes(tC) ? Number(idC) || 0 : 0;
  const elements = [];
  for (let i = debut; i < ORDRE.length && elements.length < limite; i++) {
    const src = source(ORDRE[i]);
    for (const r of aMigrer(src, uid, i === debut ? apresId : 0, limite - elements.length)) elements.push({ t: src.t, id: r.id, k: r.k });
  }
  const dernier = elements[elements.length - 1];
  const restant = ORDRE.reduce((n, t) => n + compter(source(t), uid), 0);
  res.set('Cache-Control', 'no-store').json({ elements, suivant: elements.length === limite && dernier ? `${dernier.t}:${dernier.id}` : null, restant });
});

/** POST /api/cles-pq { elements: [{ t, id, ancienne, nouvelle }] } → { remplaces } */
router.post('/', (req, res) => {
  if (!pret(req, res)) return;
  const uid = req.user.id;
  const elements = Array.isArray(req.body?.elements) ? req.body.elements.slice(0, 500) : [];
  let remplaces = 0;
  db.exec('BEGIN');
  try {
    for (const e of elements) {
      const src = source(e?.t);
      const id = Number(e?.id);
      if (!src || !Number.isSafeInteger(id) || typeof e.ancienne !== 'string' || typeof e.nouvelle !== 'string'
        || e.nouvelle.length > 2000 || !XWING.test(e.nouvelle)) continue;
      if (src.compte) {
        remplaces += db.prepare(`UPDATE ${src.table} SET enc_key = ? WHERE ${src.compte} = ? AND ${src.id} = ? AND enc_key = ?`)
          .run(e.nouvelle, uid, id, e.ancienne).changes;
      } else {
        const ligne = db.prepare(`SELECT chiffre FROM ${src.table} WHERE id = ?`).get(id);
        let env;
        try { env = JSON.parse(ligne?.chiffre || 'null'); } catch { env = null; }
        if (!env?.cles || env.cles[uid] !== e.ancienne) continue;
        env.cles[uid] = e.nouvelle;
        remplaces += db.prepare(`UPDATE ${src.table} SET chiffre = ? WHERE id = ? AND chiffre = ?`).run(JSON.stringify(env), id, ligne.chiffre).changes;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ remplaces });
});

export default router;
