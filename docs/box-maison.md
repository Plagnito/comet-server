# Box maison : recevoir chez soi, relayer si on veut

> **Proposition de conception (22/11/2026), décisions prises le même jour. Étapes 1 et 2 construites
> le 22/11 (voir « Étape 1 » et « Étape 2 : ce qui est construit » plus bas), avec le réseau local
> et le stockage externe demandés en cours de route ; étapes 3 et 4 construites les 22 et 23/11,
> désactivées par défaut ; étape 5 en partie faite, étape 6 à faire. Première box sur un vrai
> Raspberry Pi le 29/11 (voir « Installation en une commande »).** Idée de départ : chaque
> utilisateur peut installer chez lui un petit appareil (Raspberry Pi, vieux PC Windows ou
> Linux) qui **reçoit tous ses messages**, pour que les serveurs n'aient plus à les garder.
> Sur option, cet appareil peut aussi **relayer** pour d'autres. Décision prise en
> discussion : un seul relais, avec un réglage « Ouvert à : moi seul / mes invités / tout
> le monde » ; les deux premiers d'abord, le troisième quand l'anti-abus sera prêt.

## La boussole

Dépendre le moins possible d'un serveur central. Aujourd'hui le serveur ne peut déjà plus
**lire** le courrier (chiffrement de bout en bout, signature de l'auteur, connexion
protégée, clé certifiée). Avec la box maison, il ne le **garde** plus non plus : il devient
un point de passage qui oublie.

Question à poser à chaque choix : *qui doit être en ligne, et de confiance, pour que ce
message parte, arrive et reste secret ?*

## Ce qui existe déjà et qu'on réutilise

| Brique | Où | Rôle dans la box maison |
|---|---|---|
| Chiffrement de bout en bout | `client/src/crypto.js`, Android, Windows | inchangé : la box ne voit que du chiffré |
| Remise directe | `server/src/services/remisedirecte.js` | le serveur garde un message jusqu'à ce que **chaque** appareil l'ait reçu, puis l'efface ; la box devient l'appareil toujours présent qui rend cette option sûre |
| Identité Ed25519 et signature | `docs/signature-auteur.md` | signe la liste des relais d'une personne ; authentifie la box auprès de ses appareils |
| Clé certifiée | `docs/confidentialite-persistante.md` | un relais ne peut pas substituer une clé de chiffrement |
| Fédération | `server/src/federation/PROTOCOLE.md` | modèle de requêtes signées entre machines, à reprendre pour le dépôt chez un relais |
| Mises à jour signées | `docs/mises-a-jour-signees.md` | la box se met à jour seule, sans faire confiance au canal (Linux, depuis le 08/12/2026) |
| Serveur léger | Node + SQLite intégré | tourne déjà sur un Raspberry Pi ; l'app de bureau sait lancer un serveur local |

## Les trois rôles

1. **Boîte personnelle (par défaut).** La box reçoit et garde le courrier de son
   propriétaire. Ses appareils (téléphone, PC, navigateur) viennent s'y servir. Elle ne
   sert personne d'autre.
2. **Relais (sur option).** La box accepte aussi de **garder en transit** des messages
   destinés à d'autres boîtes, puis de les remettre. Réglage : *ouvert à moi seul / mes
   invités / tout le monde*.
