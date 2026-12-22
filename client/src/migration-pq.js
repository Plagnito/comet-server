// Post-quantique, étape 2 (docs/post-quantique.md) : ré-envelopper en X-Wing les clés des
// contenus déjà stockés (courriers, coffre, canaux, boîtes partagées, agenda, tâches).
//
// Tout se passe ICI : l'appareil ouvre chaque clé avec sa clé RSA, la ré-enveloppe pour sa
// clé X-Wing, vérifie qu'il sait rouvrir la nouvelle et qu'elle redonne la même clé, puis
// seulement l'envoie. Une clé qui ne s'ouvre pas (contenu abîmé, autre clé) est laissée telle
// quelle : on ne remplace jamais ce qu'on n'a pas su relire.
import { api } from './api.js';
import { unwrapKey, wrapKeyFor, clePubliquePQ, noterMaClePQ } from './crypto.js';
import { tr } from './i18n.js';

/**
 * @param {{ privateKey: CryptoKey, cleRsa: string, surProgres?: (faits:number, restant:number) => void, limite?: number }} o
 * @returns {Promise<{ faits: number, echecs: number }>}
 */
export async function migrerClesVersPQ({ privateKey, cleRsa, surProgres, limite = 100, appel = api }) {
  if (!privateKey || !cleRsa || !clePubliquePQ(privateKey)) return { faits: 0, echecs: 0 };
  noterMaClePQ(cleRsa, privateKey); // sans quoi wrapKeyFor rendrait du RSA
  let apres = '';
  let faits = 0;
  let echecs = 0;
  for (;;) {
    const r = await appel.get(`/cles-pq?limite=${limite}&apres=${encodeURIComponent(apres)}`);
    const lot = [];
    for (const e of r.elements || []) {
      try {
        const brute = await unwrapKey(e.k, privateKey);
        const nouvelle = await wrapKeyFor(brute, cleRsa);
        if (!nouvelle.startsWith('xw1:') || (await unwrapKey(nouvelle, privateKey)) !== brute) throw new Error(tr("vérification"));
        lot.push({ t: e.t, id: e.id, ancienne: e.k, nouvelle });
      } catch {
        echecs += 1;
      }
    }
    if (lot.length) faits += (await appel.post('/cles-pq', { elements: lot })).remplaces || 0;
    surProgres?.(faits, Math.max((r.restant || 0) - lot.length, 0));
    if (!r.suivant) break;
    apres = r.suivant;
  }
  return { faits, echecs };
}
