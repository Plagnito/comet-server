# Stockage chez soi, fichiers et volumes

> Demande du 30/11/2026 : un serveur d'entreprise doit pouvoir offrir un **espace de fichiers**
> intégré à Crymios ; un nouveau compte doit garder son courrier **chez lui** plutôt que sur le
> serveur ; l'application doit pouvoir **choisir son serveur** au démarrage et le **trouver sur
> le réseau local** ; le serveur doit savoir répartir son stockage sur **plusieurs disques**, avec
> une place allouée sur chacun et un **type** (rapide, lent) — les données anciennes allant sur
> les disques lents. Partage, dossiers et le reste suivent.

Ce document est la feuille de route du chantier. Chaque lot a sa PR ; la ligne « État » se met
à jour lot par lot.

## Ce qui existe déjà

| Besoin | Déjà là | Ce qui manque |
|---|---|---|
| Courrier chez soi | Remise directe (`docs/remise-directe.md`) : bureau, Android, box gardent le courrier, le serveur l'oublie | Elle est **optionnelle** : un nouveau compte ne l'a pas |
| Choisir son serveur | App de bureau : écran « Choisir votre serveur » (`desktop/choisir-serveur.html`), adresse vérifiée par `/api/version` | Rien ne **trouve** un serveur ; l'écran n'apparaît que sans serveur par défaut |
| Fichiers | Coffre-fort (entrées chiffrées, pas de dossiers), pièces jointes (blobs sur disque) | Aucun espace de fichiers, ni dossiers, ni partage |
| Plusieurs disques | Un seul dossier de blobs (`COMET_ATTACHMENTS_DIR`) | Aucune notion de volume, de place allouée, de type |

## Les décisions qui tiennent tout le chantier

1. **Les fichiers sont chiffrés de bout en bout**, comme le courrier entre membres : nom, type,
   arborescence et contenu sont scellés par l'appareil. Le serveur ne voit que des octets, une
   taille et une date. Partager un fichier = envelopper sa clé pour la clé publique du
   destinataire, exactement comme une clé de message. Conséquence assumée, à dire dans
   l'interface : **pas de recherche dans le contenu côté serveur**, pas d'aperçu calculé par lui.
2. **Les volumes ne voient que des blobs.** Le répartiteur place et déplace des fichiers opaques
   (pièces jointes, fichiers) ; il ne lit rien. Le « vieux » se mesure à la date du dernier
   accès connu du serveur, pas au contenu.
3. **Un nouveau compte garde son courrier chez lui dès que c'est sûr** : à la première connexion
   d'une application qui sait garder (bureau, Android, box), la remise directe s'active par
   défaut, avec un écran qui le dit et un bouton pour refuser. Le navigateur ne garde rien (son
   stockage peut être vidé) : un compte qui n'utilise que lui reste servi par le serveur, comme
   aujourd'hui. Un refus explicite n'est jamais repassé par-dessus.
4. **Trouver un serveur sur le réseau local ne remplace pas la vérification.** Ce qui est
   découvert est proposé ; ce qui est retenu passe par le même contrôle que la saisie à la main
   (répond comme un serveur Crymios), et l'écran montre l'adresse exacte avant le « oui ».

## Les lots

### L1. Volumes : plusieurs disques, place allouée, rapide ou lent

- Réglage serveur : une liste de volumes `{ chemin, place allouée, type: rapide | lent }`, par
  fichier de configuration et par l'écran d'administration. Le dossier historique des pièces
  jointes devient le premier volume, sans rien déplacer.
- Placement : un blob neuf va sur le volume **rapide** qui a la place ; sinon le suivant.
  Refus net (507) quand aucun volume n'a la place — jamais un dépassement silencieux.
- Hiérarchisation : un passage périodique déplace vers un volume **lent** les blobs dont le
  dernier accès date de plus de N jours (réglable). Copie, vérification d'empreinte, bascule
  de l'index, puis effacement de l'ancienne copie — dans cet ordre. Un blob relu sur un volume
  lent n'est pas remonté tout seul (pas de va-et-vient) ; une règle « remonter après K lectures »
  pourra venir.
- Un volume absent (disque débranché) met ses blobs en « indisponible », ne les déclare pas
  perdus, et ne reçoit plus rien jusqu'à son retour.
- Limite dite : la **base** (courrier, index) reste sur un seul disque. Déplacer les vieux
  messages vers un disque lent est un lot à part (L6, fait le 10/12 : seul leur contenu part).

**Fait (04/12/2026).** Code : `server/src/services/volumes.js`, branché dans
`attachment-storage.js` ; tests : `server/test/volumes-stockage.test.js`.

Réglage, dans `volumes.json` à côté de la base (ou `COMET_VOLUMES_FILE` pour un autre
emplacement, ou la variable `COMET_VOLUMES` qui contient le même JSON et bloque alors
l'écran d'administration) :

```json
{
  "volumes": [
    { "id": "principal", "type": "rapide", "place": 0 },
    { "id": "ssd2", "chemin": "/srv/ssd2/crymios", "type": "rapide", "place": 200000000000 },
    { "id": "archives", "chemin": "/mnt/disque-dur/crymios", "type": "lent", "place": 0 }
  ],
  "apresJours": 30
}
```

- `place` en octets, 0 = tout le disque ; `apresJours` = jours sans lecture avant le passage
  sur un disque lent, 0 = jamais. Le volume `principal` est le dossier historique
  (`COMET_ATTACHMENTS_DIR`) : on n'en règle que le rôle et la place.
- Administration : `GET /api/admin/volumes` (état, place, disque présent ou non),
  `PUT /api/admin/volumes` (réglage), `POST /api/admin/volumes/hierarchiser` (passage
  immédiat). Le serveur fait ce passage toutes les 6 heures. Chaque réglage est journalisé.
- **Témoin** : à l'ajout, le serveur pose un fichier `.crymios-volume` (l'identifiant du
  volume) dans son dossier. Sans ce témoin, le volume est absent. C'est ce qui empêche d'écrire
  dans un point de montage resté vide sur le disque système quand le disque est débranché. Pour
  la même raison, le serveur ne crée jamais le dossier d'un volume : il refuse.
