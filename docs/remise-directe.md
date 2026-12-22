# Remise directe : le serveur oublie ce que vos appareils ont gardé

> Le serveur ne lit déjà pas le courrier chiffré. Avec la remise directe, il ne le **garde** plus :
> chaque nouveau message est copié sur les appareils du compte qui gardent le courrier, puis effacé
> du serveur — le chiffré, sa clé et sa place dans la boîte.

## Qui garde le courrier

| Appareil | Garde-t-il le courrier ? | Pourquoi |
|---|---|---|
| **App de bureau** (Windows, macOS, Linux) | Oui, dans son dossier de données (`Courrier-local`) | Un disque à elle, une écriture qu'elle peut vérifier |
| **Box maison** | Oui (`services/box.js`) | C'est sa raison d'être |
| Navigateur | Non | Son stockage peut être vidé à tout moment (nettoyage, navigation privée) : accuser réception depuis lui, ce serait risquer de perdre du courrier |
| Téléphone Android | Oui, depuis novembre 2026, dans les fichiers privés de l'application (`courrier-local`) | Même protocole et même format que le bureau ; Android n'en fait aucune sauvegarde (`allowBackup="false"`) |

Le navigateur ne voit donc **pas** les messages que le serveur a oubliés, et un appareil ne voit que ce qu'il
a gardé lui-même. C'est la contrepartie, et l'écran d'activation la dit avant le « oui ».

## Ce que fait l'utilisateur

Un compte **créé depuis décembre 2026** se voit poser la question à la première ouverture de l'app de
bureau : « Garder votre courrier sur ce PC ? » (voir `docs/stockage-et-fichiers.md`, L5). Un « non » est
enregistré et n'est jamais reposé ; les comptes plus anciens ne sont pas sollicités.

Dans l'application de bureau, **Paramètres → Confidentialité → Remise directe → Garder mon courrier sur
ce PC** ; sur Android, **Paramètres → Confidentialité → Remise directe → Garder mon courrier ici**. L'app
s'enregistre comme appareil, puis active l'option du compte (dans cet ordre : une option active sans
appareil ne garderait rien). Le courrier déjà reçu n'est pas touché.

Sur Android, la relève tourne à l'ouverture, toutes les deux minutes au premier plan, et dans le service des
notifications à chaque signal de nouveau courrier (application fermée comprise). « Arrêter ici » retire le
téléphone des appareils ; s'il était le dernier, l'option du compte est coupée. Les messages déjà gardés
restent lisibles sur le téléphone.

