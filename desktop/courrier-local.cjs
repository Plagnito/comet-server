// Remise directe (docs/remise-directe.md) — la copie du courrier gardée SUR CE PC.
//
// Quand la remise directe est active, le serveur efface un message dès que les appareils
// du compte l'ont confirmé. L'app de bureau est l'un de ces appareils : elle écrit chaque
// message reçu dans son dossier de données, le RELIT, et ce n'est qu'ensuite que la page
// envoie l'accusé de réception. Ce module ne fait que la partie « disque » :
//
//   - donner l'identifiant STABLE de cet appareil (créé une fois, gardé dans les
//     préférences) : c'est lui qui dit au serveur « c'est encore moi » d'un lancement à
//     l'autre, et qui empêche d'empiler des appareils fantômes ;
//   - écrire un fichier de façon sûre (temporaire, vidage sur le disque, renommage,
//     relecture — même écriture que l'archive USB) ;
//   - lister, relire, supprimer les fichiers d'un compte.
//
// La page chiffre tout AVANT de l'envoyer ici (pour la clé publique du compte) : le
// dossier ne contient jamais rien de lisible. Garde-fous : on n'écrit et ne lit QUE dans
// « <données de l'app>/Courrier-local/<compte>/ », sous un nom de fichier simple.
const fsReel = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ecrireFichierVerifie } = require('./archive-usb.cjs');

const DOSSIER = 'Courrier-local';
const NOM_SUR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const COMPTE_SUR = /^[a-f0-9]{16,64}$/;

function dossierCompte(racine, compte) {
  if (!COMPTE_SUR.test(String(compte))) throw new Error('Compte invalide.');
  return path.join(path.resolve(racine), DOSSIER, String(compte));
}
function cheminFichier(racine, compte, nom) {
  if (!NOM_SUR.test(String(nom)) || String(nom).includes('..') || String(nom).endsWith('.part')) throw new Error('Nom de fichier refusé.');
  return path.join(dossierCompte(racine, compte), String(nom));
}

/** L'identifiant de cet appareil : créé au premier appel, puis toujours le même. */
function identite(lirePrefs, ecrirePrefs) {
  const p = lirePrefs();
  if (typeof p.appareilCle === 'string' && /^[a-f0-9]{32}$/.test(p.appareilCle)) return p.appareilCle;
  const cle = crypto.randomBytes(16).toString('hex');
  ecrirePrefs({ ...lirePrefs(), appareilCle: cle });
  // Les préférences s'écrivent sans lever d'erreur : on RELIT. Un identifiant qui ne
  // survit pas au redémarrage ferait un nouvel appareil à chaque lancement, et chacun
  // de ces fantômes retiendrait les messages sur le serveur.
  if (lirePrefs().appareilCle !== cle) throw new Error('Impossible d’enregistrer l’identifiant de cet appareil.');
  return cle;
}

const ecrire = (racine, compte, nom, octets, fs = fsReel) => ({ nom, ...ecrireFichierVerifie(cheminFichier(racine, compte, nom), octets, fs) });

function lister(racine, compte, fs = fsReel) {
  let noms = [];
  try { noms = fs.readdirSync(dossierCompte(racine, compte)); } catch { return []; }
  return noms.filter((n) => NOM_SUR.test(n) && !n.endsWith('.part')).sort();
}

const lire = (racine, compte, nom, fs = fsReel) => new Uint8Array(fs.readFileSync(cheminFichier(racine, compte, nom)));

function supprimer(racine, compte, nom, fs = fsReel) {
  try { fs.unlinkSync(cheminFichier(racine, compte, nom)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Branche les canaux IPC. `racine` : le dossier de données de l'app. */
function installerCourrierLocal({ gardeHandle, racine, lirePrefs, ecrirePrefs, plateforme = process.platform }) {
  gardeHandle('local:identite', () => ({
    cle: identite(lirePrefs, ecrirePrefs),
    // Un nom générique : le serveur n'a pas à connaître le nom de la machine.
    nom: `App de bureau (${plateforme === 'win32' ? 'Windows' : plateforme === 'darwin' ? 'macOS' : 'Linux'})`,
    emplacement: path.join(path.resolve(racine()), DOSSIER),
  }));
  gardeHandle('local:ecrire', (_e, { compte, nom, octets }) => ecrire(racine(), compte, nom, octets));
  gardeHandle('local:lister', (_e, { compte }) => lister(racine(), compte));
  gardeHandle('local:lire', (_e, { compte, nom }) => lire(racine(), compte, nom));
  gardeHandle('local:supprimer', (_e, { compte, nom }) => supprimer(racine(), compte, nom));
}

module.exports = { DOSSIER, identite, ecrire, lister, lire, supprimer, installerCourrierLocal };
