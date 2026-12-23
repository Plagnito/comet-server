// Agenda et tâches chiffrés de bout en bout.
//
// Le contenu d'un événement (titre, description, lieu) ou d'une tâche (titre, notes) est
// chiffré ICI avec une clé AES tirée pour cet élément ; la clé est enveloppée (RSA-OAEP) pour
// chaque lecteur : soi, les invités, la personne à qui la tâche est confiée. Le serveur range
// l'enveloppe et rend à chacun sa clé (server/src/util/enveloppe-contenu.js) : il ne lit rien.
//
// Ce qui reste lisible par le serveur, et pourquoi : les horaires et la récurrence (rappels,
// réservation des salles, disponibilités), la couleur, la salle, les invités, l'échéance et
// l'état d'une tâche. Un événement venu d'un agenda extérieur reste en clair : il y existe déjà.
import { api } from './api.js';
import { encryptWithKeyB64, decryptWithKeyB64, wrapKeyFor, unwrapKey, randomChannelKey, noterClesPQ } from './crypto.js';
import { tr } from './i18n.js';

/** Venu d'un agenda extérieur (synchronisé) : il y existe en clair, il le reste ici. */
export const exterieur = (ev) => !!ev?.origine && ev.origine !== 'comet';

export const CHAMPS_EVENEMENT = ['title', 'description', 'location'];
export const CHAMPS_TACHE = ['title', 'notes'];
const minuscule = (e) => String(e || '').trim().toLowerCase();

/** Clés publiques des autres lecteurs de CE serveur, par adresse. */
async function clesPubliques(emails) {
  const uniques = [...new Set(emails.map(minuscule).filter(Boolean))];
  if (!uniques.length) return {};
  const r = await api.get(`/users/recipients?emails=${encodeURIComponent(uniques.join(','))}`);
  await noterClesPQ(r.recipients); // clés X-Wing certifiées : enveloppées en post-quantique
  const out = {};
  for (const d of r.recipients || []) if (d.publicKey && !d.federe) out[minuscule(d.email)] = d.publicKey;
  return out;
}

/**
 * Scelle un contenu pour soi (`moi` : { email, publicKey }) et pour d'autres adresses.
 * Rend l'enveloppe à envoyer en `chiffre`, et les adresses qui n'ont pas pu la recevoir
 * (pas de compte ici, ou pas encore de clé) : elles verront « contenu chiffré ».
 * `cles` : clés publiques déjà obtenues, par adresse (sinon demandées au serveur).
 * `distants` : personnes d'autres serveurs, clé déjà contrôlée (agenda-distant.js, preparerInvites).
 * La leur est rendue à part ([{ email, cle }]) : le serveur la transmet, il ne la garde pas ici.
 */
export async function sceller(contenu, { moi, autres = [], cles: connues = null, distants = [] }) {
  if (!moi?.email || !moi?.publicKey) throw new Error(tr("Votre clé de chiffrement n’est pas disponible : rechargez la page."));
  const cle = randomChannelKey();
  const { ciphertext, iv } = await encryptWithKeyB64(contenu, cle);
  const cles = { [minuscule(moi.email)]: await wrapKeyFor(cle, moi.publicKey) };
  const pk = connues || await clesPubliques(autres.filter((e) => minuscule(e) !== minuscule(moi.email)));
  for (const [email, pub] of Object.entries(pk)) if (email !== minuscule(moi.email)) cles[email] = await wrapKeyFor(cle, pub);
  const sansCle = autres.map(minuscule).filter((e) => e && e !== minuscule(moi.email) && !cles[e]);
  const enveloppes = [];
  for (const d of distants) enveloppes.push({ email: d.email, cle: await wrapKeyFor(cle, d.publicKey) });
  return { chiffre: { v: 1, ct: ciphertext, iv, cles }, sansCle, distants: enveloppes };
}

/** Ouvre une enveloppe rendue par le serveur ({ ct, iv, cle }). */
export async function ouvrir(chiffre, privateKey) {
  const cle = await unwrapKey(chiffre.cle, privateKey);
  return decryptWithKeyB64(chiffre.ct, chiffre.iv, cle);
}

/**
 * Remplace, dans une liste d'événements ou de tâches, les champs chiffrés par leur contenu.
 * `e2ee` dit si l'élément est chiffré ; `illisible` qu'il l'est sans clé pour ce compte.
 */
export async function dechiffrerTout(items, privateKey, champs) {
  return Promise.all((items || []).map(async (it) => {
    const sous = it.subtasks ? { subtasks: await dechiffrerTout(it.subtasks, privateKey, champs) } : {};
    if (!it.chiffre) return { ...it, ...sous, e2ee: false };
    if (!privateKey || !it.chiffre.cle) return { ...it, ...sous, title: tr("Contenu chiffré"), e2ee: true, illisible: true };
    try {
      const c = await ouvrir(it.chiffre, privateKey);
      const clair = Object.fromEntries(champs.map((k) => [k, typeof c[k] === 'string' ? c[k] : '']));
      return { ...it, ...sous, ...clair, e2ee: true };
    } catch {
      return { ...it, ...sous, title: tr("Contenu chiffré illisible"), e2ee: true, illisible: true };
    }
  }));
}

/**
 * Chiffre, une fois, ce qui est encore en clair et appartient à ce compte (événements créés
 * avant le chiffrement). Les invités et leurs réponses ne changent pas. Rend le nombre chiffré.
 */
export async function chiffrerAncien({ evenements = [], taches = [] }, moi) {
  let n = 0;
  const vus = new Set();
  for (const ev of evenements) {
    if (!ev.isOwner || ev.chiffre || exterieur(ev) || vus.has(ev.id)) continue;
    vus.add(ev.id);
    const { chiffre } = await sceller({ title: ev.title || '', description: ev.description || '', location: ev.location || '' },
      { moi, autres: (ev.invitees || []).map((i) => i.email) });
    await api.patch(`/calendar/${ev.id}`, { chiffre });
    n += 1;
  }
  const toutes = taches.flatMap((t) => [t, ...(t.subtasks || [])]);
  for (const t of toutes) {
    if (!t.mine || t.chiffre) continue;
    const { chiffre } = await sceller({ title: t.title || '', notes: t.notes || '' },
      { moi, autres: t.assignee?.email ? [t.assignee.email] : [] });
    await api.patch(`/tasks/${t.id}`, { chiffre });
    n += 1;
  }
  return n;
}
