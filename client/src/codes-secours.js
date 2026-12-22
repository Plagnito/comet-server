import { tr } from './i18n.js';
// Les codes de secours de la double authentification : les copier, ou les enregistrer dans un
// fichier texte. Ils ne sont affichés qu'une fois (le serveur n'en garde que l'empreinte) :
// sans copie, un code perdu de vue est perdu.

/** Le contenu du fichier : de quoi reconnaître le compte et savoir quoi en faire. */
export function texteCodesSecours(codes, compte) {
  return [
    tr("Crymios — codes de secours"),
    compte ? `Compte : ${compte}` : null,
    tr("Créés le {v1}", { v1: new Date().toLocaleDateString() }),
    '',
    tr("Chacun de ces codes remplace une fois le code à 6 chiffres de votre application"),
    tr("d’authentification. Gardez ce fichier en lieu sûr, de préférence ailleurs que sur cet"),
    tr("appareil. De nouveaux codes remplacent tous les anciens."),
    '',
    ...codes,
    '',
  ].filter((l) => l !== null).join('\r\n');
}

export async function copierCodesSecours(codes) {
  await navigator.clipboard.writeText(codes.join('\n'));
}

export function telechargerCodesSecours(codes, compte) {
  const blob = new Blob([texteCodesSecours(codes, compte)], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'crymios-codes-de-secours.txt';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
