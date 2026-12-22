// La relève du relais personnel (docs/domaine-personnel.md) : chaque message copié ici, puis
// seulement alors accusé, et le relais l'oublie.
//
// Les messages rejoignent la copie locale de la remise directe (courrier-local.js) : même
// dossier, même scellement, même boîte de réception. L'ordre est le même aussi, et pour la même
// raison — l'accusé déclenche l'effacement de la seule autre copie :
//
//   télécharger → ouvrir → écrire scellé → relire → rouvrir → accuser
//
// Le serveur Crymios n'apprend rien de tout cela : ni un message, ni l'adresse du relais.
import { dossierCompte, ecrireVerifie, nomFichier, ouvrir, pontLocal, signaler } from './courrier-local.js';
import { normalizeEmail } from './crypto.js';
import { ErreurRelais, ouvrirMessageRelais, relaisCourrier } from './relais-courrier.js';
import { tr } from './i18n.js';

export const pontRelais = () => globalThis.window?.cometDesktop?.relais;

// Les numéros des messages du serveur sont de petits entiers. Ceux du relais occupent la moitié
// haute des entiers sûrs : ils ne peuvent pas se confondre, et un même message garde toujours le
// même numéro, donc le même fichier.
const BASE = 2 ** 52;
export const numeroLocal = (id) => BASE + Number.parseInt(String(id).slice(0, 13), 16);

