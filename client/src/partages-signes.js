// Partages de fichiers signés par leur propriétaire (docs/stockage-et-fichiers.md, L12).
//
// La clé d'un élément partagé arrive enveloppée pour notre clé PUBLIQUE : n'importe quel serveur
// sait en faire autant avec une clé à lui, puis lire ce que nous ajouterions au dossier. L'appareil
// du propriétaire signe donc l'empreinte de la vraie clé avec son identité, celle qui signe déjà ses
// messages. Le nôtre vérifie, puis retient l'empreinte : une clé qui change ensuite sans signature
// valable est refusée.
import { signerTexte, verifierEd25519 } from './crypto.js';
import { cleSignatureRetenue, retenirCleSignature } from './federation.js';
import { identitesAttestees } from './identites-attestees.js';
import { ouvrirNoeuds } from './fichiers-chiffres.js';
import { empreinteCle, memoirePartages, bloquer as bloquerNoeud } from './cles-retenues.js';
import { tr } from './i18n.js';

// Le droit n'y est pas : c'est le serveur du propriétaire qui l'applique, et il change sans la clé.
const texteASigner = (noeud, empreinte) => `crymios-partage-v1\n${noeud.id}\n${noeud.type}\n${empreinte}`;

/** La signature à joindre à un partage (null si l'identité de ce compte n'est pas ouverte). */
export async function signerPartage(noeud, identite) {
  if (!identite?.privee || !noeud.cleBrute) return null;
  return { v: 1, cle: identite.publicKey, sig: await signerTexte(identite, texteASigner(noeud, await empreinteCle(noeud.id, noeud.cleBrute))) };
}

const bloquer = (n, raison) => bloquerNoeud(n, tr("Partage bloqué"), raison);

/**
 * Ouvre les éléments qu'on nous a partagés (« Partagés avec moi »), après avoir vérifié que leur clé
 * vient bien de leur propriétaire. Ajoute `nonSigne: true` quand rien ne le prouve (application ou
 * serveur plus ancien) : à dire avant d'y écrire. Un partage dont la clé a été remplacée est rendu
 * illisible, avec la raison dans `bloque`.
 */
export async function ouvrirPartages(noeuds, { privateKey, memoire = memoirePartages } = {}) {
  const ouverts = await ouvrirNoeuds(noeuds, { privateKey, partages: true });
  const retenues = memoire.lire();
  const adresseDe = (n) => String(n.proprietaire?.email || '').toLowerCase();
  const cas = await Promise.all(ouverts.map(async (n) => {
    if (!n.cleBrute) return { n };
    const e = await empreinteCle(n.id, n.cleBrute);
    const k = `${n.distant?.domaine || ''}|${n.id}`;
    const connue = retenues[k];
    const s = n.signature;
    const signee = s?.v === 1 && await verifierEd25519(s.cle, texteASigner(n, e), s.sig);
    return { n, e, k, connue, s, signee, aVerifier: signee && !(connue?.e === e && connue.s) };
  }));
  const inconnues = [...new Set(cas.filter((c) => c.aVerifier && adresseDe(c.n) && !cleSignatureRetenue(adresseDe(c.n))).map((c) => adresseDe(c.n)))];
  // Un partage venu d'ailleurs : seul le serveur du propriétaire peut attester son identité.
  const dAilleurs = new Set(ouverts.filter((n) => n.distant).map(adresseDe));
  const attestees = inconnues.length ? await identitesAttestees(inconnues, { distantes: (a) => dAilleurs.has(a) }) : new Map();
  let change = false;
  const retenir = (c, s) => { if (c.connue?.e !== c.e || !!c.connue.s !== s) { retenues[c.k] = { e: c.e, s: s ? 1 : 0 }; change = true; } };
  const rendus = cas.map((c) => {
    const { n, e, connue, s, signee } = c;
    if (!n.cleBrute) return n;
    if (connue?.e === e && connue.s) return n;            // déjà prouvé, et rien n'a changé
    if (signee) {
      const adresse = adresseDe(n);
      const retenue = cleSignatureRetenue(adresse);
      const identite = retenue || attestees.get(adresse);
      if (identite === s.cle) {
        if (!retenue) retenirCleSignature(adresse, s.cle);
        retenir(c, true);
        return n;
      }
      if (retenue) return bloquer(n, tr("Ce partage est signé par une autre identité que celle que cet appareil connaît pour {adresse}. Comparez votre numéro de sécurité avec cette personne.", { adresse }));
      if (identite) return bloquer(n, tr("La signature de ce partage n’est pas celle de {adresse}.", { adresse }));
      // Identité pas encore vérifiable (serveur muet) : ni prouvé, ni démenti.
    } else if (s) return bloquer(n, tr("La signature de ce partage n’est pas valable : un serveur a pu en remplacer la clé."));
    if (connue && connue.e !== e) return bloquer(n, tr("La clé de ce partage a changé sans la signature de son propriétaire : un serveur a pu la remplacer. Demandez-lui de partager de nouveau."));
    retenir(c, false);
    return { ...n, nonSigne: true };
  });
  if (change) memoire.ecrire({ ...memoire.lire(), ...retenues });
  return rendus;
}
