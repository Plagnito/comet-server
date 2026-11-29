// Connexion par compte externe d'un compte passé à la connexion protégée (KDF v2) : le
// déverrouillage de la clé privée doit marcher avec le bon mot de passe. Bug du 22/11/2026 :
// ce retour de connexion jetait `kdf`, l'appareil tentait l'ancien déverrouillage sur une enveloppe v2 et affichait
// « mot de passe incorrect ». Rejoué ici avec les VRAIES fonctions de chiffrement : un compte
// ancien, migré comme le fait l'application (migrerVersKdfV2), puis rouvert par ce chemin.
import { describe, it, expect, vi } from 'vitest';
import {
  generateKeyPair, wrapPrivateKey, unwrapPrivateKey, nouveauKdf, deriverCles,
  envelopperClePriveeV2, deballerClePriveeV2,
} from '../src/crypto.js';
import { chargeConnexion, kdfPourDeverrouiller, estEnveloppeV2 } from '../src/session-cles.js';

const MOT_DE_PASSE = 'Comète-Hirondelle 2026 !';

/** Un compte ancien puis migré : ce que le serveur renvoie ensuite (authPayload). */
async function compteMigre() {
  const kp = await generateKeyPair();
  const ancienne = await wrapPrivateKey(kp, MOT_DE_PASSE);           // enveloppe v1
  const priv = await unwrapPrivateKey(ancienne, MOT_DE_PASSE);        // déverrouillage ancien
  const kdf = nouveauKdf();                                           // migration (kdf-upgrade)
  const c = await deriverCles(MOT_DE_PASSE, kdf);
  const encPrivateKey = await envelopperClePriveeV2(priv, c.wrapKey);
  return { reponseServeur: { token: 'jeton', user: { id: 35 }, encPrivateKey, kdf }, kdf };
}

/** Ce que fait establishKeys pour une connexion par compte externe (sans clés déjà dérivées). */
async function deverrouiller(r, lireMe) {
  const kdf = await kdfPourDeverrouiller(r, lireMe);
  if (kdf) return deballerClePriveeV2(r.encPrivateKey, (await deriverCles(MOT_DE_PASSE, kdf)).wrapKey);
  return unwrapPrivateKey(r.encPrivateKey, MOT_DE_PASSE);
}

describe('connexion par compte externe d\'un compte migré au KDF v2', () => {
  it('l\'ancien retour (sans kdf) échouait avec le BON mot de passe : le bug', async () => {
    const { reponseServeur } = await compteMigre();
    const ancienRetour = { token: reponseServeur.token, user: reponseServeur.user, encPrivateKey: reponseServeur.encPrivateKey };
    // Le chemin d'avant : pas de kdf → ancien déverrouillage sur une enveloppe v2.
    await expect(unwrapPrivateKey(ancienRetour.encPrivateKey, MOT_DE_PASSE)).rejects.toThrow();
  });

  it('le retour de connexion garde kdf, et le bon mot de passe déverrouille', async () => {
    const { reponseServeur, kdf } = await compteMigre();
    const r = chargeConnexion(reponseServeur);
    expect(r.kdf).toEqual(kdf);
    const lireMe = vi.fn();
    const priv = await deverrouiller(r, lireMe);
    expect(priv.type).toBe('private');
    expect(lireMe).not.toHaveBeenCalled();
  });

  it('un chemin qui perdrait kdf se rattrape en le redemandant au serveur', async () => {
    const { reponseServeur, kdf } = await compteMigre();
    const sansKdf = { ...chargeConnexion(reponseServeur), kdf: null };
    expect(estEnveloppeV2(sansKdf.encPrivateKey)).toBe(true);
    const lireMe = vi.fn().mockResolvedValue({ kdf });
    const priv = await deverrouiller(sansKdf, lireMe);
    expect(priv.type).toBe('private');
    expect(lireMe).toHaveBeenCalledOnce();
  });

  it('un mauvais mot de passe reste refusé', async () => {
    const { reponseServeur } = await compteMigre();
    const r = chargeConnexion(reponseServeur);
    await expect(deballerClePriveeV2(r.encPrivateKey, (await deriverCles('autre chose', r.kdf)).wrapKey)).rejects.toThrow();
  });

  it('un compte réellement ancien garde l\'ancien déverrouillage, sans appel au serveur', async () => {
    const kp = await generateKeyPair();
    const r = chargeConnexion({ token: 't', user: {}, encPrivateKey: await wrapPrivateKey(kp, MOT_DE_PASSE) });
    const lireMe = vi.fn();
    expect(await kdfPourDeverrouiller(r, lireMe)).toBeNull();
    expect(lireMe).not.toHaveBeenCalled();
    expect((await deverrouiller(r, lireMe)).type).toBe('private');
  });
});
