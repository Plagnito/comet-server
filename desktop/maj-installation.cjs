// Autorisation d'installation liée à l'artefact réellement sélectionné par electron-updater.
// Un résultat de vérification asynchrone périmé ne peut jamais réarmer une autre mise à jour.
const crypto = require('node:crypto');
const fs = require('node:fs');

function empreinteFichierSync(fichier) {
  const fd = fs.openSync(fichier, 'r');
  const hash = crypto.createHash('sha512');
  const bloc = Buffer.allocUnsafe(256 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, bloc, 0, bloc.length, null)) > 0) hash.update(bloc.subarray(0, n));
    return hash.digest('base64');
  } finally {
    fs.closeSync(fd);
  }
}

function cheminReel(fichier) {
  if (typeof fichier !== 'string' || !fichier) return null;
  const chemin = fs.realpathSync.native(fichier);
  return process.platform === 'win32' ? chemin.toLowerCase() : chemin;
}

// electron-updater 6.x : NsisUpdater.installerPath (Windows) et
// AppUpdater.downloadedUpdateHelper.file (autres cibles). En cas de divergence,
// refuser l'installation plutôt que choisir arbitrairement l'un des deux.
function fichierSelectionne(updater) {
  const chemins = [updater?.installerPath, updater?.downloadedUpdateHelper?.file]
    .filter((f) => typeof f === 'string' && f.length > 0);
  if (!chemins.length) return null;
  const canoniques = chemins.map(cheminReel);
  return canoniques.every((f) => f === canoniques[0]) ? canoniques[0] : null;
}

function creerGardeInstallation(updater) {
  let generation = 0;
  let verifiee = null;

  function invalider() {
    verifiee = null;
    return ++generation;
  }

  async function recevoir(info, controler) {
    const ticket = invalider();
    if (!info?.downloadedFile) return { ok: false, raison: 'fichier absent' };
    let verdict;
    try { verdict = await controler(info); }
    catch { verdict = { ok: false, raison: 'vérification impossible' }; }
    if (ticket !== generation) return { ok: false, raison: 'vérification obsolète' };
    if (!verdict?.ok || !verdict.sha512) return { ok: false, raison: verdict?.raison || 'empreinte manquante' };
    try {
      verifiee = {
        version: info.version,
        fichier: cheminReel(info.downloadedFile),
        sha512: verdict.sha512,
      };
    } catch { return { ok: false, raison: 'fichier vérifié introuvable' }; }
    return { ok: true };
  }

  function peutInstaller() {
    if (!verifiee) return false;
    try {
      const actuel = fichierSelectionne(updater);
      if (!actuel || actuel !== verifiee.fichier || empreinteFichierSync(actuel) !== verifiee.sha512) {
        invalider();
        return false;
      }
      return true;
    } catch {
      invalider();
      return false;
    }
  }

  return { invalider, recevoir, peutInstaller };
}

module.exports = { creerGardeInstallation, fichierSelectionne, empreinteFichierSync };