- Un fichier sur un disque absent répond **503**, jamais « manquant ». La route des pièces
  jointes chiffrées efface l'entrée d'un fichier manquant : un disque débranché ne fait rien
  perdre. Une purge pendant l'absence attend le retour du disque, et le quota reste compté
  jusque-là.
- On ne peut pas retirer un volume qui contient encore des fichiers, ni changer son dossier.
- Deux volumes sur le même disque physique comptent chacun l'espace libre de ce disque : le
  réglage `place` sert alors à les borner.

### L2. Fichiers : l'espace de fichiers chiffré

- Arborescence (dossiers), envoi par tranches, téléchargement en flux, versions, corbeille.
- Quota par compte et par organisation, sur les volumes de L1.
- Partage entre membres : lecture ou modification, retrait du partage ; un dossier partagé
  partage sa clé de dossier.
- Écran web (et donc bureau) : module « Fichiers ». Android : écran « Fichiers » depuis
  Crymios Mail 2.4.0 (10/12/2026), voir plus bas.

**Fait (05/12/2026)**, sauf ce qui est listé plus bas. Code : `server/src/services/fichiers.js`,
`server/src/routes/fichiers.js` (`/api/fichiers`), `client/src/fichiers-chiffres.js`,
`client/src/modules/Fichiers.jsx` ; tests : `server/test/fichiers.test.js` (le module de
l'appareil contre le vrai serveur).

- **Clés.** Chaque dossier et chaque fichier a sa clé AES-256, tirée par l'appareil. À la racine,
  elle est enveloppée pour la clé publique du propriétaire (RSA ou X-Wing) ; dans un dossier, par
  la clé de ce dossier (préfixe `d1:`). Ouvrir un dossier donne ce qu'il contient ; partager un
  dossier, c'est envelopper sa clé pour le membre. Déplacer ré-enveloppe la clé sous le nouveau
  dossier.
- **Nom et type** scellés sous la clé du nœud. Le serveur ne garde que l'arborescence, les tailles,
  les dates, le propriétaire et les partages.
- **Contenu** : une clé par version (HKDF sur la clé du fichier, sel tiré à chaque envoi), par
  tranches de 4 Mo chiffrées une à une ; l'index de la tranche et « dernière tranche ou non »
  sont authentifiés. Une tranche retirée, ajoutée, déplacée, coupée ou modifiée fait refuser le
  fichier. Le blob est rangé sur les volumes du L1, au quota du compte qui l'envoie (le même que
  les pièces jointes).
- **Le sel et la taille des tranches viennent de l'appareil, jamais du serveur.** À l'ouverture d'un
  envoi, une réponse qui en rend d'autres est refusée ; à la reprise, ils sont relus dans l'empreinte
  scellée. Avec le sel d'une ancienne version (même clé, même compteur), un serveur malveillant
  retrouverait le nouveau contenu à partir de l'ancien. À la lecture, ils sont vérifiés avant usage.
- **Versions** : chaque envoi en fait une ; on en garde 10 (`COMET_FICHIERS_VERSIONS`), la
  courante toujours comprise ; on peut relire ou restaurer une ancienne.
- **Corbeille** : jeter cache aussi aux membres ; restaurer ; effacer pour de bon (blobs et
  quota rendus) seulement depuis la corbeille ; effacement automatique après 30 jours
  (`COMET_FICHIERS_CORBEILLE_JOURS`). Le ménage horaire efface aussi les envois jamais terminés
  et les fichiers d'un compte supprimé.
- **Partage** entre membres du même serveur, en lecture ou en modification. Le propriétaire seul
  partage, déplace et jette ; un membre en modification crée, envoie des versions et renomme.
  L'appareil refuse de partager si le serveur présente pour ce membre une clé que son identité
  n'a pas signée. Retirer un partage coupe l'accès par le serveur ; ce que la personne a déjà
  téléchargé reste chez elle (la clé n'est pas changée).

**Envoi qui reprend, lecture en flux (05/12/2026).** Code : `server/src/services/fichiers-envois.js`,
routes `/api/fichiers/noeuds/:id/envois` et `/api/fichiers/envois/:id`, `envoyerContenu`,
`televerser` et `lireEnFlux` dans `client/src/fichiers-chiffres.js` ; tests :
`server/test/fichiers-envois.test.js`.

- **Envoi par paquets.** L'appareil annonce la taille exacte du contenu chiffré (la place est
  réservée tout de suite), puis envoie des paquets de quatre tranches, chiffrés au fur et à mesure :
  le fichier n'est jamais tenu entier en mémoire. Chaque paquet s'écrit à la position que le
  serveur a confirmée (`X-Debut`) et n'avance cette position qu'une fois écrit en entier et vidé
  sur le disque ; un paquet coupé est retiré. Le dernier publie la version ; avant lui, le fichier
  n'a pas de contenu lisible.
- **Reprendre.** Une coupure (réseau, veille, serveur qui redémarre) se rattrape seule : l'appareil
  réessaie et repart de la position du serveur. Si l'onglet est fermé, l'envoi attend un jour ;
  redéposer le même fichier (même nom, taille et date, d'après une empreinte scellée sous la clé
  du fichier, illisible pour le serveur) reprend là où il s'était arrêté. Le fichier inachevé est
  signalé dans la liste, avec un bouton pour l'abandonner (place rendue).
- **Limites.** Un envoi en attente ne compte pas parmi les téléversements simultanés (sinon deux
  envois interrompus bloqueraient le compte), mais il en est gardé au plus 10 par compte
  (`COMET_FICHIERS_ENVOIS_MAX`) et sa place compte dans le quota. Le ménage horaire abandonne
  les envois sans nouvelles depuis un jour.
