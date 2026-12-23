# Fédération Comet — protocole v1

Deux serveurs Comet échangent du courrier **directement**, sans service central. Le contenu
est chiffré de bout en bout par les clients ; les serveurs ne transportent que du chiffré.

## Adresses

Un serveur qui pose `COMET_DOMAINE=serveur-a.fr` rend son compte `camille@comet.mail`
joignable sous `camille@serveur-a.fr`. Sans `COMET_DOMAINE`, rien n'est publié ni accepté.
Un compte inscrit sous une autre adresse (`x@gmail.com`) n'a pas d'adresse fédérée.

Un correspondant distant est représenté localement par une ligne `users` marquée
`distant_domaine` : jamais de connexion possible, jamais dans l'annuaire.

## Identité d'un serveur

Clé Ed25519, créée au premier besoin, scellée en base avec le secret serveur.

```
GET https://serveur-b.fr/.well-known/comet
{
  "comet": 1,
  "domaine": "serveur-b.fr",
  "cle": "<SPKI DER base64>",
  "empreinte": "4F2A 91C0 …",            // SHA-256 de la clé, 8 groupes de 4 hexa
  "api": "https://serveur-b.fr/api/federation/v1",
  "rotation": null | { "ancienne": "<clé>", "date": "<ISO>", "signature": "<base64>" },
  "chaine": [ { "ancienne": "<clé>", "nouvelle": "<clé>", "date": "<ISO>", "signature": "<base64>" }, … ]
}
```

`chaine` : toutes les rotations du serveur, de la plus ancienne à la plus récente (50 au
plus sont lues). `rotation` reste publié pour les lecteurs qui ne connaissent que lui.

Le lecteur exige `domaine` = le domaine demandé et `api` sur la même origine que le document.

- **Premier contact** : la clé est mémorisée (`federation_pairs`, TOFU).
- **Rotation** : chaque étape est signée par son ANCIENNE clé :
  `comet-rotation-v1\n<domaine>\n<nouvelle clé>\n<date>`. Acceptée sans intervention s'il
  existe un chemin d'étapes valides de la clé mémorisée à la clé publiée (plusieurs
  rotations entre deux contacts passent). Les étapes acceptées sont **gardées**
  (`federation_rotations`) et transmises aux appareils avec chaque clé de compte de ce
  serveur (`federe.serveur.rotations`) : un appareil qui a retenu une ancienne clé remonte
  lui-même le chemin, avec la même règle (`suivreRotations` côté serveur,
  `suivreRotationsServeur` côté appareil).
- **Clé changée sans rotation valide** : le pair passe en `cle_changee`, tout est refusé
  jusqu'à ce que l'admin recopie l'empreinte de la nouvelle clé (comparée hors bande).

## Requêtes signées

