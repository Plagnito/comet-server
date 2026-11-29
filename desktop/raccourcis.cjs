// Renommage Comet → Crymios : rangement des raccourcis à l'ancien nom.
//
// Lors de la mise à jour, l'installeur crée « Crymios.lnk » (menu Démarrer, bureau) mais laisse
// « Comet.lnk » en place : l'utilisateur se retrouve avec deux raccourcis vers la même app
// (constaté sur un vrai essai d'installation puis de mise à jour). Au démarrage, l'app range :
//   - un ancien raccourci n'est touché QUE s'il lance ce programme-ci (même exe) : un « Comet.lnk »
//     qui appartiendrait à un autre logiciel reste intact ;
//   - si le raccourci au nouveau nom existe déjà, l'ancien est supprimé ;
//   - sinon l'ancien est renommé (l'utilisateur avait un raccourci : il le garde, sous le bon nom).
// Les épingles de la barre des tâches ne sont pas concernées : elles pointent vers l'exe, qui
// garde son nom (Comet.exe).
const path = require('node:path');

const memeChemin = (a, b) => path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();

function rangerAnciensRaccourcis({ dossiers, ancienNom, nouveauNom, exe, lireLien, fs }) {
  const actions = [];
  if (!ancienNom || !nouveauNom || ancienNom === nouveauNom) return actions;
  for (const dossier of dossiers) {
    const ancien = path.join(dossier, `${ancienNom}.lnk`);
    const nouveau = path.join(dossier, `${nouveauNom}.lnk`);
    try {
      if (!fs.existsSync(ancien)) continue;
      let cible = '';
      try { cible = lireLien(ancien).target; } catch { continue; }
      if (!memeChemin(cible, exe)) continue;
      if (fs.existsSync(nouveau)) { fs.unlinkSync(ancien); actions.push({ supprime: ancien }); }
      else { fs.renameSync(ancien, nouveau); actions.push({ renomme: ancien, vers: nouveau }); }
    } catch { /* un raccourci verrouillé ne doit pas empêcher l'app de démarrer */ }
  }
  return actions;
}

module.exports = { rangerAnciensRaccourcis };
