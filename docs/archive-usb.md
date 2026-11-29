# Archive du courrier sur clé USB

> Le serveur ne lit déjà pas le courrier chiffré. Avec l'archive USB, il ne le **garde** plus non plus :
> l'ancien courrier vit chez l'utilisateur, sur une clé qu'il a désignée.

## Ce que fait l'utilisateur

Dans l'application de bureau, **Paramètres → Confidentialité → Archive sur clé USB** :

1. **Désigner une clé USB** (ou un dossier) dans la boîte de dialogue du système. Un dossier
   `Crymios-Archive` y est créé, avec un marqueur `cle.json` (un identifiant aléatoire, rien d'autre).
2. Choisir le délai : le courrier de plus de **7 jours, 30 jours (par défaut), 3 mois ou 1 an** part sur la clé.
3. Laisser **« Archiver automatiquement quand la clé est branchée »** coché, ou cliquer
   **Archiver maintenant**.
4. **Ouvrir l'archive** relit le courrier archivé dans l'app (clé branchée), pièces jointes comprises ;
   **Exporter en .mbox lisible** en fait, à la demande, un fichier EN CLAIR pour Thunderbird ou Apple Mail.

Le navigateur ne propose que l'explication : une page web ne peut pas écrire seule sur une clé.

## L'ordre, qui est la garantie

```
page /api/archive/page   →   lot chiffré   →   écrit sur la clé (fichier temporaire, fsync, renommage)
                                            →   RELU : empreinte SHA-256 identique
                                            →   OUVERT avec la clé privée de l'appareil : mêmes éléments
                                            →   POST /api/archive/oublier  (seulement maintenant)
```

Rien n'est effacé du serveur tant que la copie n'a pas été relue **et** ouverte. Un lot qui échoue arrête
le passage ; ce qui reste attend le suivant. L'oubli ne touche que la copie du compte : les correspondants
gardent les leurs, et un message n'est retiré de la base que lorsque plus aucune boîte n'y renvoie
(même règle que la conservation, `services/conservation.js` → `effacerElements`).

## Ce qui part, ce qui reste

| Part sur la clé | Reste sur le serveur |
|---|---|
| Courrier rangé plus ancien que le délai, chiffré ou venu du dehors | Brouillons, envois programmés, éléments en attente de rappel |
| Pièces jointes du courrier venu du dehors (téléchargées, puis chiffrées) | Un élément dont une pièce jointe est encore « attendue » (il partira au passage suivant) |
| | Tout ce qui est plus récent que le délai (jamais moins d'un jour, même si le client demande 0) |

## Format sur la clé

```
<clé>/Crymios-Archive/cle.json
<clé>/Crymios-Archive/<empreinte du compte>/lot-AAAAMMJJTHHMMSSZ-xxxxxx.crya
```

- **Dossier du compte** : les 32 premiers caractères hexadécimaux de `SHA-256("crymios-archive|" + adresse)`.
  L'adresse ne se lit pas sur la clé.
- **Lot** (`crymios-archive/1`) : `{ format, iv, cle, chiffre }`. La clé AES-256-GCM du lot est enveloppée
  en RSA-OAEP pour la **clé publique du compte** (la même que pour le courrier). Le contenu chiffré est
  `{ format, enregistrements }` :
  - courrier chiffré : l'élément **tel que stocké sur le serveur** (`ciphertext`, `iv`, `encKey`) et ses
    métadonnées (dossier, date, expéditeur, destinataires) ;
  - courrier venu du dehors : objet, texte, HTML d'origine et pièces jointes (base64) ; chiffré par le lot.
- L'en-tête ne contient **aucune adresse** : qui trouve la clé n'apprend pas à qui elle appartient.

## Limites dites à l'utilisateur

- Le courrier archivé **n'existe plus que sur la clé** : clé perdue ou abîmée, courrier perdu. L'écran
  conseille de copier de temps en temps le dossier `Crymios-Archive` (il reste chiffré).
- Il **n'est plus visible** sur les autres appareils (téléphone, navigateur) une fois retiré du serveur.
- Lire l'archive demande la clé privée du compte : même condition que pour le courrier en ligne.

## Où est le code

| Pièce | Fichier |
|---|---|
| Routes (lister, résumer, oublier) | `server/src/routes/archive.js`, `server/src/services/archive.js` |
| Effacement partagé avec la conservation | `server/src/services/conservation.js` (`effacerElements`) |
| Lot, passage, relecture | `client/src/archive-usb.js` |
| Écran et passage automatique | `client/src/components/ArchiveUsb.jsx` |
| Disque (clés branchées, écriture vérifiée) | `desktop/archive-usb.cjs` (canaux `archive:*`, page de confiance seulement) |
| Tests | `server/test/archive-usb.test.js`, `client/test/archive-usb.test.js` |