| Point d'entrée | Rôle |
| --- | --- |
| `POST /api/federation/v1/cles` | `{ adresses: [...] }` → clés des comptes, chacune attestée |
| `POST /api/federation/v1/livraison` | dépôt d'un message chiffré |
| `POST /api/federation/v1/fichiers/partage` | avis : un élément est partagé avec un compte d'ici (vue chiffrée) |
| `POST /api/federation/v1/fichiers/retrait` | avis : ce partage est retiré |
| `POST /api/federation/v1/fichiers/elements` | `{ pour, ids }` → vue de chaque élément partagé avec `pour`, `null` s'il ne l'est plus |
| `POST /api/federation/v1/fichiers/dossier` | `{ pour, dossier, page?, apres? }` → contenu d'un dossier partagé ; avec `page: true`, par pages d'environ 2 Mio : redonner `suite` dans `apres` |
| `POST /api/federation/v1/fichiers/contenu` | `{ pour, element, version?, debut? }` → contenu chiffré, **en flux** (200 ou 206) |
| `POST /api/federation/v1/fichiers/quitter` | `{ pour, element }` : le membre ne veut plus de ce partage |
| `POST /api/federation/v1/fichiers/renommer` | `{ pour, element, meta, metaIv, base? }` |
| `POST /api/federation/v1/fichiers/versions` · `restaurer` | `{ pour, element }` · `{ pour, element, version }` |
| `POST /api/federation/v1/fichiers/creer` | `{ pour, dossier, element: { type, meta, metaIv, cle } }` → l'élément créé |
| `POST /api/federation/v1/fichiers/jeter` | `{ pour, element, versionBase? }` : à la corbeille du propriétaire |
| `POST /api/federation/v1/fichiers/envois-dossier` · `retirer-vide` | `{ pour, dossier }` · `{ pour, element }` |
| `POST /api/federation/v1/fichiers/envois` · `envoi/ouvrir` | `{ pour, element }` · `{ pour, element, envoi: { taille, chiffrement, versionBase?, … } }` |
| `POST /api/federation/v1/fichiers/envoi/etat` · `envoi/abandonner` | `{ pour, envoi }` |
| `POST /api/federation/v1/fichiers/paquet` | une ligne JSON `{ pour, envoi, debut, versionBase? }`, `\n`, puis les octets (≤ 20 Mio) |
| `POST /api/federation/v1/agenda/invitation` | `{ v, pour, de: { adresse, nom }, evenement }` → `{ ok, statut? }` : l'état entier de l'événement |
| `POST /api/federation/v1/agenda/annulation` | `{ v, pour, uid, revision }` |
| `POST /api/federation/v1/agenda/reponse` | `{ v, pour: <organisateur>, de: <invité>, uid, statut, revision }` |

Les points d'entrée `agenda/*` (capacité `agenda`) sont décrits dans
[`docs/agenda-entre-serveurs.md`](../../../docs/agenda-entre-serveurs.md) ; leur débit est compté à part (2 ×).

Les points d'entrée `fichiers/*` sont décrits dans
[`docs/stockage-et-fichiers.md`](../../../docs/stockage-et-fichiers.md), L8 (lire), L9 (modifier), L10 (ajouter) et L11 (jeter). `pour` est toujours une
adresse du serveur qui signe : un serveur ne demande qu'au nom de ses comptes. La réponse de
`fichiers/contenu` n'a pas de plafond de taille ; le délai de 8 s s'y applique à chaque silence.

En-têtes : `Comet-Emetteur`, `Comet-Date` (ISO 8601), `Comet-Nonce` (128 bits, base64url),
`Content-Digest: sha-256=:<base64>:` (corps brut), `Comet-Signature` (Ed25519, base64) sur :

```
comet-federation-v1
POST
<domaine destinataire>
/v1/livraison            (ou /v1/cles : chemin LOGIQUE, indépendant d'un préfixe de proxy)
<domaine émetteur>
<date>
<nonce>
<digest>
```

Contrôles du destinataire, dans cet ordre : limite par IP (300/min) → taille ≤ 1 Mio →
en-têtes → date à ±5 min → politique (mode, blocages) → empreinte du corps → signature
(clé mémorisée ; si elle échoue, relecture du document une fois) → nonce jamais vu (gardé
10 min, enregistré seulement après la signature) → débit par serveur (60/min par défaut).

`fichiers/paquet` fait exception : en-têtes et signature sont contrôlés **avant** de lire le corps,
puis l'empreinte sur le corps lu. Son débit est compté à part (2 × le débit réglé), comme celui des
autres modifications de fichiers (4 ×) et des lectures de fichiers (4 ×).

Les capacités ajoutées après la première version s'annoncent dans `capacites`, au document
`/.well-known/comet`. Un chemin inconnu répond `404` `inconnue`.

Codes : `401` non signée / date / digest / signature, `403` bloqué / clé changée /
usurpation, `409` rejeu, `413` trop gros, `429` débit.

## Clés des comptes

Réponse de `/v1/cles` : `{ cles: { "<adresse>": null | { adresse, cle, date, nom, signature } } }`
où `signature` = signature par la clé du serveur de `comet-cle-v1\n<adresse>\n<clé RSA>\n<date>`.