Les messages gardés apparaissent dans la boîte comme les autres, avec un bandeau « Gardé sur ce PC ». On
peut les lire, les classer, les épingler, les marquer non lus et les supprimer (corbeille, puis
définitivement avec une confirmation qui rappelle que c'est la dernière copie). Le report n'existe que sur
le serveur.

## L'ordre, qui est la garantie

```
GET  /api/appareils/elements?cle=…   → l'élément complet, sans le marquer lu ni le détruire
     scellé pour la clé publique du compte → écrit (temporaire, fsync, renommage)
                                         → RELU : empreinte SHA-256 identique
                                         → ROUVERT avec la clé privée : même élément
POST /api/appareils/recu             (seulement maintenant)
     → le serveur efface quand TOUS les appareils actifs ont confirmé
```

Une écriture qui échoue arrête le passage sans accuser ce qui n'a pas été vérifié. Un accusé qui se perd
en route ne perd rien : la copie est sur le disque, le serveur garde la sienne et la redonne au passage
suivant (réécrire le même fichier est sans effet).

La relève tourne à l'ouverture, à chaque nouveau courrier (signal temps réel) et toutes les deux minutes.

## Ce qui reste sur le serveur

- vos envois, brouillons et envois programmés (seule la boîte de réception est suivie) ;
- les messages **éphémères** : ni gardés ni accusés, ils disparaissent à leur propre échéance (l'expéditeur
  a voulu qu'ils ne durent pas) ;
- pendant au plus un jour, un courrier du dehors dont une pièce jointe est encore en route ; passé ce
  délai, il est gardé sans elle et la pièce s'affiche « indisponible » ;
- le courrier reçu avant l'activation ;
- **tout message qu'aucun appareil n'a encore copié**, même après le délai d'abandon (voir plus bas).

## Imposée aux nouveaux comptes du serveur central (L7)

Sur un serveur réglé avec `COMET_COURRIER_HORS_SERVEUR=1`, un compte créé à
partir de là (`users.hors_serveur_depuis`) ne peut pas laisser son courrier sur le serveur : la
question n'a plus de réponse « non », et la remise directe ne se coupe pas (403
`hors_serveur_impose`). Le courrier reçu pendant les 14 jours laissés pour installer une app est
suivi lui aussi dès qu'un appareil le garde. Le transit est borné à 30 jours ou 100 Mo
(`COMET_TRANSIT_OCTETS`) ; au-delà, les nouveaux messages sont refusés avec le motif
(`boite_non_relevee` ou `transit_plein`). Les comptes d'avant ne sont pas touchés. Détail et
décisions : `docs/stockage-et-fichiers.md`, L7 ; code : `server/src/services/hors-serveur.js`.

## Les délais

- Un appareil muet depuis **30 jours** n'est plus attendu : un téléphone volé ne fige pas la boîte.
- Un message qui attend depuis 30 jours part, **à condition qu'au moins un appareil l'ait copié**. Avant
  cette règle (novembre 2026), un message que personne n'avait reçu — l'unique PC resté éteint un mois —
  était effacé quand même : perdu sans copie. Il reste désormais sur le serveur, comme sans l'option.

## Format sur le disque

```
<données de l'app>/Courrier-local/<empreinte du compte>/m-<itemId>.cryl
```

- **Dossier du compte** : les 32 premiers caractères hexadécimaux de `SHA-256("crymios-local|" + adresse)`.
  L'adresse ne se lit pas sur le disque.
- **Fichier** (`crymios-local/1`) : `{ format, iv, cle, chiffre }`, comme un lot de l'archive USB. La clé
  AES-256-GCM est enveloppée en RSA-OAEP pour la **clé publique du compte** ; le contenu chiffré est
  `{ format, element }`, où `element` a la forme du détail d'un message (`GET /api/mail/:id`, sans le fil) :
  - courrier chiffré : le chiffré **tel que stocké sur le serveur** et la clé du message pour ce compte ;
  - courrier venu du dehors : objet, texte, HTML d'origine, et les pièces jointes (base64) dans `attachments`.
- Un fichier par message : classer ou marquer lu réécrit ce seul fichier, avec la même vérification.
- L'identifiant de l'appareil (32 caractères hexadécimaux) est créé une fois et gardé dans les préférences
  de l'app ; il est relu après écriture, faute de quoi l'app refuse plutôt que de créer un appareil fantôme
  à chaque lancement.

## Limites connues

- Le courrier gardé **n'existe que sur ce PC** : le réinstaller sans copier `Courrier-local`, c'est le perdre.
  L'écran conseille de copier ce dossier de temps en temps (il reste chiffré).
- L'archive USB lit le serveur : elle n'emporte pas le courrier que seul le PC détient.
- Un message supprimé sur un autre appareil **avant** que le PC l'ait copié n'est jamais gardé ; supprimé
  après, sa copie sur le PC reste.
- Le compteur de non-lus ajoute ceux du PC à ceux du serveur ; un message encore présent des deux côtés n'est
  compté qu'une fois dans la liste, mais les compteurs des autres appareils ne voient que le serveur.

## Où est le code

| Pièce | Fichier |
|---|---|
| Suivi, accusés, purge | `server/src/services/remisedirecte.js` |
| Routes (appareils, éléments, accusés) | `server/src/routes/appareils.js`, `elementsPourAppareil` dans `server/src/routes/mail.js` |
| Relève, scellement, copie locale | `client/src/courrier-local.js` |
| Réglage, relève automatique, lecture | `client/src/components/RemiseDirecte.jsx`, `client/src/modules/Mail.jsx` |
| Disque (identité, écriture vérifiée) | `desktop/courrier-local.cjs` (canaux `local:*`, page de confiance seulement) |
| Android (relève, disque, liste, réglage) | dépôt `comet-mail-android` : `CourrierLocal.kt`, `Modele.kt`, `ui/Reglages.kt` |
| Tests | `server/test/remise-directe*.test.js`, `client/test/courrier-local.test.js` ; Android : `CourrierLocalTest`, `ServeurReelRemiseTest` (contre un vrai serveur) |