const b64 = (octets) => { let s = ''; const u = new Uint8Array(octets); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const dateServeur = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const JOUR = 86_400_000;

/** fetch() par le pont de l'app : la page, elle, ne peut joindre que son serveur. */
export const allerParLePont = (pont) => async (url, { method, headers, body }) => {
  const r = await pont.demander({ url: String(url), methode: method, autorisation: headers.Authorization, corps: body || null });
  if (r.erreur) throw new ErreurRelais(0, r.erreur);
  return new Response([204, 304].includes(r.statut) ? null : r.corps, { status: r.statut, headers: { 'Content-Type': r.type } });
};

/** Les images que le message affiche (cid:) passent dans le HTML : rien n'est à télécharger. */
function images(html, pieces) {
  const posees = new Set();
  const texte = html.replace(/\bcid:([^"'\s)>]+)/gi, (tout, brut) => {
    let id = brut; try { id = decodeURIComponent(brut); } catch { /* tel quel */ }
    const p = pieces.find((x) => String(x.contentId || '').replace(/^<|>$/g, '') === id);
    if (!p || !/^image\/(png|jpe?g|gif|webp|bmp)$/i.test(p.mimeType || '')) return tout;
    posees.add(p);
    return `data:${p.mimeType.toLowerCase()};base64,${b64(p.content)}`;
  });
  return { html: texte, posees };
}

/** Un courriel brut → un élément de la boîte, comme ceux que rend le serveur. */
export async function elementDuCourriel({ brut, de, vers }, { id, recu }) {
  const commun = {
    itemId: numeroLocal(id), folder: 'inbox', isRead: false, isStarred: false, isEphemeral: false, isEncrypted: false,
    recuLe: dateServeur(recu), sentAt: dateServeur(recu), relais: { id, adresse: vers },
  };
  const personne = (p) => ({ email: p.address || '', displayName: p.name || p.address || '' });
  try {
    const { default: PostalMime } = await import('postal-mime');
    const m = await PostalMime.parse(brut);
    const { html, posees } = m.html ? images(m.html, m.attachments) : { html: null, posees: new Set() };
    // La date est écrite par l'expéditeur. On la croit si elle est plausible ; sinon un message
    // daté de 2099 resterait en tête de la boîte pour toujours.
    const envoi = Date.parse(m.date || '');
    return {
      ...commun,
      sentAt: envoi > recu - 7 * JOUR && envoi < recu + 10 * 60_000 ? dateServeur(envoi) : commun.sentAt,
      from: personne(m.from?.address ? m.from : { address: de, name: m.from?.name }),
      to: (m.to || []).filter((p) => p.address).map(personne), cc: (m.cc || []).filter((p) => p.address).map(personne),
      subject: m.subject || '', body: m.text || '', bodyHtml: html,
      attachments: m.attachments.filter((p) => !posees.has(p)).map((p, index) => ({
        index, filename: p.filename || tr("piece-jointe-{n}", { n: index + 1 }), mimetype: p.mimeType || 'application/octet-stream',
        size: p.content.byteLength, disponible: true, etat: 'presente', donnees: b64(p.content),
      })),
    };
  } catch {
    // Un message qu'on ne sait pas lire reste un message reçu : on le garde entier, à ouvrir ailleurs.
    return {
      ...commun, from: personne({ address: de }), to: [{ email: vers, displayName: vers }], cc: [], subject: tr("Message à la forme inhabituelle"),
      body: tr("Crymios n’a pas su afficher ce message. Il est joint en entier, au format .eml."), bodyHtml: null,
      attachments: [{ index: 0, filename: 'message.eml', mimetype: 'message/rfc822', size: brut.byteLength, disponible: true, etat: 'presente', donnees: b64(brut) }],
    };
  }
}

/** Le relais réglé pour ce compte, prêt à servir. */
export async function monRelais({ url, identite, pont = pontLocal(), pontR = pontRelais(), fetch = allerParLePont(pontR) }) {
  const { cle, nom } = await pont.identite();
  return Object.assign(relaisCourrier({ url, identite, appareil: cle, fetch }), { appareil: cle, nom });
}

/**
 * Relève tout ce qui attend cet appareil. Rend { gardes, illisibles, erreur }.
 * Un message illisible n'est PAS accusé : il reste au relais, et n'empêche pas de relever les
 * suivants. Une écriture qui échoue (disque plein…) arrête tout, sans rien accuser de plus.
 */
export async function releverRelais({ relais, email, publicKey, privateKey, pont = pontLocal() }) {
  if (!pont) throw new Error(tr("Relever le courrier de votre domaine demande l’application de bureau."));
  if (!privateKey || !publicKey) throw new Error(tr("Déverrouillez d’abord votre courrier."));
  const compte = await dossierCompte(email);
  const adresse = normalizeEmail(email);
  const deja = new Set(await pont.lister(compte));
  const bilan = { gardes: 0, illisibles: 0, erreur: null };
  let apres = 0;
  let inscrit = false;
  try {
    for (;;) {
      let page;
      try { page = await relais.lister({ apres }); } catch (e) {
        // Premier passage, ou appareil retiré depuis un autre : on se présente, une fois.
        if (e.raison !== 'appareil_inconnu' || inscrit) throw e;
        await relais.inscrireAppareil(relais.nom); inscrit = true;
        continue;
      }
      for (const m of page.messages) {
        apres = m.seq;
        // Déjà sur le disque : l'accusé s'était perdu. Réécrire effacerait « lu » et le classement.
        const nom = nomFichier(numeroLocal(m.id));
        if (deja.has(nom)) {
          // Même numéro, mais est-ce bien ce message ? Accuser sur une ressemblance le perdrait.
          const copie = await ouvrir(await pont.lire(compte, nom), privateKey).catch(() => null);
          if (copie?.relais?.id !== m.id) { bilan.illisibles++; continue; }
        } else {
          const octets = await relais.telecharger(m.id);
          let ouvert;
          try { ouvert = await ouvrirMessageRelais(m, octets, privateKey); } catch { bilan.illisibles++; continue; }
          const element = await elementDuCourriel(ouvert, m);
          try { await ecrireVerifie({ pont, compte, element, adresse, publicKey, privateKey }); } catch (e) {
            throw new Error(tr("Copie sur ce PC interrompue : {v1}. Votre relais garde ce message.", { v1: e.message || e }));
          }
          bilan.gardes++;
          signaler();
        }
        await relais.accuser([m.id]);
      }
      if (!page.suite) break;
    }
  } catch (e) { bilan.erreur = messageErreur(e); }
  return bilan;
}

/** Ce qui s'est passé, et quoi faire, en une phrase. */
export function messageErreur(e) {
  switch (e?.raison) {
    case 'injoignable': return tr("Votre relais ne répond pas. Vérifiez votre connexion et l’adresse du relais.");
    case 'adresse_invalide': return tr("Cette adresse n’est pas celle d’un relais. Elle commence par https:// et finit souvent par workers.dev.");
    case 'code_installation': return tr("Le relais n’a pas encore votre code d’installation, ou il a été coupé en le copiant. Recopiez-le en entier (étape 2).");
    case 'compte_inconnu': return tr("Ce relais est installé pour un autre compte Crymios. Donnez-lui le code de ce compte (étape 2).");
    case 'horloge': return tr("L’heure de ce PC est fausse. Réglez-la, puis réessayez.");
    case 'http_404': case 'http_405': case 'http_403': return tr("Un site répond à cette adresse, mais ce n’est pas un relais Crymios.");
    case 'code_invalide': return tr("Ce code est incomplet. Demandez à la personne de le recopier en entier.");
    case 'courriel_invalide': return tr("Cette adresse e-mail n’est pas valable.");
    case 'derniere_adresse': return tr("C’est la seule adresse : la retirer ferait refuser tout votre courrier. Ajoutez-en une autre d’abord.");
    case 'courrier_en_attente': return tr("Cette personne a encore du courrier à relever. Réessayez une fois qu’elle l’a reçu.");
    default: return e?.raison ? tr("Le relais a répondu : {v1}.", { v1: e.raison }) : (e?.message || String(e));
  }
}