Le serveur de l'expéditeur relaie cette attestation et la clé du serveur distant au client.
Le **client** vérifie l'attestation (WebCrypto Ed25519) et retient la clé du serveur
distant sur l'appareil : son propre serveur ne peut pas substituer la clé du destinataire
sans que l'appareil le voie (dès le deuxième contact, ou au numéro de sécurité).

## Livraison

```json
{
  "v": 1,
  "id": "comet:<uuid>@serveur-a.fr",
  "enReponseA": "comet:<uuid>@serveur-b.fr" | null,
  "de": { "adresse": "camille@serveur-a.fr", "nom": "Camille", "cle": "<clé RSA publique>" },
  "a": ["dominique@serveur-b.fr"], "cc": [],
  "envoyeLe": "<ISO>",
  "chiffre": { "ciphertext": "<AES-GCM base64>", "iv": "<base64>" },
  "cles": { "dominique@serveur-b.fr": "<clé AES enveloppée RSA-OAEP>" }
}
```

- `de.adresse` doit être du domaine de l'émetteur (un serveur ne parle que pour ses comptes),
  `id` doit finir par `@<émetteur>`.
- Seules les clés enveloppées pour les destinataires du serveur visé lui sont envoyées.
- `id` rend la relivraison sans effet et, avec `enReponseA`, garde le fil d'un serveur à l'autre.
- Réponse : `{ acceptes: [...], refuses: [{ adresse, raison }] }`.

L'expéditeur met en file (`federation_envois`), réessaie avec un délai croissant pendant
48 h, puis dépose un avis « Non remis » dans la boîte de l'expéditeur.

## Réseau

https seulement ; aucune redirection suivie ; réponse ≤ 256 Kio, 8 s. Une adresse privée ou
locale n'est jamais atteinte par découverte (anti-SSRF) : seulement par un hôte déclaré
(`COMET_FEDERATION_HOTES`), et c'est le seul cas où http est admis — vers une adresse privée.

## Numéro de sécurité

60 chiffres : pour chacun des deux correspondants, 30 chiffres tirés de SHA-512 itéré
5200 fois sur (version, clé publique, adresse fédérée) ; les deux moitiés sont rangées dans
l'ordre croissant. Les deux personnes voient le même numéro.

## Limites connues

- Métadonnées visibles des deux serveurs : qui écrit à qui, quand, taille.
- Premier contact : TLS + TOFU, tant que le numéro de sécurité n'est pas comparé.
- Pas de confidentialité persistante (clés RSA statiques des comptes).
- Auteur : les messages sont signés par l'appareil de l'auteur et vérifiés par celui du
  destinataire ([`docs/signature-auteur.md`](../../../docs/signature-auteur.md)). La clé de
  signature d'un compte distant arrive attestée par son serveur (`comet-cle-v2`, `signature2`,
  à côté de la v1 pour les serveurs anciens) et dans la livraison (`de.cleSignature`).
- Clé de chiffrement certifiée ([`docs/confidentialite-persistante.md`](../../../docs/confidentialite-persistante.md) §2) :
  `/v1/cles` rend aussi `certificat`, la signature Ed25519 par l'IDENTITÉ du compte de
  `comet-cle-chiffrement-v1
<clé RSA>`. Il ne fait pas partie de l'attestation du serveur :
  signé par la personne, il ne peut pas être forgé par un serveur, seulement retiré. Le
  serveur qui relaie le vérifie (faux → l'adresse part en erreur, jamais en clair) ; l'appareil
  le revérifie avec la clé d'identité attestée en v2, et applique la même table qu'à un compte
  de son propre serveur (substitution bloquée, identité changée ou certificat disparu à
  confirmer). Sans attestation v2, rien n'est déduit.
- v1 : ni pièces jointes, ni envoi programmé, ni messages éphémères vers un autre serveur.