- **Lecture en flux.** Le contenu est déchiffré tranche par tranche. Là où le navigateur sait
  écrire dans un fichier choisi (Chrome, Edge, l'application de bureau), le clair va directement
  sur le disque ; ailleurs, il est rassemblé en mémoire. Une lecture coupée reprend à la tranche
  en cours (requête par plage), sur la MÊME version même si une autre est envoyée entre-temps.
  La dernière tranche est reconnue à la taille totale : un serveur qui mentirait sur cette taille
  ferait refuser le fichier, pas accepter un fichier tronqué.

**Quota par organisation (05/12/2026).** Code : `limiteOrganisation`, `usageOrganisation` et le
contrôle dans `reserveTransfer` (`server/src/services/attachment-storage.js`), routes
`GET /api/admin/organisations` et `PUT /api/admin/organisations/:id/quota`, écran
Administration → « Place des organisations » ; tests : `server/test/quota-organisation.test.js`.

- **Un plafond commun en plus du quota de chaque compte.** Les fichiers et pièces jointes de tous
  les membres d'une organisation ne dépassent pas son
  plafond. Il est vérifié dans la même transaction que la réservation : deux membres qui envoient
  en même temps ne le dépassent pas à eux deux. Un refus dit que c'est la place de l'organisation
  qui manque (code `quota_organisation`), et le membre voit ce plafond dans ses Fichiers.
- **Il suit l'appartenance actuelle.** Un membre qui quitte l'organisation emporte sa place ; un
  nouveau apporte la sienne. Rien n'est effacé quand on abaisse un plafond : seuls les envois
  suivants sont refusés.
- **Réglage.** Par défaut, aucun plafond commun (`COMET_UPLOAD_ORG_QUOTA_BYTES`, 0) : un serveur
  existant ne change pas en se mettant à jour. L'administrateur règle une organisation, la rend au
  défaut du serveur ou lui retire tout plafond ; chaque réglage est inscrit au journal.

**Aperçus et interface (10/12/2026).** Code : `client/src/fichiers-apercu.js`, `televerser`,
`renommer` et `ouvrirNoeuds` dans `client/src/fichiers-chiffres.js`, le module
`client/src/modules/Fichiers.jsx` ; tests : `client/test/fichiers-apercu.test.js`.

- **Miniature chiffrée.** À l'envoi d'une photo (jusqu'à 40 Mo), l'appareil en tire une miniature
  (WebP, sinon JPEG, quelques kilo-octets) et la scelle AVEC le nom et le type, sous la clé du
  fichier. Elle voyage donc comme eux : un membre à qui le dossier est partagé la voit, le serveur
  ne la lit pas. Elle n'est gardée que si les métadonnées scellées tiennent dans la limite du
  serveur ; sinon elle tombe et l'envoi passe sans elle (jamais refusé à cause d'elle).
- **Ce que l'appareil accepte d'afficher.** Une miniature n'est affichée que si c'est une image
  WebP, JPEG ou PNG en base64, sous la limite : un fichier partagé ne peut pas glisser une image
  SVG (du code) ou une adresse distante (un pixel espion) dans la page.
- **Photos envoyées avant.** Une photo sans miniature (jusqu'à 12 Mo) en reçoit une à son passage
  à l'écran, calculée sur l'appareil et gardée en mémoire seulement, une à la fois.
- **Aperçu sans télécharger.** Photos, vidéos, sons, PDF et textes s'ouvrent dans une fenêtre :
  le contenu est déchiffré en mémoire, sur l'appareil, et rien n'est écrit sur le disque. Le type
  du contenu affiché est fixé par l'appareil selon la famille reconnue, jamais repris tel quel des
  métadonnées (un fichier qui se dirait « page web » ne s'exécute pas dans le cadre du PDF).
  Au-delà d'une taille par famille (60 Mo pour une image, 400 Mo pour une vidéo, 200 Mo pour un
  son, 80 Mo pour un PDF, 2 Mo pour un texte), la fenêtre propose le téléchargement. Flèches pour
  passer d'un fichier à l'autre, Échap pour fermer.
- **Interface.** Vue en liste ou en grille de cartes, tri par nom, date, taille ou type (dossiers
  toujours en tête), choix gardés sur l'appareil ; icône et couleur par famille de fichiers ;
  jauge de place (compte, et organisation s'il y a un plafond commun).

**Ce que le serveur peut en déduire.** Il ne lit ni la miniature ni le nom, mais il voit la
longueur des métadonnées scellées : quelques kilo-octets au lieu de quelques dizaines d'octets
indiquent qu'un fichier porte une miniature, donc qu'il s'agit très probablement d'une photo.
Il voyait déjà la taille de chaque fichier ; il apprend en plus cette catégorie-là.

Pas fait dans ce lot : partage avec un autre serveur.

**Android : fait le 10/12/2026** (comet-mail-android#32, publié dans Crymios Mail 2.4.0). Écran
« Fichiers » du menu latéral : Mes fichiers, Partagés avec moi, Corbeille ; dossiers, envoi par
tranches depuis le sélecteur Android (avec miniature pour les photos), renommer, corbeille,
restaurer, effacer, jauge de place. Un envoi coupé se reprend en renvoyant le même fichier.
L'aperçu (images, texte) est déchiffré en mémoire ; « Enregistrer » n'écrit le clair que là où
l'utilisateur le choisit. Le protocole est le même que celui du web, vérifié dans les deux sens
par des vecteurs produits par le vrai code web (`outils/vecteurs-fichiers.mjs` et
`outils/verifier-fichiers-android.mjs` dans le dépôt Android). Pas encore sur Android : partage
avec des membres, liens de partage, versions, déplacement depuis l'interface, envoi en
arrière-plan (l'application doit rester ouverte pendant un envoi).

### L3. Le partage par courrier et par messagerie (tâche liée)

Partager un fichier ou un dossier depuis un courrier ou une conversation, que le destinataire
soit sur le même réseau ou non, et afficher sous le message la liste des fichiers du lien.
Repose sur L2.

**Fait (05/12/2026), web et bureau.**

- **Le lien** : `<serveur>/partage/<id>#<clé du lien>`. La clé du lien (256 bits) est tirée par
  l'appareil ; le serveur garde la clé de l'élément enveloppée sous elle (même format `d1:` que
  sous un dossier, table `fichiers_liens`). La clé du lien n'existe que dans le fragment, que le
  navigateur n'envoie jamais : le serveur ne peut ouvrir ni les noms ni le contenu. D'où une
  adresse qu'on ne peut copier qu'à sa création.
- **Ce qu'il donne** : l'élément et tout ce qu'il contient, sans compte. Trois routes publiques,
  sans session : l'élément, le contenu d'un dossier, le contenu chiffré d'un fichier. Le serveur
  vérifie à chaque appel que ce qui est demandé est sous l'élément du lien (un fichier sorti du
  dossier n'est plus servi) et que rien n'est dans la corbeille sur le chemin. Rien de ce qui
  est rendu ne dit à qui d'autre l'élément est partagé.
- **Durée** : 1, 7 ou 30 jours, ou sans limite. Le propriétaire seul crée, liste et retire ; un
  lien retiré, expiré, dont l'élément est jeté ou dont le compte est effacé cesse aussitôt de
  servir. Le ménage horaire efface les liens expirés ; l'effacement définitif emporte les liens.
- **Dans un courrier ou un message** : un bouton « Partager depuis mes fichiers » choisit un
  fichier ou un dossier, crée le lien et l'ajoute au texte. Si le courrier part aussi hors
  Crymios, la fenêtre prévient que le lien, clé comprise, sera lisible par le service de
  courriel du destinataire.
- **Sous le message** : les liens cités sont reconnus et leurs fichiers listés, à télécharger
  sans quitter le message ; un dossier se déplie. Un lien d'un AUTRE serveur ne se lit pas
  depuis la page (la politique de sécurité n'autorise d'appels qu'au serveur de la page, et on
  ne l'assouplit pas) : on montre de quel serveur il vient et un bouton pour l'ouvrir là-bas.
- **Page publique** `/partage/…` pour qui n'a pas de compte ou vient d'ailleurs.

- **Mot de passe (facultatif)** : à donner par un autre moyen que le lien. L'appareil tire
  P = PBKDF2-SHA256(mot de passe, sel de 16 octets, 600 000 itérations). La clé de l'élément
  est enveloppée sous HKDF(clé du lien ‖ P) : le lien seul ne déchiffre rien. Le serveur ne
  garde que le sel, le nombre d'itérations et l'empreinte (SHA-256) d'une preuve, HKDF(P), et
  ne sert RIEN sans cette preuve (en-tête `X-Lien-Preuve`, 401 avec le sel tant qu'elle
  manque, 403 si elle est fausse). Il compte les erreurs : dix en un quart d'heure bloquent le
  lien (429), bon mot de passe compris. Qui a le lien doit donc deviner en ligne, au rythme du
  serveur, et non hors ligne avec la clé enveloppée.
- **Compteur de téléchargements** : chaque lecture du contenu depuis le début compte une fois
  (une reprise par plage ne recompte pas) ; ouvrir ou lister ne compte pas. Il dit combien de
  fois, jamais par qui. Les liens créés avant le compteur restent « non comptés » plutôt que
  d'afficher un zéro faux.

Pas fait : lister les fichiers d'un lien d'un autre serveur sous le message ; Android.

### L4. Choisir son serveur, et le trouver sur le réseau local

- Le serveur s'annonce sur le réseau local (DNS-SD, `_crymios._tcp`) quand on le lui demande —
  serveur d'entreprise, box, serveur installé par npm. Rien n'est annoncé par défaut sur un
  serveur public.
- App de bureau : l'écran de choix liste les serveurs trouvés, en plus de la saisie.
  Android : même chose (NSD).
- Au premier lancement, l'écran de choix s'ouvre — avec le serveur par défaut proposé en tête.

**Fait (05/12/2026) pour le serveur et l'app de bureau.** Code : `server/src/services/annonce-locale.js`
(annonce et réponses), `desktop/serveurs-locaux.cjs` (recherche), canal `serveur:chercher` et
`desktop/choisir-serveur.html` ; tests : `server/test/annonce-locale.test.js` (les deux codecs
s'entendent, paquet par paquet puis par de vraies sockets UDP).

- **L'annonce** : `COMET_ANNONCE_LOCALE=1`, jamais par défaut. Nom affiché `COMET_ANNONCE_NOM`
  (défaut : le nom de la machine) ; `COMET_ANNONCE_ADRESSE` propose une autre adresse que
  `http://<ip>:<PORT>` (un relais https d'entreprise). Un serveur qui n'écoute que la boucle
  locale (`HOST=127.0.0.1`) n'annonce rien. Écrit sans dépendance : le protocole utile tient en
  peu de lignes, et l'app de bureau n'embarque pas le serveur.
- **La recherche** : l'app pose sa question au groupe mDNS depuis un port quelconque, une fois
  par carte réseau, et le serveur lui répond directement (RFC 6762 § 6.7) : pas besoin du port
  5353, que Windows garde souvent. Un serveur entendu par plusieurs cartes (ou sur ce PC même)
  n'apparaît qu'une fois, à l'adresse du réseau domestique plutôt qu'à celle de WSL ou Hyper-V.
  Essayé en vrai multicast sur un PC le 05/12.
- **L'écran** : « Serveurs proposés », le serveur par défaut en tête, puis ceux « sur ce réseau ».
  Un clic remplit l'adresse et la vérifie (`/api/health`) ; l'adresse exacte est affichée avant
  « Se connecter » (décision 4). Le nom reçu est du texte : n'importe quel appareil du réseau
  peut s'annoncer, l'écran le dit.
- **Premier lancement** : sans serveur retenu, l'écran s'ouvre. Une installation d'avant (elle a
  déjà un stockage local) garde le serveur par défaut sans qu'on lui repose la question.
- **http sur le réseau local** : Chromium ne donne pas WebCrypto à une page `http://192.168.…`
  (vérifié dans Electron 42 : `crypto.subtle` absent), donc un serveur local saisi à la main
  s'ouvrait sans pouvoir chiffrer quoi que ce soit. L'origine choisie, et elle seule, est
  maintenant déclarée sûre au lancement (`unsafely-treat-insecure-origin-as-secure`) ; la
  retenir redémarre l'app. L'écran prévient que le transport n'est pas chiffré (le contenu
  reste chiffré de bout en bout, mais un appareil du réseau verrait à qui l'on écrit et
  pourrait reprendre la session).

**Android : fait le 05/12/2026** (comet-mail-android#29, publié dans Crymios Mail 2.3.0). Sous le champ
« Serveur » de l'écran de connexion, « Sur ce réseau » liste les serveurs trouvés par le NSD
du système ; un appui remplit le champ. ⚠️ La version publiée refuse tout trafic en clair
(`res/xml/securite_reseau.xml` : le jeton de session voyagerait en clair) : un serveur qui
n'offre que `http://<ip>:<port>` y est montré mais pas sélectionnable, avec la raison ; une
adresse https annoncée (`COMET_ANNONCE_ADRESSE`) se choisit. Une box ou un serveur installé
chez soi, en http, ne se choisit donc pas encore sur Android — décision à prendre si on veut
l'assouplir pour le réseau local. **Décidé et fait le 11/12/2026** (Crymios Mail 2.7.0,
comet-mail-android#37) : http est accepté pour un serveur du réseau local seulement (adresses
privées, `.local`, `.lan`, `.home.arpa`) ; une adresse http sur Internet est refusée, et une
redirection n'est jamais suivie en clair. L'écran prévient que la session circule en clair sur ce
réseau.

Distribué : app de bureau 1.0.7 (10/12/2026, reçue par la mise à jour automatique) et
Crymios Mail 2.3.0 sur Android (05/12/2026), http local depuis 2.7.0 (11/12/2026).

### L5. Le courrier chez soi par défaut

Décision 3 ci-dessus : colonne de choix explicite côté serveur (pour distinguer « jamais
demandé » de « refusé »), écran à la première connexion du bureau et d'Android.

**Fait (05/12/2026) pour l'app de bureau.** Code : `users.remise_directe_choix` et
`ajouterChoixRemiseDirecte` (`server/src/db.js`), `GET /api/appareils` (`choix`, `aProposer`),
`PropositionRemise` (`client/src/components/RemiseDirecte.jsx`) ; tests :
`server/test/remise-directe-choix.test.js`.

- **Le choix** : `NULL` = jamais demandé, `accepte`, `refuse`, `existant`. La colonne n'a pas de
  valeur par défaut, exprès : à son ajout, les comptes déjà là sont étiquetés `existant` (ou
  `accepte` s'ils avaient déjà la remise directe) dans la même transaction, et seuls les comptes
  créés ensuite naissent à `NULL`. La demande vise les nouveaux comptes : une mise à jour ne
  sollicite personne.
- **La question** : à la première ouverture de la boîte dans l'app de bureau, un compte à `NULL`
  voit « Garder votre courrier sur ce PC ? », avec ce que ça change (plus visible dans le
  navigateur, dernière copie sur les appareils, où réviser son choix). Trois réponses : **Garder
  mon courrier sur ce PC** (le bouton mis en avant), **Non, laisser sur le serveur** (enregistré,
  jamais reposé), **Décider plus tard** (la question revient au lancement suivant).
- **Écart assumé avec la décision 3** : rien n'est activé avant le « oui ». Activer, c'est
  autoriser le serveur à effacer chaque nouveau message une fois copié ; un utilisateur qui
  ferme la fenêtre sans la lire ne doit pas découvrir plus tard que son courrier n'est plus
  visible dans le navigateur. Le défaut est donc le choix mis en avant, pas un choix fait à sa
  place.
- Activer puis couper la remise directe dans les réglages compte comme un refus.
- Le navigateur ne pose jamais la question (il ne garde rien).

Android : fait le 05/12 (comet-mail-android#28), publié dans Crymios Mail 2.3.0.

### L6. Le vieux courrier sur un disque lent

Fait le 10/12. Désactivé par défaut : l'administrateur choisit un âge (`courrierApresJours`
dans le réglage des volumes, section Disques de l'administration).

**Ce qui part, ce qui reste.** Seul le contenu lourd d'un message part : `body`, `body_html`,
`ciphertext`. La ligne `messages` reste dans la base principale avec l'objet, les
destinataires, les clés, les éléments de boîte et les pièces jointes ; `archive_volume` dit où
relire le contenu, `archive_octets` garde son poids (le quota le compte sans relire le disque).
La liste, les règles, les compteurs et la synchronisation des appareils ne changent donc pas.
Le contenu part dans `courrier-archive.sqlite` à la racine d'un volume lent (journal DELETE,
`synchronous=FULL` : un seul fichier sur un disque qu'on peut débrancher).

**Pourquoi pas une base attachée.** SQLite ne garantit pas l'atomicité d'une transaction sur
deux bases après une coupure. On n'écrit donc jamais les deux d'un coup : (1) écrire dans
l'archive, (2) relire et comparer l'empreinte, (3) seulement alors, dans une transaction de la
base principale, vider le contenu et noter le volume, si le message n'a pas changé entre-temps.
Une coupure entre 1 et 3 laisse le contenu aux deux endroits, la base principale faisant foi ;
le nettoyage retire la ligne d'archive orpheline et la passe suivante recommence.

**Lire.** Les requêtes lisent le contenu par `contenu()` (server/src/db.js), une fonction SQL
qui va chercher dans l'archive quand il le faut. Deux variantes :
- affichage (la liste) : disque absent → contenu vide, la boîte s'affiche quand même ;
- stricte (ouvrir un message, la conversation, la synchronisation, l'archive sur clé USB, la
  remise directe, le déménagement, la box, l'export, la fédération) : disque absent → 503
  `archive_indisponible`. Partout où l'on copie puis efface, recopier un contenu vide perdrait
  le message.

**Ce qui n'est pas déplacé.** Brouillons, envois programmés, courrier éphémère, messages vides.

**Limites assumées.** La recherche ne lit pas le texte d'un message archivé, seulement son
objet (il faudrait relire le disque lent ligne à ligne). Un disque débranché rend ces messages
illisibles jusqu'à son retour. Sans fonctions SQL (Node antérieur à 22.13), rien n'est déplacé.

**Retirer le disque.** « Rapatrier le courrier » ramène le contenu dans la base principale
(écrit d'abord là, la ligne d'archive ne part qu'au nettoyage). Tant qu'un volume porte du
courrier, le réglage refuse de le retirer.

**Place réglée d'un volume.** La limite `place` d'un volume ne compte que les fichiers ; la base
d'archive du courrier s'y ajoute sans être comptée. Le choix du volume vérifie quand même la
place libre réelle du disque.

### L7. Le courrier hors du serveur, obligatoire pour les nouveaux comptes

Décidé le 05/12/2026 par Plagnito. Le serveur central n'a pas une place illimitée : un compte
créé à partir de cette mesure ne peut plus choisir de laisser son courrier sur le serveur. Il
le garde sur un appareil (app de bureau, app Android) ou sur une box ; le serveur n'est plus
qu'un lieu de passage (la remise directe de L5 : chaque message est effacé du serveur une fois
copié).

- **Un réglage du serveur**, désactivé par défaut. Un serveur d'entreprise, une box ou
  un serveur installé par npm a son propre disque et choisit lui-même ; par défaut, rien ne
  change pour eux.
- **Les nouveaux comptes seulement.** Les comptes déjà là (`remise_directe_choix` à `existant`)
  ne sont pas touchés. Pour un compte neuf, la question de L5 perd sa réponse « Non, laisser
  sur le serveur ».
- **Quatorze jours pour installer l'app.** On s'inscrit souvent depuis le navigateur, qui ne
  garde rien : le compte y marche normalement pendant 14 jours, avec un rappel visible qui dit
  combien de jours il reste et comment installer l'app de bureau ou Android. Ensuite, le
  courrier ne se lit plus que depuis un appareil qui le garde.
- **Le transit est borné : 30 jours ou 100 Mo.** Le courrier qu'aucun appareil n'a encore
  relevé attend sur le serveur au plus 30 jours, et au plus 100 Mo par compte. Au-delà, les
  nouveaux messages sont refusés et l'expéditeur reçoit un motif clair (« la boîte de ce
  destinataire n'a pas été relevée ») ; rien n'est effacé sans prévenir.
- **Une seule copie, c'est fragile.** Le compte se voit proposer fortement une seconde copie
  (archive sur clé USB, box, sauvegarde chez un proche, second appareil) ; proposée, pas
  imposée.
- À dire honnêtement dans la documentation et à l'inscription : sur le serveur central, un
  compte neuf demande d'installer une app sous 14 jours.

**Fait et ACTIF sur le serveur central depuis le 05/12/2026** (serveur, web, bureau, Android 2.3.0). Code :
`server/src/services/hors-serveur.js` (réglage `COMET_COURRIER_HORS_SERVEUR=1`, borne de taille
`COMET_TRANSIT_OCTETS`). La colonne `users.hors_serveur_depuis` est posée à l'inscription.
Les vérifications sont dans `server/test/hors-serveur.test.js`.

- Les bornes sont appliquées à chaque arrivée : envoi d'ici (409 avant toute écriture, avec les
  adresses en cause ; l'expéditeur retire le destinataire et envoie aux autres), autres serveurs
  (refus par destinataire, avec le motif), courrier du dehors (par le quota : 552 « Boîte non
  relevée » en SMTP).
- « En transit » = le courrier reçu encore sur le serveur : ni les envois, ni les brouillons, ni
  les programmés, ni la corbeille, ni l'éphémère. Les envois restent sous le quota global (1 Go).
- Le blocage du navigateur après 14 jours est un écran, pas un verrou : le serveur ne distingue
  pas le navigateur de l'app de bureau, qui charge la même interface. Les bornes du transit, elles,
  sont tenues par le serveur.
- Reste : garder aussi les envois sur les appareils.

### L8. Partager un fichier avec un membre d'un autre serveur

Camille (serveur-a.fr) partage un fichier ou un dossier avec Dominique (serveur-b.fr). Le fichier
**reste chez A** : rien n'est copié chez B. B sert d'intermédiaire à Dominique, parce que la page
de Dominique ne parle qu'à son propre serveur (politique de contenu) et que A ne connaît pas sa
session.

**Les clés : rien de neuf.** L'appareil de Camille demande la clé de Dominique comme pour lui écrire
(`/users/recipients`, attestation signée par B, certificat de l'identité, clé du serveur retenue sur
l'appareil) et enveloppe la clé de l'élément pour elle. A garde ce partage comme un autre : une ligne
`fichiers_partages` dont le membre est le correspondant distant (ligne `users` avec
`distant_domaine`). Tout le contrôle d'accès d'A (`acces()`) vaut donc tel quel : un sous-dossier,
un fichier jeté, un partage retiré.

**Entre serveurs (requêtes signées, PROTOCOLE.md).**

| Sens | Chemin | Ce qu'il porte |
|------|--------|----------------|
| A → B | `/v1/fichiers/partage` | avis : tel élément d'A est partagé avec tel compte de B (vue chiffrée comprise) |
| A → B | `/v1/fichiers/retrait` | avis : ce partage est retiré |
| B → A | `/v1/fichiers/elements` | rafraîchir la vue des éléments partagés avec un compte de B |
| B → A | `/v1/fichiers/dossier` | le contenu d'un dossier partagé |
| B → A | `/v1/fichiers/contenu` | le contenu chiffré d'un fichier, en flux, à partir d'un octet donné |
| B → A | `/v1/fichiers/quitter` | Dominique ne veut plus voir ce partage |

Un serveur ne parle que pour ses comptes : B ne demande qu'au nom d'une adresse de B, et A
vérifie que le correspondant de cette adresse est bien rattaché au domaine qui signe. A répond
avec les mêmes refus qu'à un membre local (404 si l'élément n'est pas partagé avec lui, ou jeté).

**Chez B.** Une table `fichiers_partages_distants` retient les avis (domaine, élément, propriétaire,
vue chiffrée), et des routes `/api/fichiers/distants/…` relaient vers A pour le compte de la
session. La liste « Partagés avec moi » réunit les deux ; un élément distant porte le domaine de son
serveur. Si A ne répond pas, la dernière vue reçue est montrée, marquée injoignable ; si A répond
que le partage n'existe plus, B l'oublie.

**Ce que chacun voit.** A et B ne voient ni les noms ni le contenu (chiffrés par l'appareil de
Camille, ouverts par celui de Dominique). B apprend que tel compte d'A partage quelque chose avec
tel compte de B, la taille et les heures de lecture ; pour un dossier, combien d'éléments il contient
et comment ils sont rangés ; et l'historique : dates, tailles, et qui a envoyé chaque version (nom et
adresse fédérée, y compris les membres d'autres serveurs). Un membre d'A inscrit sous une adresse
personnelle n'est désigné que par son nom.

**Limites.**
- Lecture seule par défaut ; modifier demande l'accord du propriétaire (L9).
- Pas de lien de partage relayé : un lien (L3) se lit déjà depuis n'importe où, sans compte.
- L'app Android montre les éléments distants en lecture seule, même avec le droit de modifier.

### L9. Modifier un fichier partagé depuis un autre serveur

Camille peut donner à Dominique la **modification**, personne par personne, et la retirer. Le
fichier ne bouge pas d'A. Première étape : **renommer** un élément, **remplacer** le contenu d'un
fichier (une version de plus), consulter l'historique et y revenir. Ajouter dans un dossier partagé :
L10. Supprimer : L11.

**Qui décide.** A, à chaque appel, paquets compris (`accesDistant(…, 'ecriture')`). Retirer le droit,
ou le ramener à la lecture, arrête les envois en cours de cette personne et rend leur place.

**La place** est prise sur le quota du propriétaire ; l'auteur de la version reste la personne, avec
son adresse complète. Quota plein : Dominique lit que le propriétaire n'a plus assez de place.

**Deux modifications à la fois.** L'appareil dit de quelle version il part (`versionBase`) ; si une
autre l'a remplacée, A refuse (409 `conflit`, avec l'auteur) à l'ouverture de l'envoi comme à la
publication. La personne choisit : renoncer, ou envoyer quand même, et seul le dernier paquet
repart. L'autre version reste dans l'historique (10 gardées ; quand il faut en retirer, c'est la plus
ancienne de la personne qui en a le plus, et la dernière de chacun reste). Même chose pour un nom (`base` = le
`metaIv` vu, 409 `conflit_nom`). Le contrôle vaut aussi entre membres d'un même serveur. Une
application plus ancienne n'envoie pas ces champs : rien n'est alors vérifié, comme avant.

**Le contenu traverse B sans y être écrit** : un paquet (~16 Mo) est lu en mémoire, signé, envoyé à
A, oublié. Huit au plus à la fois, deux par personne (six à la réception, chez A, deux par serveur, et
seulement si ce serveur a un envoi ouvert) ; au-delà, 429, et l'appareil attend. Une
coupure reprend à la position confirmée par A, un jour durant.

| Sens | Chemin | Ce qu'il porte |
|------|--------|----------------|
| B → A | `/v1/fichiers/renommer` | nouveau nom chiffré, nom de départ |
| B → A | `/v1/fichiers/versions`, `/restaurer` | l'historique ; y revenir |
| B → A | `/v1/fichiers/envois`, `/envoi/ouvrir`, `/envoi/etat`, `/envoi/abandonner` | la session d'envoi |
| B → A | `/v1/fichiers/paquet` | une ligne JSON, puis les octets chiffrés |

**Serveurs plus anciens.** `/.well-known/comet` annonce `capacites: ["fichiers-ecriture"]`. Sans elle,
A refuse de donner la modification en l'expliquant, et la lecture continue.

**Ce que cela suppose.** Camille fait confiance à B pour dire qui est Dominique, comme pour un
courrier. B ne peut pas fabriquer un contenu lisible (il n'a pas la clé), mais il pourrait envoyer au
nom de Dominique des octets illisibles ou remettre une ancienne version : l'historique permet d'en
revenir. L'historique montre à Dominique l'adresse des autres auteurs, comme à un membre d'A.

**Ce qu'un serveur malveillant ne peut pas faire** (`revue-fichiers-entre-serveurs.test.js`) : agir pour
une personne qui n'est pas à lui, rejouer ou détourner une requête, choisir le sel d'un envoi,
effacer l'historique d'un autre, retenir nos files ou nos places par des réponses très lentes,
remplir à lui seul les partages, les éléments ou l'espace d'un compte. Ses messages d'erreur sont
montrés comme les siens. Ramener quelqu'un à la lecture ne demande rien à son serveur.

**Ce qu'il peut encore faire** : montrer une version ancienne comme la dernière (rien ne lie un contenu
à son rang). Pour la clé d'un partage, voir L12.

### L10. Ajouter dans un dossier partagé depuis un autre serveur

Avec la modification sur un **dossier**, Dominique y crée des sous-dossiers et y dépose des
fichiers. Ce qu'elle y range est **à Camille**, comme la place occupée ; retirer le partage ne retire
rien de ce qui a été déposé. La clé du nouvel élément est enveloppée par l'appareil de Dominique
sous celle du dossier : rien de neuf côté clés, et tous ceux qui voient le dossier l'ouvrent.

- `/v1/fichiers/creer` (dossier, ou fichier encore vide ; le contenu suit par une session d'envoi),
  `/v1/fichiers/envois-dossier` (ses envois inachevés ici, pour les reprendre en redéposant le
  fichier), `/v1/fichiers/retirer-vide`.
- **Retirer un fichier vide** : un envoi refusé ou abandonné laisse un fichier sans contenu. Qui l'a
  créé peut le retirer, tant que personne n'y a rien envoyé ; c'est le seul effacement permis sans
  être propriétaire. Vaut aussi entre membres d'un même serveur.
- **Beaucoup de fichiers d'un coup** : ces appels ont leur propre débit (4 × le débit réglé, 2 × pour
  les paquets), à côté du courrier. Au-delà, 429 `debit`, et l'appareil attend puis recommence.
- `ajout: true` dans la réponse de `/v1/fichiers/dossier` dit que le serveur du propriétaire sait
  recevoir des éléments. Sans lui (serveur resté à L9), l'écran propose seulement de modifier.

### L11. Jeter ce que contient un dossier partagé

Avec la modification sur un dossier, un membre (d'ici ou d'un autre serveur) met à la corbeille ce
qu'il contient. C'est toujours la corbeille du **propriétaire**, qui seul y voit l'élément, le
restaure ou l'efface. L'élément partagé lui-même ne se jette pas : on cesse seulement de le voir.

- **Rien ne disparaît en silence.** La corbeille s'efface au bout de 30 jours ; le propriétaire voit
  donc sur l'onglet combien d'éléments d'autres y ont mis (`jetesParAutres`), et par qui.
- **Un fichier modifié entre-temps n'est pas jeté** (`versionBase`, 409 `conflit`).
- `/v1/fichiers/jeter` ; `suppression: true` dans la réponse de `/v1/fichiers/dossier` dit que le
  serveur du propriétaire sait le faire. Sans lui, le bouton n'apparaît pas.

### L12. Partages signés par leur propriétaire

La clé d'un élément partagé est enveloppée pour la clé publique du membre. Un serveur sait donc en
fabriquer une autre, l'envelopper de même et lire ce que le membre ajoutera ensuite au dossier.
L'appareil du propriétaire signe l'empreinte de la vraie clé (`crymios-partage-v1`, identifiant, type,
SHA-256 de la clé) avec l'identité qui signe déjà ses messages. Les serveurs la transportent sans la
vérifier.

Celui qui reçoit (`client/src/partages-signes.js`) :
- compare l'identité à celle que l'appareil retient pour cette adresse, ou, au premier contact, à celle
  qu'atteste le serveur du propriétaire (`signature2` obligatoire : sans elle, rien n'est prouvé) et qui a certifié sa clé de chiffrement ; puis la retient ;
- retient l'empreinte de la clé. Une autre clé, plus tard, sans signature valable : **partage bloqué**,
  avec la raison ;
- sans signature du tout (application ou serveur plus ancien) : « non signé », et une question avant
  d'y écrire quoi que ce soit.

Un partage d'avant la signature la reçoit quand son propriétaire rouvre la fenêtre « Partager ».

**Limite.** Au tout premier contact, l'identité vient du serveur du propriétaire : s'il ment dès ce
moment, seule la comparaison du numéro de sécurité le montre. C'est la même limite que pour le courrier.
Le droit (lecture, modification) n'est pas signé : le serveur du propriétaire l'applique.

### L13. La clé de ses propres éléments

À la racine, la clé d'un élément est enveloppée pour la clé publique du compte : le serveur sait en
envelopper une à lui, et lirait ce qu'on déposerait ensuite dans le dossier. La clé d'un élément ne change
jamais. L'appareil en retient donc l'empreinte (`client/src/cles-retenues.js`) quand il crée l'élément, le
range à la racine ou le voit pour la première fois ; une autre clé, plus tard, bloque l'élément.

**Limite.** Un appareil neuf fait confiance à la première clé vue. Il refuse seulement celle sous laquelle
le nom ne s'ouvre pas. Dans un dossier, la clé est scellée sous celle du dossier : le serveur ne peut pas la
remplacer.

## Ordre de marche

L1 → L2 → L3 (ces trois-là se suivent) ; L4 et L5 sont indépendants et peuvent passer avant.
L7 repose sur L5 (bureau et Android). L8 repose sur L2 et sur la fédération du courrier.

## État

- 04/12/2026 : document écrit. L1 fait (volumes, témoin, déplacement vérifié vers les disques
  lents). L2 à L6 à faire.
- 05/12/2026 : L2 fait sur le web et le bureau (dossiers, versions, corbeille, partage entre
  membres). Restent pour L2 : reprise d'envoi, quota d'organisation, Android (les deux premiers
  faits le même jour).
- 05/12/2026 : L3 fait sur le web et le bureau (liens de partage chiffrés, glissés dans un
  courrier ou un message, fichiers listés dessous, page publique).
- 05/12/2026 : liens de partage protégés par un mot de passe, et compteur de téléchargements.
- 05/12/2026 : L5 fait sur l'app de bureau (un compte neuf se voit proposer de garder son
  courrier sur son PC ; un refus n'est jamais reposé). Reste Android.
- 05/12/2026 : L7 décidé (courrier hors du serveur obligatoire pour les nouveaux comptes du
  serveur central, 14 jours pour installer l'app, transit borné à 30 jours ou 100 Mo).
- 05/12/2026 : L7 fait côté serveur, web et bureau ; pas encore activé (attend Android).
- 05/12/2026 : Android 2.3.0 publiée (question au premier lancement, plus de « non » pour un compte
  L7) ; L7 activé sur le serveur central. Aucun compte existant n'est marqué.
- 05/12/2026 : Fichiers : un envoi coupé reprend là où il s'est arrêté (même après avoir fermé
  l'onglet, en redéposant le fichier), et un téléchargement passe par le disque sans tenir le
  fichier en mémoire, en reprenant lui aussi après une coupure.
- 05/12/2026 : quota par organisation (plafond commun réglé dans l'administration, aucun par défaut).
- 10/12/2026 : L4 et L5 sont dans les versions distribuées : app de bureau 1.0.7 (mise à jour
  automatique) et Crymios Mail 2.3.0 sur Android.
- 10/12/2026 : Fichiers : miniatures chiffrées des photos, aperçu sans télécharger (photo, vidéo,
  son, PDF, texte, déchiffré en mémoire), vue en grille, tri et jauge de place.
- 10/12/2026 : L6 fait (serveur et administration) : le contenu du courrier plus vieux qu'un âge
  choisi part sur un disque lent, désactivé par défaut. Copie relue avant de retirer l'original,
  lecture stricte (503) partout où l'on copie puis efface, rapatriement avant de retirer le disque.
- 10/12/2026 : Fichiers sur Android (Crymios Mail 2.4.0) : parcourir, envoyer, aperçu en mémoire,
  enregistrer, corbeille. Partage, liens et versions restent au web et au bureau.

## Ce qu'on ne promet pas

- Pas de recherche dans le contenu des fichiers par le serveur (décision 1).
- Pas de sauvegarde automatique : plusieurs volumes répartissent, ils ne dupliquent pas. Une
  copie de sécurité reste à faire ailleurs (la sauvegarde chiffrée de la box en est une).