3. **Point de rendez-vous central** (ce qui reste au serveur central de l'instance) : annuaire
   des adresses `nom@comet…`, mise en relation, courrier externe (SMTP), et relais de
   secours pour qui n'a pas de box. Il ne garde plus de courrier pour un compte qui a une
   box, au-delà du transit.

## Parcours d'un message

```
Léa (téléphone)                      relais(s)                     box de Marc
   │  chiffre + signe                    │                              │
   │── dépôt dans la boîte n° opaque ──▶ │  garde, chiffré, en transit  │
   │                                     │◀── la box relève (connexion ─│
   │                                     │     sortante, toujours ouverte)
   │                                     │── remet ────────────────────▶│ garde
   │                                     │◀── accusé de réception ───────│
   │                                     │  efface                      │
                                                     téléphone de Marc ─┘ relève chez sa box
```

## Le protocole (à préciser)

**Boîtes à numéro opaque.** Une box publie des *boîtes* désignées par un identifiant
aléatoire, pas par une adresse. Un relais qui garde un message pour la boîte `b7Q…` ne sait
pas à qui elle appartient. Sans ça, devenir relais reviendrait à apprendre qui écrit à qui
chez ses voisins.

**Liste de relais signée.** Chaque personne publie, signée par son **identité** Ed25519 :
« mes messages se déposent dans la boîte X chez les relais A, B, C ». L'expéditeur vérifie
la signature (identité retenue sur son appareil, comme pour la signature des messages). Un
relais menteur ou un annuaire compromis ne peut pas détourner le courrier vers lui.

**Dépôt redondant.** L'expéditeur dépose le même chiffré chez **plusieurs** relais de la
liste. Une box particulière peut s'éteindre à tout moment ; la redondance compense.

**Accusé et effacement.** Le relais efface dès que la box destinataire a confirmé la
réception, et au plus tard après un délai de transit fixé (de l'ordre de quelques jours).
Même logique que la remise directe actuelle, avec une limite de durée en plus.

**Relève par les appareils.** Téléphone et PC relèvent **chez la box**, à travers le point
de rendez-vous si la box n'est pas joignable directement. Le canal appareil ↔ box est
chiffré de bout en bout et authentifié par l'identité : le point de rendez-vous ne fait que
passer des octets.

## Joindre une box derrière une box Internet

Chez un particulier : pas d'IP fixe, pas de port ouvert. La box ouvre elle-même une
**connexion sortante** permanente (WebSocket) vers un point de rendez-vous, et reçoit par
elle. Rien à configurer sur la box Internet : c'est ce qui rend l'installation facile.

Un **relais public** (« tout le monde ») doit en revanche être joignable : IPv6 publique ou
port ouvert. Ce mode concernera donc plutôt ceux qui l'acceptent.

## Le réglage du relais : « Ouvert à »

Le mécanisme de relais est **le même** dans les trois cas. Seule change la règle d'**ouverture
d'une boîte** chez moi :

| Ouvert à | Qui peut ouvrir une boîte | Ce qu'il faut en plus |
|---|---|---|
| Moi seul | mes appareils | rien |
| Mes invités | qui a reçu mon code d'invitation (QR) | un jeton vérifié à l'ouverture |
| Tout le monde | n'importe qui | anti-abus : quotas par boîte, limite de débit, coût d'ouverture (preuve de travail), découverte des relais publics |

**Commun aux trois** : un plafond d'espace et de débit réglable. Un proche peut remplir une
carte SD par accident, et n'importe qui peut *écrire* à un de mes proches, donc déposer chez
moi.

## Sauvegarde, perte et vol

Le serveur ne gardant plus de copie, **perdre la box c'est perdre le courrier**. Il faut :
- une **sauvegarde chiffrée** vers un autre appareil de l'utilisateur (son PC, son téléphone),
  chiffrée pour lui seul ;
- un **disque chiffré** sur la box, pour qu'un vol ne livre rien ;
- l'abandon d'un appareil disparu (déjà prévu par la remise directe) pour qu'une box morte
  ne bloque pas les autres.

## Installation : en un geste

- **Raspberry Pi** : une image prête à graver. Un Pi 4 convient (c'est déjà ce qui fait
  tourner un serveur Comet complet) ; un Pi Zero 2 W devrait suffire, **à mesurer**. En dessous
  (ARMv6), Node devient compliqué.
- **Windows** : un mode « box » dans l'application de bureau, qui lance déjà un serveur
  local.
- **Linux** : un script d'installation, avec service systemd.
- **Appairage** : la box affiche un QR code, le téléphone le scanne. La box se met ensuite à
  jour seule (mises à jour signées : fait sous Linux le 08/12/2026, voir « Mise à jour
  automatique signée » ; pas encore sous Windows).

## Ce que ce n'est pas (à dire tel quel)

- **Pas zéro stockage** : un message attend chiffré sur un relais tant que la box est
  éteinte. Ce sont des heures au lieu d'années, mais pas rien.
- **Pas d'anonymat** : le point de passage voit encore *quand* une boîte reçoit, et avec les
  boîtes opaques il ne sait plus *qui*, mais il voit l'adresse IP de la box. Masquer ces
  métadonnées est un autre chantier.
- **Pas de courrier externe sans serveur public** : recevoir de Gmail demande un serveur
  joignable avec une bonne réputation. Le point de rendez-vous reçoit et transmet aussitôt
  à la box, sans garder.

## Étapes proposées

1. **La box comme appareil de remise directe** : un serveur Comet « box » qui s'enregistre
   comme appareil du compte, toujours allumé, et rend la remise directe sûre. Préalable :
   que l'application Android sache relever son historique ailleurs que sur le serveur.
   **Fait le 22/11** — le préalable est levé autrement : les appareils relèvent à travers le
   central, qui relaie à la box (voir « Étape 1 : ce qui est construit »).
2. **Tunnel sortant** box → point de rendez-vous, et relève des appareils à travers lui,
   chiffrée de bout en bout.
   **Fait le 22/11**, avec le réseau local et le stockage externe (voir « Étape 2 : ce qui est
   construit »).
3. **Boîtes à numéro opaque et liste de relais signée** ; dépôt redondant ; accusé et
   effacement. **Livraisons 1, 2 et 3 (web et Android) faites le 22/11, désactivées par
   défaut** (voir « Étape 3 »).
4. **Relais « moi seul » et « mes invités »** ; quotas ; codes d'invitation. **Côté box fait le 23/11,
   désactivé par défaut** (voir « Étape 4 ») ; l'application de l'invité faite le 23/11 sur le web,
   l'app de bureau et Android (« L'appareil de l'invité »). La **sauvegarde chez un proche** faite le
   25/11 sur le web, l'app de bureau et Android (« La sauvegarde chez un proche »).
5. **Installation en un geste** (image Pi, mode box Windows, script Linux, QR) et sauvegarde
   chiffrée. **En partie fait le 22/11** : sauvegarde chiffrée (étape 2), script Linux/Pi en
   une commande et page locale de la box (voir « Installation en une commande »). Restent
   l'image Pi prête à graver, le mode box Windows et le QR.
6. **Relais « tout le monde »**, quand l'anti-abus est prêt.

## Étape 1 : ce qui est construit (22/11/2026)

**Le constat qui a fixé la forme.** Aucun client (web, Android, Windows) n'implémentait encore
la remise directe : le serveur savait oublier un message reçu par tous les appareils, mais
aucun appareil ne s'enregistrait. Une box qui accuse réception aurait donc fait effacer du
courrier que plus personne ne pouvait relire. Décision du 22/11 : **les appareils relèvent
à travers le central**, qui relaie à la box sans rien garder. Aucun client n'a eu à changer
pour lire, et l'option reste sûre par défaut.

| Pièce | Où | Ce qu'elle fait |
|---|---|---|
| Appairage | `server/src/services/box.js`, `routes/box.js`, Paramètres → Confidentialité → Box maison | jeton `cbx_…` montré une fois, seul son hachage est gardé ; il n'ouvre que `GET /api/box/journal` et `POST /api/box/recu` (ni envoi, ni compte, ni clé privée enveloppée) ; la box figure parmi les appareils du compte |
| Programme de la box | `server/box/index.js` (`npm run box`) | sa propre base SQLite ; relit le journal des changements du central en **lignes de table** et les écrit telles quelles (mêmes numéros) ; accuse **après** l'écriture validée |
| Connexion sortante | `/api/box/tunnel` (WebSocket, jeton dans le premier message) | rien à ouvrir chez soi ; reprise automatique ; la box s'arrête si son jeton est refusé |
| Aiguillage | `server/src/routes/mail.js` (en tête) | liste, compteurs et synchronisation servis par la box ; un message précis est servi par le central tant qu'il en a la copie, par la box sinon. La box répond avec **le même code** (`routes/mail.js` sur sa base) : une seule implémentation du courrier |
| Fraîcheur | `demanderALaBox` | chaque demande relayée porte le curseur du journal central ; la box relève jusque-là avant de répondre |
| Oubli (option) | `oublierCeQueLaBoxA` | désactivé par défaut ; activé, le central efface sa copie de ce que la box a confirmé, **seulement** si l'élément n'a pas changé depuis le curseur accusé |
| Box injoignable | en-tête `X-Comet-Box` | le central répond avec ce qu'il garde encore et l'annonce (pastille « boîte incomplète ») ; 503 explicite pour un message que seule la box détient |

**Le piège principal, et sa parade.** Effacer une ligne au central l'inscrit dans le journal
comme une suppression. Relayée telle quelle, la box effacerait sa propre copie : le courrier
disparaîtrait des deux côtés, sans une erreur. Le central note donc ce qu'il oublie **parce
que** la box l'a (`box_oublis`, aussi pour la remise directe) et ne le lui transmet pas. Une
vraie suppression (l'utilisateur jette un message que le central détenait) passe, elle.

**Ce que le central garde toujours** : brouillons et envois programmés (il en a besoin pour
les envoyer), et les messages qui ont des pièces jointes reçues de l'extérieur (leurs fichiers
ne voyagent pas encore jusqu'à la box).

**Limites de l'étape 1, à dire telles quelles :**
- le central voit passer les métadonnées de la boîte quand il relaie (dossier, expéditeur,
  dates), comme il les voit aujourd'hui en les stockant. Le contenu reste chiffré de bout en
  bout et la box ne l'a jamais en clair. Le canal chiffré appareil ↔ box est l'étape 2 ;
- **pas de sauvegarde de la box** : c'est pourquoi l'oubli est désactivé par défaut ;
- avec l'oubli actif, ce que seule la box détient échappe à ce qui travaille sur la base du
  central : export `.mbox` de la conservation, effacement à échéance, réveil des messages
  reportés (le message réapparaît bien à l'heure, sans notification) ;
- une seule box par compte ; un nouveau jeton remplace l'ancienne.

Tests : `server/test/box-maison.test.js` lance une **vraie** box (processus et base à elle)
contre un vrai serveur : relève, oubli, modification chez la box, suppression relayée ou non,
curseurs de synchronisation, box injoignable puis relancée, retrait, et une box qui renvoie
du HTML (servi en fichier, jamais en page).

## Étape 2 : ce qui est construit (22/11/2026)

Trois demandes le même jour : le canal chiffré appareil ↔ box (l'étape 2 prévue),
**le réseau local** (« si l'utilisateur est sur le même réseau que sa box, pas d'énorme
trajet ») et **le stockage externe** (« brancher une clé USB dessus », pour les entreprises
comme pour les particuliers).

### Le canal chiffré de bout en bout

Une seule implémentation, `client/src/noise.js`, sans dépendance, qui tourne dans le
navigateur et dans Node : la box et l'appareil exécutent **le même code**. Elle est vérifiée
contre le vecteur officiel `Noise_XX_25519_AESGCM_SHA256` du projet cacophony
(`server/test/noise.test.js` : hash de poignée de main et messages identiques à l'octet).

**Spécification, pour les autres clients (Android, Windows) :**

| Élément | Valeur |
|---|---|
| Protocole | `Noise_XX_25519_AESGCM_SHA256` (spécification Noise, révision 34) ; l'appareil initie, la box répond |
| Prologue | `comet-box/canal/1` (UTF-8) |
| Message 2 (box) | charge utile JSON `{"v":1,"role":"box"}` |
| Contrôle de l'appareil après le message 2 | la clé statique reçue (`rs`) doit être **égale** à la clé certifiée de la box, sinon abandon |
| Message 3 (appareil) | charge utile JSON `{"identite": <clé Ed25519 SPKI base64>, "sig": <base64>}` ; `sig` = Ed25519 de l'identité du compte sur `comet-box/appareil/1\n<hex du hash h après le message 2>` |
| Contrôle de la box | `identite` égale à l'identité retenue à sa première relève, et signature valide ; sinon fermeture |
| Clé statique de l'appareil | neuve à chaque connexion : c'est l'identité Ed25519 qui authentifie, pas elle |
| Messages applicatifs | JSON UTF-8 `{id, op, …}` → `{id, ok, …}` ; découpés en trames Noise (≤ 65 535 octets) dont le 1ᵉʳ octet chiffré vaut 0 (« la suite arrive ») ou 1 (« dernier ») |
| Certificat de la box | Ed25519 de l'identité sur `comet-box/cle/1\n<userId>\n<clé X25519 base64>`, conservé par le central (`PUT /api/box/certificat`) |
| Code de vérification | SHA-256 de `comet-box/code/1\n` ‖ clé X25519 brute ‖ `\n<identité base64>` ; six blocs de cinq chiffres (mot de 32 bits gros-boutiste modulo 100 000) |

**L'appairage vérifié.** Au démarrage, la box écrit dans son journal un code de vérification
calculé sur SA clé de canal et sur l'identité de son propriétaire TELLE QU'ELLE L'A REÇUE.
L'appareil calcule le même code avec la clé que le central lui annonce et SA propre identité.
Si le central a substitué l'une ou l'autre, les codes diffèrent. Quand l'utilisateur confirme
qu'ils sont identiques, l'appareil signe le certificat de la box ; les autres appareils du
compte le vérifient avec la même identité, sans avoir à recomparer.

**Ce que voit le central** sur `/api/box/canal` : qu'un appareil du compte parle à sa box, à
quels moments, et combien d'octets passent. Plus le contenu, ni les dossiers, ni les
expéditeurs. Le relais en clair de l'étape 1 reste en place pour les appareils qui ne savent
pas encore ouvrir le canal (Android, Windows à ce jour).

**Qui détient quoi.** La box apprend du central quels messages il a effacés parce qu'elle les a
(`oublies` dans le journal, table `box_autorite`) : ceux-là se lisent et se modifient chez
elle. Pour un message que le central garde encore, la box répond 409 « central » et l'appareil
s'adresse au central : deux copies modifiées chacune de son côté finiraient par diverger.

### Le réseau local

La box écoute aussi sur le réseau local (`COMET_BOX_PORT_LOCAL`, 4799 par défaut, `0` pour
couper) et y parle **le même canal Noise** : quelqu'un du réseau sans l'identité du
propriétaire échoue à la poignée de main (et les tentatives par adresse sont freinées).
Après une première connexion par le relais, la box donne ses adresses locales par le canal
chiffré ; l'appareil les retient et, la fois suivante, essaie d'abord d'aller droit à la box.

⚠️ **Un navigateur ne peut pas le faire** : une page en `https://` n'a pas le droit d'ouvrir une
adresse locale non chiffrée (contenu mixte). C'est l'**application de bureau** qui prête son
pont (`desktop/canal-local.cjs`) : le processus principal transporte les trames, déjà
chiffrées par la page, et n'accepte que des adresses privées et le chemin `/canal`. Ce pont
n'atteindra les ordinateurs installés qu'avec la prochaine version de l'application de bureau.
Bonus du réseau local : la box reste joignable à la maison même quand le central est en panne.

### Le stockage externe (clé USB, disque)

`server/box/stockage.js`, piloté depuis Paramètres → Box maison, **par le canal chiffré
seulement** (le central ne voit pas les chemins ni les opérations) :

- **Sauvegarde** : une copie de la base, chiffrée pour le propriétaire (AES-256-GCM, clé
  enveloppée par sa clé publique RSA, comme son courrier). Ni la box ni qui trouve la clé USB
  ne peut l'ouvrir. Une par jour, les 7 dernières gardées.
- **Restauration** : la clé de la sauvegarde est ouverte **sur l'appareil** avec la clé privée
  du propriétaire, puis transmise à la box par le canal chiffré. La base remplacée est gardée à
  côté ; la box redémarre seule.
- **Emplacement des données** : toute la base peut vivre sur le support (plus de place qu'une
  carte SD). Si le support manque au démarrage, la box **refuse de démarrer** plutôt que de
  repartir d'une base vide, qui accuserait réception de courrier dans une base destinée à
  disparaître au prochain branchement.
- Supports proposés : détection automatique (`/media`, `/run/media`, `/mnt` sous Linux,
  lecteurs autres que le système sous Windows, `/Volumes` sous macOS), ou liste imposée par
  `COMET_BOX_VOLUMES` (un partage réseau d'entreprise, un disque monté ailleurs).
- Les clés de la box (canal, secret local) ne quittent jamais la box : une clé USB perdue ne
  permet pas de se faire passer pour elle.

⚠️ Une base **placée** sur une clé USB (et non une sauvegarde) contient les métadonnées de la
boîte en clair : perdre cette clé, c'est livrer qui a écrit et quand. Le contenu reste chiffré
de bout en bout. Chiffrer la base elle-même au repos est un chantier à part.

### La place réservée au courrier (29/11/2026)

Paramètres → Box maison → « Place réservée au courrier » (aucune limite par défaut), par le canal
chiffré (`stockage:limite`, `stockage:espace`) :

- La place se mesure **dans la base** (pages occupées), pas à la taille du fichier : SQLite ne
  rend pas au disque la place d'un message effacé, il la réutilise.
- **Pleine**, la box s'arrête **avant** de demander un lot au central : le central garde les
  nouveaux messages, exactement comme si la box était éteinte. Rien ne se perd ; la relève
  reprend dès que la place revient (limite relevée, messages supprimés).
- **Suppression automatique** (option) : les plus vieux messages, jusqu'à 95 % de la limite,
  parmi ceux dont la box est **seule détentrice** (`box_autorite`). Jamais les archives, les
  brouillons, les envois programmés ni les messages suivis (étoile) ; jamais un message que le
  central garde encore (l'effacer ici seulement ferait diverger les deux).
- Dans le Courrier, l'indicateur « Stockage de la box » rapporte alors le courrier à la place
  réservée, et dit quand la limite est atteinte.

### Deux pièges trouvés en route

- **Un nonce réutilisé.** Deux requêtes chiffrées en même temps prenaient le même numéro avant
  que le compteur n'avance ; la box rejetait la seconde trame et fermait le canal. Dans un
  protocole, réutiliser un nonce AES-GCM est grave. Le nonce est désormais réservé avant toute
  attente, et les trames partent dans l'ordre.
- **Une restauration annulée en silence.** Le journal SQLite (`-wal`) de l'ancienne base restait
  à côté de la base restaurée, et SQLite le rejouait par-dessus. Il part maintenant avec elle.

### Ce qui reste (et n'est pas fait)

- **Android** : implémenté le 22/11 (comet-mail-android, PR #11) — même protocole, vérifié
  contre le même vecteur officiel, et testé contre la VRAIE box (relais et Wi-Fi). Pas encore
  essayé sur un téléphone.
- **Windows (comet-entreprise)** n'ouvrait pas le canal (il lisait par le relais en clair de
  l'étape 1) ; cette application est retirée depuis le 29/11 (un seul client, voir
  `plan-client-unique.md`), l'app de bureau Crymios ouvre le canal.
- Le pont réseau local de l'app de bureau a été essayé dans le vrai Electron le 22/11 (page de
  production, vraie box) ; il part avec la version 1.0.4 de l'application.
- Le code de vérification s'affiche dans le journal de la box, à la fin de l'installation et sur
  la page de la box (voir « Installation en une commande ») ; reste un QR, avec l'installation en
  un geste (étape 5).

Tests : `noise.test.js` (vecteur officiel), `box-canal.test.js` (vraie box contre vrai central :
code, certificat, relais, 409 « central », requêtes simultanées, intrus, fausse box, réseau
local, sauvegarde illisible, restauration, déplacement, support débranché),
`bureau-canal-local.test.js` (pont de l'app de bureau).

## Installation en une commande (22/11/2026)

Avant, installer une box demandait de cloner le dépôt et de lancer `npm` à la main. Désormais,
Comet (Paramètres → Confidentialité → Box maison) affiche, avec le jeton :

    curl -fsSL https://<serveur>/api/box/installer.sh | sudo bash -s -- cbx_…

- **`GET /api/box/installer.sh`** (public, sans secret) sert `deploy/installer-box.sh` avec
  l'adresse du serveur déjà remplie (tirée de `COMET_BASE_URL`, sinon de la requête et
  seulement si elle a la forme d'une adresse simple : elle est écrite dans un script shell).
- **`GET /api/box/paquet`** (jeton de box exigé) remet le code de la box en `.tar.gz` à la
  **version exacte du serveur** : la box parle toujours le protocole de son central, et le code
  du dépôt ne devient pas public. Le paquet ne contient que ce que la box exécute (pas de
  `.env`, de `data/`, de tests ni de `node_modules`).
- Le script installe Node si besoin, crée l'utilisateur système `comet-box`, fait `npm ci` sur
  la box, écrit `/etc/comet-box/box.env` (lisible par root seul : il contient le jeton) et un
  service systemd durci (`ProtectSystem=strict`, écriture limitée aux données et aux supports
  amovibles, pas de relance en boucle sur un jeton refusé), puis affiche le code de
  vérification. Relancé, il **met la box à jour** ; `--desinstaller` retire tout sauf les
  données (le courrier peut n'exister que là).
- Il pose aussi la **mise à jour automatique signée** (08/12/2026) : la clé publique de
  publication dans `/etc/comet-box/cle-maj.pem`, et le minuteur `comet-box-maj.timer` qui,
  environ une fois par heure, n'installe une nouvelle version que si la construction du dépôt
  l'a signée. Détail et limites dans `docs/mises-a-jour-signees.md` ; `--sans-maj-auto` la
  désactive.
- **Page de la box** : `http://<nom>.local:4799/` (même port que le canal du réseau local)
  affiche le code de vérification, l'état de la connexion, l'emplacement des données et la
  version. Rien de confidentiel : le code se calcule à partir de clés publiques.

Éprouvé le 22/11 dans une vraie Ubuntu avec systemd (WSL) contre un serveur d'essai :
installation, code identique à celui de l'appareil, page affichée, mise à jour sans jeton,
désinstallation.

**Éprouvé sur un vrai Raspberry Pi le 29/11/2026** (Debian 13 « trixie », arm64, sans Node au
départ), contre le serveur de production et un vrai compte, avec la commande affichée par
l'application :

- le script a installé **Node 24** (NodeSource) lui-même, créé l'utilisateur, téléchargé le
  paquet à la version du serveur et démarré le service, actif au démarrage, sans relance ;
- la page de la box répond par son adresse IP et par `<nom>.local:4799` ;
- la box a **rattrapé tout l'historique** du compte (son curseur égale la fin du journal du
  central) et relève un nouveau message **en moins de 10 s** (le central la prévient par le
  tunnel) ;
- l'application web affiche « Canal chiffré : à travers le serveur » et lit l'espace de la box
  (courrier stocké, place libre) **par le canal chiffré** : la chaîne appareil → central → box est
  complète.

Pour suivre une box sans accès root à la machine : côté central, la table `boxes` (`curseur`,
`vu_a`) comparée au plus grand `seq` de `mail_changes` dit si elle est à jour et quand elle est
passée. Restent à éprouver sur une vraie box : la liaison directe par le réseau local depuis
l'app de bureau, la sauvegarde quotidienne sur un support branché, et l'effacement de la copie
du serveur (désactivé tant que la box n'a pas de sauvegarde).

## Étape 3 : boîtes opaques (livraisons 1 à 3, 22/11/2026 — désactivées par défaut)

**Décision du 22/11** : construire l'étape 3 selon la conception de la recherche
ECLIPSE-16 (PR de recherche #34), tester sur le vrai serveur, mais **derrière une option
désactivée** : rien ne change en production tant qu'elle n'est pas activée, et la contre-
expertise demandée par la recherche peut se faire sur du vrai code.

Découpage : **L1** le dépôt opaque et le descripteur signé (fait) ; **L2** le câblage — la box
héberge ses boîtes, en crée une par correspondant, l'expéditeur scelle pour la box et dépose chez
elle et chez le central en secours (fait) ; **L3** les clients — porter le descripteur dans les
messages chiffrés et s'en servir à l'envoi (web et Android faits).

**L1 — ce qui existe** (`server/src/services/depot.js`, `routes/depot.js`, `client/src/depot.js`),
actif seulement avec `COMET_DEPOT_OPAQUE=1` :

| Route (`/api/depot/v1`) | Droit (en-tête `Authorization`) | Effet |
|---|---|---|
| `POST /boites` | session ou jeton de box (anti-abus) | crée une boîte : numéro de 32 octets et EMPREINTES des quatre droits, tirés sur l'appareil |
| `POST /boites/:b/objets` | `Depot <secret>` | dépose un objet chiffré (1 Mio au plus) ; idempotent ; même numéro, autre contenu : refusé |
| `GET /boites/:b/objets` | `Lecture <secret>` | lit, avec un curseur propre à la boîte |
| `DELETE /boites/:b/objets/:o` | `Suppression <secret>` | efface ; une **tombe** empêche un rejeu de ressusciter l'objet |
| `POST /boites/:b/rotation` | `Gestion <secret>` | remplace d'un bloc les quatre droits (fuite, appareil perdu) |
| `DELETE /boites/:b` | `Gestion <secret>` | ferme la boîte |

Le serveur ne garde que les empreintes des droits : il ne peut ni s'en servir, ni les livrer
s'il est compromis. Une boîte inconnue et un droit faux répondent exactement pareil. Les objets
s'effacent au bout de 30 jours ; leurs tombes durent 30 jours de plus.

Le **descripteur** dit à UN correspondant où déposer : jusqu'à quatre boîtes (la box, le central
en secours…) avec leur droit de dépôt. Il est signé par l'identité Ed25519 du destinataire, nomme
le correspondant à qui il est destiné, et expire. L'expéditeur le vérifie avec l'identité qu'IL
connaît du destinataire : un central ou un relais ne peut pas détourner le courrier vers lui.

**Limites, telles que la recherche les a établies** (contre-exemples B11, B19–B21, B24) :
- **pas d'anonymat** : l'hébergeur voit l'adresse IP, les heures et les tailles ; des hébergeurs
  complices peuvent recouper un même numéro ; les heures de dépôt suffisent à relier les messages
  dans un scénario simple ;
- **pas de garantie contre l'omission** : un hébergeur hostile peut ne pas rendre un objet ;
- la **création** au central est authentifiée, donc reliée au compte à ce moment-là ;
- une **rotation** coupe un expéditeur qui n'a pas encore reçu le nouveau descripteur (B21) ;
  chez Comet, son dépôt refusé repart par le serveur : il arrive, mais sans la boîte opaque ;
- pas de protection contre la **restauration** complète d'un hébergeur hostile.

### L2 — le câblage box ↔ expéditeur (22/11/2026)

```
appareil de Léa ──canal Noise──▶ box de Léa : « prépare des boîtes pour marc@… »
                                   ├─ boîte A, chez la box (jointe par le relais du central)
                                   └─ boîte B, au central (secours), par empreintes seulement
appareil de Léa : signe le descripteur { pour: marc, cle: clé de la box, dépôts: A, B }
        ── voyage chiffré de bout en bout jusqu'à Marc (L3) ──
appareil de Marc : vérifie (identité de Léa qu'IL connaît), scelle l'enveloppe pour la box,
                   dépose en A et en B
box : ouvre, écrit UNE fois, efface A et B (B à travers le central, sans son jeton)
```

- **Préparer** (`depot:preparer`, opération du canal chiffré) : la box tire les numéros et les
  droits, garde les droits de lecture, de suppression et de gestion, et rend à l'appareil ce
  qu'il signera. Une seule paire par correspondant : redemander rend la même.
- **Relais de la box** : `POST /api/box/relais/<numéro>/depot/v1/boites/:b/objets`. Le
  numéro (16 octets aléatoires) désigne la box sans nommer le compte ; le central passe le
  dépôt au tunnel et rend la réponse de la box, sans garder l'objet ni le droit. Box éteinte :
  503, et le secours B suffit.
- **Scellement** : HPKE (RFC 9180, suite de l'annexe A.1 : X25519, HKDF-SHA256, AES-128-GCM),
  pour la clé X25519 de la box — celle du canal, certifiée par l'identité de Léa et désormais
  **dans le descripteur signé**. Contexte `comet-depot/objet/1`, données associées
  `<boîte>\n<objet>` : recopié dans une autre boîte ou sous un autre numéro, le scellé ne
  s'ouvre plus. `client/src/hpke.js`, vérifié contre le vecteur officiel
  (`server/test/hpke.test.js`). L'enveloppe a la forme d'une livraison fédérée
  (`server/src/federation/PROTOCOLE.md`) ; le contenu du message reste chiffré de bout en bout
  pour Léa, la box n'en lit que l'enveloppe.
- **Le droit dit qui écrit** : la boîte A n'a été donnée qu'à Marc. Une enveloppe qui s'y dit
  d'un autre est écartée (droit fuité ou recopié).
- **Écrire, puis effacer** : la box écrit le message dans sa base, et seulement ensuite efface
  l'objet. Les deux copies portent le même numéro de message : la seconde est sans effet. Les
  numéros que la box donne elle-même partent de 2^50, loin de ceux du central qu'elle recopie
  ; un correspondant connu d'abord par dépôt reprend son numéro du central quand celui-ci le
  transmet, et ses messages le suivent.
- Les appareils connectés l'apprennent par un signal du tunnel (« du nouveau », sans plus).

**Ce que le central voit encore à l'étape L2** (à dire tel quel) :
- la **création** de la boîte de secours se fait avec le jeton de la box : à ce moment-là, le
  central relie cette boîte au compte ;
- le **relais** de la box mène au compte : le central voit qu'on dépose pour cette box, quand,
  combien d'octets, et depuis quelle adresse IP. Il ne garde pas l'objet, mais il voit passer ;
- l'**expéditeur** dont le compte est sur le central y garde sa copie « envoyés » : qui il
  écrit, et quand. Le dépôt opaque enlève le message du **stockage du destinataire** au
  central ; il ne cache pas le dossier « envoyés » de l'expéditeur.

### L3 — l'application web (22/11/2026)

`client/src/depot-app.js`, branché dans la rédaction (`Compose.jsx`), la file d'envoi
(`outbox.js`) et la lecture (`Mail.jsx`) :

1. **Émettre.** Léa a une box et écrit à **une** personne : son appareil demande la paire de
   boîtes à la box, signe le descripteur, et le glisse **dans le contenu chiffré et signé** du
   message. Le serveur ne le voit pas passer. Un descripteur émis resservit tant qu'il lui reste
   plus de 30 jours et que la clé de la box n'a pas changé. Jamais dans un message de groupe :
   un droit d'écrire ne se montre pas aux autres lecteurs.
2. **Retenir.** En lisant ce message, l'appareil de Marc garde le descripteur **seulement** si
   la signature d'auteur est confirmée (niveau « signé ») et si le descripteur est signé par
   la **même** identité, pour **son** adresse. Le plus récent gagne.
3. **Déposer.** Quand Marc écrit ensuite à Léa, juste avant de parler au serveur, l'appareil
   scelle et dépose (box d'abord, secours ensuite), puis annonce au serveur `deposes: [Léa]`.
   Le serveur garde la copie « envoyés » de Marc et **ne crée rien pour Léa** : ni boîte, ni
   clé de message, ni notification. Il n'accepte cette annonce qu'avec le drapeau, pour un envoi
   immédiat, et pour un compte d'ici **qui a une box** ; sinon il l'ignore et remet comme avant.
   Un imprévu dans le dépôt ne bloque jamais l'envoi : le message part alors par le serveur.

Seulement pour un envoi immédiat, sans autodestruction, adresse d'envoi particulière ni fichier
volumineux (au-delà de 50 Mo, transmis en clair par torrent, il ne passe jamais par un dépôt).
Une **réponse** garde son fil : l'enveloppe porte le numéro du
message d'origine sur le central, que la box a recopié tel quel ; la box le cherche **dans la
boîte de Léa** (relevant d'abord le central s'il vient d'être écrit), jamais ailleurs.

**Box retirée ou remplacée** : son relais répond **410** (fermé). L'appareil de l'expéditeur
s'arrête là, sans rien déposer au secours (personne ne viendrait l'y chercher), oublie le
descripteur, et le message part par le serveur. Une box seulement **éteinte** répond 503 : le
secours suffit, la box le reprendra.

### L3 — l'application Android (22/11/2026)

Les mêmes trois gestes, dans le dépôt de l'application Android (`Hpke.kt`, `DepotOpaque.kt`,
branchés dans `Modele.kt`) : même format, même HPKE, mêmes règles (message à une personne,
rétention seulement d'un auteur confirmé, relais fermé = 410). Deux points de raccord vérifiés :
HPKE contre le vecteur officiel de la RFC 9180, et le descripteur signé **octet pour octet**
contre un vecteur produit par `client/src/depot.js` (le texte canonique y est écrit à la main :
la bibliothèque JSON d'Android échappe « / », ce qui changerait le texte signé). Un test de bout
en bout fait parler le code Kotlin, dans les deux rôles, à la vraie box JavaScript.

### Compléments du 22/11/2026 : règles de tri et pièces jointes

- **Règles de tri.** Elles vivent au central, qui ne voit pas passer un message déposé. Le
  journal envoie donc à la box, à chaque relève, un instantané des règles et des catégories du
  compte (quelques lignes ; un instantané complet porte aussi les suppressions, avec les mêmes
  numéros, pour que « cat:<n> » désigne la même catégorie des deux côtés). La box applique les
  règles au message qu'elle vient d'écrire, sur l'expéditeur seulement : l'objet d'un message
  chiffré n'existe pas plus pour elle que pour le central. Une règle modifiée s'applique au
  courrier déposé après la relève suivante.
- **Pièces jointes.** Elles ne voyagent pas dans le dépôt : chiffrées de bout en bout, elles
  passent par le secours du serveur pour chaque destinataire servi par dépôt (comme pour un
  destinataire hors ligne), et s'en effacent une fois récupérées. Le serveur garde donc une
  pièce jointe chiffrée jusqu'à ce qu'elle soit téléchargée ; le message, lui, n'y est pas.

Tests : `server/test/box-depot-app.test.js` (une règle range un message déposé dans une
catégorie, étoilé, sans rien au central ; une pièce jointe d'un message déposé se récupère au
secours, une seule fois). Contre-épreuve : sans recopie des règles ou sans leur application
par la box, le test de tri échoue.

### Renouveler le droit d'un correspondant (22/11/2026)

Un droit de dépôt peut fuiter (téléphone perdu, correspondant indélicat). Dans les réglages de
la box, la liste « Dépôt direct chez la box » montre qui a un droit ; « Renouveler » remplace
d'un bloc les quatre droits de ses deux boîtes (mêmes numéros de boîte). Ordre : la box intègre
ce qui attend, pose les nouveaux droits de secours **en cours**, fait tourner le central, puis
fait tourner sa boîte et adopte les nouveaux droits d'une seule écriture ; une coupure entre les
deux se rattrape à la relève suivante. Seule une preuve tranche : les droits en cours ouvrent la
boîte → adoptés ; ils ne l'ouvrent pas mais les anciens l'ouvrent → abandonnés ; sinon (central
en panne, 502 d'un mandataire qui n'a pas attendu la réponse) → gardés en attente. Les jeter sur
une simple panne rendrait la boîte de secours illisible pour toujours, si le central avait en fait
tourné. Tant qu'une rotation attend, un nouveau renouvellement est refusé (il écraserait les seuls
droits qui ouvrent peut-être la boîte), et la relève ne tranche pas pendant qu'un renouvellement
attend le central.

L'ancien droit ne vaut plus rien : l'expéditeur qui s'en sert reçoit « introuvable » des deux
relais, oublie le descripteur, et son message part par le serveur — **rien ne se perd**. Le
nouveau descripteur part dans le prochain message que le propriétaire lui écrit.

Tests : `server/test/box-depot-app.test.js` (mêmes boîtes, droits neufs ; ancien droit refusé
aux deux relais ; oubli et remise par le serveur ; nouveau droit retenu puis dépôt réussi).
Contre-épreuve : sans rotation au central, sans rotation locale, ou sans oubli sur refus, le
test échoue. Reprise : un central qui tourne la boîte puis répond 502, et reste injoignable ;
rien n'est tranché pendant la panne, un second renouvellement est refusé, puis la relève adopte
et la box relit sa boîte de secours avec les droits neufs. Contre-épreuve : l'ancien code écrase
la rotation en attente. Pas couvert par un test : la course entre la relève et un renouvellement
en vol (réglée par un verrou par correspondant).

**Android** : l'oubli d'un descripteur refusé est fait (comet-mail-android#13), les pièces
jointes chiffrées aussi, en envoi et en réception (comet-mail-android#14). **Pas encore** : un
essai sur un téléphone.

Tests de L3 : `server/test/box-depot-app.test.js` — une vraie box, le vrai code de
l'application (seul l'accès au canal, qui demande un navigateur, est remplacé par un vrai canal
Noise) et le vrai chiffrement de bout en bout : émission puis réemploi, rétention refusée
(non confirmé, autre identité, autre destinataire), dépôt d'une réponse déchiffrée par Léa dans
le bon fil, aucune copie au serveur pour Léa, fil étranger refusé, annonce ignorée pour un
compte sans box, box retirée (410). Contre-épreuve : retenir sans signature confirmée, garder
la copie serveur, accepter l'annonce sans box, ou ignorer le 410 fait échouer un test.
`depot-desactive.test.js` vérifie que, sans le drapeau, l'annonce est ignorée.

Tests de L2 : `server/test/box-depot.test.js` — une vraie box contre un vrai central, le vrai code de
l'appareil : préparation, signature, dépôt aux deux relais, une seule copie, rien au central,
ce que voit un relais (aucune adresse, aucune clé), rejeu, usurpation, objet illisible, droit
faux, box éteinte puis rallumée, renumérotation. Contre-épreuve : retirer le contrôle
d'usurpation, le dédoublonnage, la renumérotation, ou effacer avant d'écrire fait échouer au
moins un test.

Tests de L1 : `server/test/depot-opaque.test.js` (vrai Express et vrai code de l'appareil : création,
empreintes seules, séparation des droits, non-énumération, isolation, rejeu, rotation,
fermeture, quotas, échéance ; descripteur : relais détourné, mauvais destinataire, mauvaise
identité, échéance) et `depot-desactive.test.js` (sans l'option, aucune route).

## Étape 4 : le relais « mes invités » (23/11/2026 — désactivé par défaut)

Côté **box et central** seulement. Comme l'étape 3, rien n'existe sans `COMET_DEPOT_OPAQUE=1`.
Code : `server/box/invites.js` ; câblage dans `server/box/index.js` (tunnel et canal) et
`server/src/routes/depot.js` (relais du central).

**Le réglage.** « Ouvert à » vaut `moi` par défaut : le relais de la box ne reçoit que des dépôts
dans les boîtes qu'elle a ouvertes pour son propriétaire, rien d'autre. À `invites`, un proche qui
a reçu un **code d'invitation** ouvre chez la box ses propres boîtes opaques (une par
correspondant, comme la box le fait pour son propriétaire), puis les relève, les vide, en fait
tourner les droits et les ferme. Les objets y sont scellés pour la clé **de l'invité** : la box
les garde sans pouvoir les lire.

**Le relais du central** accepte désormais les mêmes routes que le dépôt du central, sous
`/api/box/relais/<n>/depot/v1` : `POST /boites` (en-tête `Invitation <code>`), dépôt, lecture,
effacement, rotation, fermeture. Il ne tranche rien : il fait passer la demande dans le tunnel et
rend la réponse de la box. Relais inconnu : 410 ; box éteinte : 503.

**Ce que le propriétaire fait, par le canal chiffré :**

| Opération | Effet |
|---|---|
| `relais:etat` | le réglage et la liste des invitations (nom, espace utilisé, boîtes, échéance) — jamais le code |
| `relais:ouvrir` `{ ouvertA: 'moi' \| 'invites' }` | change le réglage |
| `invitation:creer` `{ nom, quota, boitesMax, joursValidite }` | rend `{ reference, invitation: { v: 1, relais, code } }` ; le code n'est rendu **qu'une fois** |
| `invitation:retirer` `{ reference }` | le code ne vaut plus, les boîtes de l'invitation sont fermées et leurs objets effacés |

(`reference` et non `id` : la réponse du canal porte déjà l'`id` de la requête, qu'un champ du
même nom écrasait — la réponse ne retrouvait plus sa demande.)

**Garde-fous, par invitation :** le code n'est gardé que sous forme d'empreinte SHA-256 ; un
plafond d'espace partagé entre toutes ses boîtes (200 Mo par défaut) ; un nombre de boîtes (100
par défaut) et la limite quotidienne de création du dépôt ; un débit (120 demandes par minute,
`COMET_BOX_INVITES_DEBIT`) ; une échéance facultative, au-delà de laquelle le code n'ouvre plus de
**nouvelle** boîte ; une lecture relayée rend au plus 10 objets (la réponse traverse le tunnel,
plafonné à 16 Mio). Quotas et débit ne répondent **qu'à qui détient déjà un droit** sur la boîte :
un tiers n'obtient que le 404 uniforme (BOX-04, BOX-09). Un redépôt identique passe même
invitation pleine : il ne prend aucune place.

**Fermer la porte.** Repasser à `moi` refuse les nouvelles boîtes et les nouveaux dépôts des
invités (leurs expéditeurs repartent par le secours du serveur) mais les laisse relever et vider
ce qui attend. Seul le retrait d'une invitation efface.

**Ce que la box voit d'un invité** : des numéros de boîte, des objets chiffrés, leurs tailles et
leurs heures — et **quelles boîtes relèvent de quelle invitation**, donc combien de correspondants
l'invité a et quand ils lui écrivent. C'est un proche choisi, pas un relais anonyme ; à dire tel
quel dans l'application. Le central, lui, voit passer les droits dans les en-têtes (comme pour le
dépôt de l'étape 3) et relie le relais au compte qui a la box.

**Tests** : `box-invites.test.js` (le module sur une base : réglage, code faux indiscernable,
empreinte seule, boîtes du propriétaire hors de portée, espace partagé, nombre de boîtes, débit,
échéance, lecture plafonnée, retour à « moi seul », retrait) et `box-invites-relais.test.js` (une
vraie box derrière un vrai central : invitation par le canal, boîte ouverte, dépôt, relève et
effacement à travers le relais, rien gardé au central, 410, 503). Contre-épreuve : chacun des neuf
garde-fous retiré fait échouer au moins un test ; l'ancien relais du central (dépôt seul) fait
échouer l'essai de bout en bout.

### L'appareil de l'invité (23/11/2026, web et app de bureau)

Code : `client/src/invite.js` (le cœur, sans stockage ni interface, testé sous Node contre une vraie
box), `client/src/invite-app.js` (ce que le navigateur garde et quand il agit),
`components/RecevoirChezUnProche.jsx` (Paramètres → Confidentialité → Box maison, quand on n'a pas de
box) et `modules/ChezUnProche.jsx` (Courrier → « Reçus chez un proche »).

1. **Accepter.** L'appareil décode l'invitation, tire SA paire X25519 (HPKE), puis **essaie** le code :
   il ouvre une boîte chez la box et la referme aussitôt. Un code faux, retiré ou échu, une box fermée
   aux invités : le même 404, que l'interface traduit en une phrase. Le carnet (clé, code, droits de
   chaque boîte) reste dans le stockage local de cet appareil.
2. **Donner un droit.** En écrivant à UNE personne (comme à l'étape 3), l'appareil ouvre pour elle une
   boîte chez la box du proche (en-tête `Invitation`) et une de secours au central (session exigée,
   anti-abus), puis signe un descripteur qui porte **la clé de cet appareil**. Si le central refuse la
   boîte de secours, celle de la box est refermée : rien à moitié. Une ouverture à la fois par
   correspondant.
3. **Relever.** Chaque minute tant que l'application est ouverte (et au retour au premier plan) :
   lecture de chaque boîte (10 objets au plus par lecture relayée), ouverture HPKE, vérification de
   l'enveloppe **comme la box le fait** (le droit de dépôt dit qui écrit ; destinataire, clé et
   contenu présents), rangement dans IndexedDB, **puis seulement** effacement. Si ranger échoue, rien
   n'est effacé. Les deux copies d'un message (box et secours) n'en font qu'une, par son identifiant.
   Une enveloppe qui ment est écartée et effacée. Box éteinte : le secours est relevé quand même, et
   l'interface dit que la box ne répond pas.
4. **Le serveur ne garde plus de seconde copie** — à une condition. `deposes` n'était honoré que pour
   un destinataire qui a une box : un invité recevait donc tout en double (au serveur et chez le
   proche), vu sur le banc. L'appareil se signale désormais au serveur (`POST /api/depot/v1/invite`,
   au plus toutes les 6 heures, à chaque relève) ; muet **plus de 7 jours** (appareil perdu, données
   effacées), le serveur recommence à garder une copie : rien ne tombe dans des boîtes que personne
   ne relève plus. Le central apprend que ce compte reçoit chez un proche et quand son appareil
   relève — rien sur le proche, ses boîtes ni ses correspondants.
5. **Partir.** Relever ce qui attend, dire au serveur de garder de nouveau une copie, PUIS fermer
   chaque boîte : un message déposé entre les deux existe au serveur, jamais dans une boîte effacée.
   Les correspondants trouvent des boîtes fermées (404) et repartent par le serveur.

**Limites, à dire telles quelles** (l'interface les dit) : un seul appareil reçoit, celui qui a
accepté l'invitation ; ces messages ne sont que sur lui (effacer les données du navigateur les
efface) et n'apparaissent pas sur les autres appareils du compte. La box du proche voit combien de
correspondants l'invité a et quand ils lui écrivent. Pas encore : rotation des droits d'un
correspondant côté invité, réponse rattachée au fil d'origine, pair-à-pair pour les pièces jointes
(seule la copie de secours chiffrée du serveur est proposée).

**Tests** : `server/test/box-invite-appareil.test.js` (8 essais, vraie box derrière un vrai central :
essai refusé tant que la box est fermée aux invités, boîtes ouvertes et descripteur à la clé de
l'appareil, rien à moitié si le central refuse, dépôt puis relève une seule fois et effacement des
deux côtés, rangement en échec sans effacement, enveloppe menteuse écartée, seconde copie du serveur
selon le signal de l'appareil et son silence de 7 jours, box éteinte, départ). Vérifié aussi dans un
navigateur sur un banc local : Sophie accepte l'invitation de Léa, écrit à Marc, Marc répond, la
réponse arrive dans « Reçus chez un proche » et plus dans la boîte du serveur ; une invitation dont la
box a disparu est signalée, et « Ne plus recevoir chez ce proche » la retire.

**Android (23/11/2026, comet-mail-android#15, fusionné, non publié).** Même parcours, en Kotlin :
`Invite.kt` (le cœur, transport injectable), `ChezUnProche.kt` (carnet scellé par le magasin de clés
comme la session ; messages dans les fichiers privés de l'application), dossier « Reçus chez un
proche » sous Réception, section dans Confidentialité. Le texte d'invitation est vérifié octet pour
octet contre celui du web (`InviteTest`), et `ServeurReelInviteTest` passe contre une vraie box
(`outils/banc-box.mjs`). Vérifié aussi sur un émulateur isolé contre un banc local, avec Marc sur le
web : invitation acceptée sur Android, droit signé par Android retenu par le web, réponse relevée,
déchiffrée et signée, aucune copie au serveur. Relève : chaque minute application ouverte, et
**toutes les 5 minutes application fermée** quand les notifications sont actives (le service de
courrier, déjà en marche pour elles, s'en charge ; ajouté le 23/11). L'annonce respecte le niveau de
notification choisi (nombre, expéditeur, objet déchiffré sur le téléphone) et ouvre le dossier.
Notifications coupées, la relève attend l'ouverture de l'application ; le serveur recommence à
garder une copie après 7 jours de silence, rien ne se perd.

**Invitation par QR code sur Android (24/11/2026, comet-mail-android#18, fusionné, non publié).** Le
bouton « Lire le QR code de l'invitation » ouvre un lecteur **intégré à l'application** : le QR porte
le code qui ouvre des boîtes chez la box du proche, et l'appareil photo du système ou un service de
reconnaissance d'images pourrait le garder ou l'envoyer ailleurs. Chaque image est lue en mémoire
puis oubliée ; l'invitation lue remplit le champ, l'accepter reste un geste explicite. Décodeur
ZXing seul (Java pur, sans réseau ni service Google), image par Camera2, l'API du système ; caméra
rendue dès que l'application passe en arrière-plan ou que la fenêtre se ferme. Testé contre un QR
dessiné par ce dépôt-ci (`qrcode-generator`, mêmes réglages que l'écran du propriétaire), y compris
dans une image de caméra simulée. **Pas encore vérifié** : une lecture face à un vrai écran, sur
téléphone (la caméra d'image de l'émulateur décale l'image et ne la montre jamais entière).

**Écran du propriétaire sur Android (24/11/2026, comet-mail-android#19, fusionné, non publié).**
Réglages → Box maison → « Ouvrir la box à des proches », affiché seulement quand le téléphone est
relié à SA box (Wi-Fi local ou relais) et muet si la box ne connaît pas les invitations. Même contrat
que le web : « moi seul / mes invités » (confirmation avant d'ouvrir), invitation nommée valable
7 jours, 30 jours ou sans échéance (200 Mo), montrée **une seule fois** en QR code (correction M,
marge 2, noir sur blanc quel que soit le thème) et en texte, copie marquée **sensible** (Android la
masque dans l'aperçu du presse-papiers), liste avec espace, boîtes et échéance, retrait confirmé.
L'invitation n'est jamais enregistrée sur le téléphone. Un refus de la box (« Donnez un nom… ») est
affiché tel quel, plus comme « impossible de joindre le serveur ». Vérifié contre la vraie box du
banc (un invité accepte l'invitation créée, elle ne vaut plus une fois retirée) et à l'écran sur
l'émulateur (box simulée : le banc n'a pas d'identité que l'application sache ouvrir) ; le QR capturé
à l'écran se relit exactement. **Pas encore vérifié** : un vrai téléphone relié à une vraie box.
L'application de bureau affiche la page web : l'écran du propriétaire y est depuis le 23/11.

### La sauvegarde chez un proche (25/11/2026, web, app de bureau et box)

Décision du 22/11 : qui n'a qu'un téléphone garde sa sauvegarde **chez un proche**, chiffrée pour lui
seul. Jusqu'ici, ce qu'un invité relevait n'existait plus que sur son appareil : perdu, le courrier
l'était aussi. Désormais :

1. **Une boîte « à garder » chez la box du proche.** À l'acceptation de l'invitation (puis à chaque
   relève tant que ce n'est pas fait), l'appareil ouvre une boîte de plus avec `garde: true`
   (`server/box/invites.js`). Elle diffère d'une boîte de transit sur trois points : ses objets
   **n'expirent pas** (les autres partent au bout de 30 jours), elle peut occuper **tout l'espace de
   l'invitation** (pas seulement 50 Mo), et il n'y en a **qu'une** par invitation (409 pour une
   seconde). Elle compte dans le plafond commun de l'invitation. La réponse porte `garde: true` : une
   box plus ancienne ignorerait la demande et ouvrirait une boîte de transit, que l'appareil referme
   plutôt que d'y croire sa sauvegarde à l'abri (l'interface dit alors que la box doit se mettre à jour).
2. **Une copie de chaque message gardé**, déposée après la relève (40 au plus par passage, le débit
   de l'invitation étant compté). Chiffrée par une clé de sauvegarde tirée par l'appareil et rangée
   dans le carnet ; format décrit en tête de la section « Sauvegarde » de `client/src/invite.js`
   (HKDF → numéro d'objet par HMAC de l'identifiant du message, iv synthétique, AES-256-GCM avec la
   boîte et le numéro en données associées). Le même message redonne le même objet : un nouvel essai
   ne double rien. Supprimer un message sur l'appareil le retire aussi de la sauvegarde. Un message
   de plus de 1 Mio n'est pas sauvegardé (limite d'un objet de dépôt), et l'interface le compte.
3. **Le carnet scellé confié au central.** Sans le carnet (code, clé de l'appareil, droits des
   boîtes, clé de sauvegarde), une sauvegarde est inutilisable. Il est scellé pour la **clé du
   compte** (RSA-OAEP, comme une entrée du coffre) et gardé par le central
   (`PUT /api/depot/v1/invite/carnet`, table `depot_invites_carnets`, 512 Kio au plus). Le serveur ne
   lit ni le code, ni les clés, ni les droits ; il ne garde aucun courrier.
4. **Reprendre sur un autre appareil.** Un appareil sans carnet dont le compte en a un au central
   propose « Reprendre sur cet appareil » : il rouvre le carnet avec la clé privée du compte, le
   réclame (`reprendre: true`), relit toute la sauvegarde (en patientant sur un 429), puis relève.
   Même clé, mêmes boîtes : les correspondants n'ont rien à refaire.
5. **Un seul appareil reçoit.** Le central garde le numéro de l'appareil qui détient le carnet. À
   chaque relève, un appareil vérifie qu'il est toujours celui-là (`?entete=1`) ; sinon il cesse de
   recevoir, sans rien fermer, et l'écran le dit. Toute écriture d'un appareil remplacé est refusée
   (409). L'ancien appareil peut encore relever une fois avant de s'en apercevoir : ce qu'il relève
   part dans la même sauvegarde, et le nouvel appareil relit ce qui y arrive pendant l'heure qui suit
   la reprise.
6. **Partir** ferme la sauvegarde avec les autres boîtes et oublie le carnet au central.

**Ce que chacun voit, à dire tel quel** : la box du proche sait **laquelle** de vos boîtes est la
sauvegarde et **ce qu'elle pèse** (le propriétaire le voit dans sa liste d'invitations) ; elle ne lit
rien. Le central garde un carnet qu'il ne lit pas, apprend quand il change et quel numéro d'appareil le
détient. Retirer l'invitation efface la sauvegarde (l'écran du propriétaire le dit avant de retirer).
Le central pourrait rendre une **ancienne** version du carnet (correspondants ajoutés depuis absents) :
la reprise retrouverait alors moins de boîtes, sans rien exposer.

**Limites** : l'état « lu » n'est pas sauvegardé (les messages relus après une reprise arrivent lus) ;
un seul appareil reçoit à la fois ; un proche qui perd sa box perd la sauvegarde (elle est chez lui,
pas répliquée ailleurs).

**Android** (comet-mail-android#20, 25/11) : même format, à l'octet près, dans les deux sens. Les
vecteurs sont produits par les vraies fonctions de `client/src/invite.js`
(`outils/vecteurs-sauvegarde.mjs` côté Android) : le téléphone les rouvre et rescelle le même clair en
octets identiques ; `outils/verifier-sauvegarde-android.mjs` fait rouvrir au web ce que le téléphone a
scellé. Un compte passe donc du navigateur au téléphone et inversement. Particularités : le sel vide
de HKDF s'écrit en 32 zéros (Java refuse une clé vide, HMAC complète une clé courte par des zéros :
même résultat) ; après une reprise, le rattrapage ne s'arrête qu'une fois l'heure de grâce passée
**et** une relecture menée à son terme (une relecture interrompue ne laisse rien derrière). Testé
contre une vraie box (`ServeurReelSauvegardeTest`) et sur un vrai téléphone (Note 10, Android 10) :
acceptation, sauvegarde sans échéance, perte simulée puis reprise, message retrouvé déchiffré et
signé, réception qui continue, suppression propagée, appareil remplacé qui cesse de recevoir.

**Tests** : `box-invites.test.js` (pas d'échéance pour la sauvegarde, 30 jours pour le transit, balayage
qui épargne la sauvegarde, quota au-delà de 50 Mo mais sous le plafond de l'invitation, une seule par
invitation, poids visible du propriétaire, effacée au retrait, refus sans code) et
`box-sauvegarde-proche.test.js` (vraie box derrière un vrai central : box ancienne détectée, relève
puis sauvegarde sans doublon, rien de lisible chez la box, objet déplacé ou renuméroté écarté, carnet
illisible au central et pour un autre compte, téléphone perdu puis reprise complète et réception qui
continue, ancien appareil refusé, effacement, message trop gros, départ). Contre-épreuve : chacun de
sept garde-fous retiré fait échouer au moins un test (la vérification du numéro d'objet et les données
associées se doublent : retirées ensemble, le test échoue). Vérifié aussi dans un navigateur sur un
banc local : invitation acceptée, sauvegarde ouverte, carnet confié ; navigateur vidé, reconnexion,
« Reprendre sur cet appareil », réception reprise.

En chemin : l'encodage base64 de `client/src/noise.js` étalait tous les octets en arguments et
débordait la pile au-delà de ~120 000 octets ; il procède désormais par tranches.

**Reste à faire :**
- « tout le monde » (étape 6).

## Partager un fichier depuis sa box (03/12/2026)

Un fichier qu'on veut partager n'a pas à être hébergé par le serveur : il peut rester chez
soi, sur sa box, et se télécharger depuis elle.

- **Chiffré sur l'appareil.** `client/src/fichiers-box.js` tire une clé AES-GCM 256 pour le
  fichier, le découpe en morceaux de 1 Mio et chiffre chacun. Le nom et le type sont chiffrés
  dans un en-tête. Chaque morceau est lié à son numéro et au nombre total (données associées) :
  un morceau interverti, retiré ou altéré fait échouer le déchiffrement, et la taille finale
  est comparée à celle de l'en-tête chiffré.
- **Gardé par la box.** `server/box/fichiers.js` range les morceaux chiffrés dans
  `<données>/fichiers/<id>/`, avec une échéance (7 jours par défaut, 90 au plus), un plafond par
  fichier (`COMET_BOX_FICHIER_MAX`, 4 Gio) et un plafond total (`COMET_BOX_FICHIERS_QUOTA`,
  50 Gio). Un envoi abandonné est effacé au bout d'un jour.
- **Transmis par le central, qui ne garde rien.** `server/src/routes/box-fichiers.js` passe les
  morceaux par le tunnel : le propriétaire écrit, liste et retire par des routes authentifiées
  (marquées `proprietaire` pour la box) ; un lien public ne peut que lire un fichier complet et
  non échu.
- **La clé dans le fragment.** Le lien a la forme `/f/<relais>/<id>#<clé>` : un navigateur
  n'envoie jamais ce qui suit `#`, ni au central ni à la box.

Ce que chacun voit : la box connaît la taille, l'échéance et le nombre de téléchargements ; le
central voit passer des morceaux chiffrés et l'adresse IP de qui télécharge. Box éteinte : le
lien répond « réessayez plus tard ». Le téléchargement se fait en mémoire dans le navigateur :
au-delà de quelques centaines de mégaoctets, un ordinateur est plus à l'aise qu'un téléphone.

## Le panneau d'administration de la box (07/12/2026)

Paramètres → Confidentialité → Box maison → « Administration de la box », une fois la box
vérifiée et le canal ouvert. Tout passe par le canal chiffré de bout en bout (opérations
`systeme:*`, `quotas:*`, `invitation:modifier`) : le serveur central ne voit ni les mesures ni
les réglages. Le code vit dans `server/box/systeme.js` (mesures et contrôles, qui ne modifient
rien) et `client/src/components/box/AdministrationBox.jsx`.

- **Santé** : température des capteurs du noyau Linux (Raspberry Pi, mini-PC) avec une courbe
  des dernières 24 h (une mesure toutes les 5 min, en mémoire : rien n'est écrit sur la carte
  SD) ; sous-tension et bridage du Raspberry Pi (`vcgencmd get_throttled`) ; charge du
  processeur, mémoire, place libre sur le support, durée de fonctionnement, modèle et versions.
  Sous Windows et macOS, aucune source de température fiable sans droits administrateur :
  l'interface le dit au lieu d'afficher un chiffre inventé.
- **Intégrité** : relecture de la base (`quick_check`, ou `integrity_check` page par page pour
  le contrôle complet) ; écriture, `fsync` et relecture d'un fichier d'essai de 4 Mo sur le
  support, avec les débits (une carte SD fatiguée accepte l'écriture et rend autre chose) ;
  chaque objet du dépôt comparé à l'empreinte notée à son arrivée, et chaque boîte à son
  compteur de place ; chaque morceau des fichiers partagés présent à la bonne taille ; l'écart
  d'horloge avec le serveur (au-delà de 2 minutes, les codes à usage unique et les échéances
  se dérèglent) ; l'âge et la lisibilité de la dernière sauvegarde. Le dernier résultat est
  gardé et réaffiché.
- **Réglages** : période de la relève de secours (1 à 60 min), fréquence des sauvegardes
  automatiques (6 à 168 h), nombre de sauvegardes gardées (1 à 60), seuil d'alerte de
  température (inscrite au journal, au plus une fois par heure), affichage ou non de la page
  locale sur le réseau de la maison, redémarrage du programme. Les valeurs vivent dans
  `box_etat` : elles survivent aux redémarrages et suivent la base sur un support externe.
- **Journal** : les derniers événements de la box (adresses masquées).

### Quotas des invités : un plafond chacun, ou un espace commun

Au-dessus de la liste des invitations, le propriétaire choisit :

- **Un plafond par invité** (par défaut) : chaque invitation garde le sien, modifiable à tout
  moment dans la liste (50 Mo à 10 Go). Le nouveau plafond vaut aussi pour les boîtes déjà
  ouvertes : chaque boîte reçoit le sien à sa création, et sans ce recalage, relever le
  plafond d'un invité ne servait à rien tant qu'il n'ouvrait pas de nouvelle boîte (défaut
  trouvé par le test en écrivant la fonction).
- **Un espace commun à tous** : un seul total pour tous les invités, quelle que soit
  l'invitation ; le plafond propre de chacun ne compte plus. Un espace commun plus petit que
  ce qu'occupent déjà les invités n'efface rien : ils relèvent et vident encore, mais plus
  rien n'entre tant qu'on n'est pas repassé dessous.

La place du courrier du propriétaire reste à part (« Place réservée au courrier », plus haut).

### Gardé pour plus tard

Les essais de débit (la box tient-elle des conférences de plus en plus lourdes ?) et la box
comme passerelle du réseau de la maison : un chantier à part, noté le 07/12/2026.

## Relecture de l'interface face à ECLIPSE-16 (23/11/2026)

La recherche (PR #34) demandait une relecture de l'interface avant toute activation. Elle a été
faite sur le code fusionné (`services/depot.js`, `routes/depot.js`, le relais d'une box, le
descripteur, l'application web et Android), invariant par invariant. Trois écarts ont été
corrigés ; le reste est soit tenu et testé, soit une limite qui doit rester dite.

**Corrigé :**

1. **Le curseur de lecture trahissait le trafic des autres boîtes** (BOX-06, BOX-11). C'était le
   numéro de séquence de TOUTE la table : entre deux lectures, un lecteur voyait combien d'objets
   avaient été déposés sur tout le serveur. Chaque objet a désormais un **rang dans sa boîte**
   (migration : les anciens gardent leur numéro, toujours croissant).
2. **Un redépôt servait d'accusé de lecture** (BOX-09). Le rejeu d'un objet déjà relevé répondait
   `efface: true` : l'expéditeur apprenait que le destinataire avait relevé sa boîte. La réponse
   est maintenant la même que l'objet attende encore ou non.
3. **Aucun plafond de création ni de stockage global** (BOX-10). Un compte pouvait ouvrir des
   boîtes sans limite, 50 Mo chacune. Désormais : 200 créations par jour et par créateur
   (`COMET_DEPOT_CREATIONS_JOUR`), comptées **sans garder lesquelles** (un compteur par jour, aucun
   numéro de boîte), et un plafond pour tout le dépôt (`COMET_DEPOT_TOTAL_OCTETS`, 5 Gio par
   défaut ; au-delà, « Dépôt saturé », 507). Une box chez soi ne se limite pas elle-même.

Tests (`depot-opaque.test.js`) : curseur d'une boîte inchangé par le trafic d'une autre ; redépôt
identique avant et après relève, réponse identique ; plafond par créateur (un autre créateur n'est
pas touché, aucun numéro de boîte dans le compteur) ; plafond global. Contre-épreuve : l'ancien
service fait échouer les cinq. Migration éprouvée sur une base à l'ancien schéma.

**Invariant par invariant :**

| Invariant | État | Où c'est vérifié |
|---|---|---|
| BOX-01 séparation des droits | tenu : quatre secrets distincts, refus d'un même secret pour deux droits | `depot-opaque` (BOX-01) |
| BOX-02 chiffré seul | tenu côté clients (HPKE, enveloppe signée) ; le serveur ne peut pas le prouver | `box-depot` (ce que voit un relais) |
| BOX-03 intégrité | tenu (AEAD, signature de l'auteur dans l'enveloppe) ; **omission non détectée** (B11) | `box-depot-app` (usurpation, illisible) |
| BOX-04 non-énumération | tenu : boîte inconnue, droit faux, droit absent ou mal formé → même 404 ; comparaison à temps constant, même pour une boîte inconnue | `depot-opaque` (BOX-04) |
| BOX-05 moindre autorité | tenu : lire ne permet pas d'effacer (droit séparé, pas d'accusé inclus) | `depot-opaque` (BOX-01) |
| BOX-06 isolation | tenu, **corrigé** pour le curseur | `depot-opaque` (BOX-06, relecture) |
| BOX-07 anti-rejeu | tenu : idempotent, contenu divergent refusé, tombe 60 jours | `depot-opaque` (BOX-07) |
| BOX-08 rotation | tenu, avec reprise après coupure ; **restauration hostile non couverte** (B24) | `depot-opaque` (BOX-08), `box-depot-app` (renouveler) |
| BOX-09 erreurs discrètes | tenu, **corrigé** pour le redépôt ; temps de réponse non mesurés sous charge | `depot-opaque` (BOX-04, rejeu) |
| BOX-10 anti-abus | **corrigé** (plafonds) ; la création reste **authentifiée**, donc reliée au compte à cet instant | `depot-opaque` (BOX-10, relecture) |
| BOX-11 minimisation des liens | **contre-exemple maintenu** : IP, heures, tailles ; un relais de box est relié à son compte au central | — |
| BOX-12 disponibilité honnête | tenu au sens Comet : un dépôt refusé repart par le serveur ; pas de garantie contre un hébergeur hostile | `box-depot-app` (410, droit périmé) |

**Écarts avec le protocole candidat de la recherche, gardés volontairement :**

- **Création authentifiée** au lieu d'un ticket anti-abus non traçant : le central sait quel
  compte a créé une boîte, au moment de la créer. Les tickets aveugles demandent leur propre audit.
- **Pas de route d'accusé** séparée : la box relève, écrit, puis efface avec le droit de
  suppression. Un seul appareil relève (la box) ; les autres lisent chez elle.
- **Le relais d'une box** (`/api/box/relais/<n>`) est connu du central et relié au compte qui a
  la box : la boîte est opaque, le relais ne l'est pas. Le secours au central, lui, n'a pas ce lien.
- **Le mandataire TLS** (le tunnel qui expose le serveur) voit les en-têtes, donc les droits : il
  pourrait déposer, mais ne lit rien, le contenu étant chiffré de bout en bout.
- **Pièces jointes** : hors de la garantie opaque (la recherche le dit aussi). Elles passent par le
  secours du serveur, chiffrées, une copie par destinataire ; ni Android ni le web ne donnent plus
  au serveur leur nom ni leur type (ils voyagent dans le contenu chiffré). Restent visibles : la
  taille, l'heure et les destinataires du secours.

**Avis** : l'interface tient ce qu'elle annonce une fois ces trois corrections faites, et ses
limites sont écrites. Elle reste **désactivée** : la recherche pose comme condition une
contre-expertise indépendante et des mesures de corrélation sur un vrai réseau, que cette
relecture ne remplace pas. Rien de ce qui précède n'est une promesse d'anonymat.

## Décisions (22/11/2026)

| Question | Décision | Pourquoi |
|---|---|---|
| Adresse | **une adresse sur le domaine de l'instance pour tous** ; un nom de domaine à soi reste possible (fédération) | installation simple ; le central ne sert plus que d'annuaire, sans garder de courrier |
| Transit maximal sur un relais | **30 jours**, puis effacement | aligné sur la remise directe (un appareil absent 30 jours est tenu pour perdu) ; une box éteinte pendant des vacances ne perd rien |
| Redondance du dépôt | **2** : le relais choisi par le destinataire (souvent sa propre box) **+ le point de rendez-vous central en secours**, qui efface dès réception | une seule panne ne fait rien perdre, sans multiplier les copies |
| Sauvegarde de qui n'a qu'un téléphone | **chez un proche** : sur la box d'un proche qui l'a invité (relais « mes invités »), chiffrée pour l'utilisateur seul ; **à défaut, sur son téléphone** | aucune copie centrale ; le mode invité sert deux fois |

**Réglé à l'étape 2** : le canal appareil ↔ box est le protocole **Noise** (motif XX,
X25519, AES-GCM, SHA-256), authentifié par l'identité Ed25519 du compte. Pas de protocole
inventé : l'implémentation est vérifiée contre le vecteur officiel.

## Installation sur Windows (chantier E1, 07/12/2026)

Le PC qui reste allumé peut faire office de box. Dans PowerShell, **sans droits
d'administrateur** (la commande est affichée avec le jeton dans Paramètres → Confidentialité →
Box maison) :

    & ([scriptblock]::Create((irm https://<serveur>/api/box/installer.ps1))) -Jeton cbx_…

- **`GET /api/box/installer.ps1`** (public) sert `deploy/installer-box.ps1`, en UTF-8 explicite
  (Windows PowerShell 5.1 lirait sinon les accents en Latin-1), avec l'adresse du serveur
  écrite entre apostrophes — seulement si elle a la forme d'une adresse simple.
- Node 22.5 ou plus récent est **demandé**, pas installé : le script dit la commande `winget`
  à lancer plutôt que de télécharger un exécutable à la place de l'utilisateur.
- Tout vit dans le profil : `%LOCALAPPDATA%\CrymiosBox` (`code`, `donnees`, `box.json` qui
  porte le jeton, `box.log`). L'héritage des droits du dossier est coupé : seul ce compte (et
  SYSTEM) peut le lire.
- Lancement : `lancer-box.ps1`, en fenêtre cachée, relance la box dix secondes après un arrêt
  (comme `Restart=always`), sauf jeton refusé (code 3) ou configuration absente (2). Au
  démarrage de la session : valeur `CrymiosBox` sous `HKCU\…\Run`, sans droits d'administrateur
  (désactivable : `-SansDemarrageAuto`).
- Relancer la commande met la box à jour ; `-Desinstaller` retire le code et le lancement
  automatique et **garde les données**.
- Limite dite à l'écran : le PC ne doit pas se mettre en veille.

**Vérifié** (Windows 11, PowerShell 5.1, serveur jetable) : installation complète, box connectée
au central, page locale servie, relance après un arrêt brutal du processus, désinstallation
qui ne laisse aucun processus et garde les données. **Pas exercé** : l'écriture de la valeur
`Run` (l'essai a utilisé `-SansDemarrageAuto` pour ne rien laisser sur le PC), et un
redémarrage réel de Windows.
