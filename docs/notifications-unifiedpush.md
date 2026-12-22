# Notifications Android par UnifiedPush (chantier B4, 07/12/2026)

## Ce qui change pour l'utilisateur

Jusqu'ici, l'application Android avait une seule façon d'apprendre qu'un courrier
arrivait : une **liaison permanente** (WebSocket) vers le serveur Crymios, tenue par un
service de premier plan. Aucun tiers n'apprend rien, mais Android affiche alors une
notification fixe, et le téléphone garde une connexion ouverte.

Réglages → Notifications → **Comment être prévenu** propose maintenant une deuxième voie :
**UnifiedPush**, avec le distributeur que l'utilisateur a installé et choisi (ntfy, un
serveur ntfy auto-hébergé, NextPush…). Plus de liaison permanente ni de notification fixe :
le serveur envoie un message au distributeur, qui réveille l'application.

Le choix reste celui de l'utilisateur, et le prix est écrit à l'écran : **le distributeur
apprend QUAND un courrier arrive, jamais de qui ni quoi.** Avec la liaison permanente,
personne d'autre que le serveur ne l'apprend.

## Ce qui circule

- Le message est un **Web Push chiffré** (RFC 8291, `aes128gcm`) signé VAPID (RFC 8292).
  Son contenu clair est `{"type":"mail"}` : rien sur l'expéditeur, l'objet ou le dossier.
- Le texte de la notification est composé **sur le téléphone**, selon le niveau choisi
  (nombre, expéditeur, objet), exactement comme avec la liaison : aux niveaux « expéditeur »
  et « objet », l'application relit le serveur et déchiffre localement.
- L'application crée ses clés Web Push (P-256 + secret de 16 octets) et **jette la clé
  privée** : le message n'est qu'un signal, il n'y a rien à déchiffrer. Conséquence assumée :
  quelqu'un qui connaîtrait l'adresse du distributeur (une URL à forte entropie, qui ne quitte
  pas le serveur et le téléphone) pourrait faire afficher « 1 nouveau message » ; il ne pourrait
  rien faire lire.

## Le serveur (`server/src/services/push.js`)

Les abonnements ont désormais un `genre` : `web` (navigateur, liste fermée des services de
push de Google, Mozilla, Microsoft et Apple) ou `unifiedpush` (hôte quelconque, choisi par
l'utilisateur). Pour le second, la liste fermée ne peut pas s'appliquer ; la garde SSRF
devient :

- HTTPS sur le port 443, sans identifiants, sans IP littérale, sans nom local
  (`localhost`, `.local`, `.internal`, nom sans point), 1 000 caractères au plus ;
- **résolution DNS épinglée** : le serveur résout le nom lui-même au moment de la connexion
  (option `lookup` de `https.request`). L'adresse vérifiée est celle à laquelle on se
  connecte : un DNS qui change de réponse entre le contrôle et l'envoi ne gagne rien ;
- une seule adresse privée, locale, CGNAT, de documentation ou de multidiffusion dans la
  réponse suffit à tout refuser (IPv4, IPv6 et IPv4 dans IPv6) ;
- aucune redirection suivie, délai de 10 s, réponse jamais renvoyée au compte ;
- au plus **5** appareils UnifiedPush par compte ; un distributeur qui répond 404 ou 410
  voit son abonnement retiré.

Règle d'envoi : un navigateur n'est sollicité que si Comet n'est ouvert nulle part (sinon il
doublerait la notification de la page). Un téléphone UnifiedPush est un autre appareil : il
est réveillé même quand Comet est ouvert sur l'ordinateur.

API : `POST /api/push/subscribe` avec `{ genre: "unifiedpush", subscription: { endpoint,
keys: { p256dh, auth } } }` ; `GET /api/push/config` rend la clé VAPID et le nombre
d'appareils UnifiedPush. Sans clés VAPID configurées, la voie reste fermée (503), comme pour
les navigateurs.

## L'application Android (`comet-mail-android`, `UnifiedPush.kt`)

Le protocole (spécification AND_3 d'unifiedpush.org) est implémenté directement, sans
bibliothèque. Une diffusion qui ne porte pas le jeton secret de l'inscription en cours est
ignorée. Quand UnifiedPush est actif, le service de liaison ne démarre plus ; si le
distributeur est désinstallé, l'application revient d'elle-même à la liaison permanente et
retire l'abonnement du serveur (sinon le courrier cesserait d'être annoncé sans que rien ne
le montre).

## Vérifié

- Serveur : tests `push-unifiedpush.test.js` (adresses publiques, endpoints, DNS épinglé,
  chiffrement de la charge, plafond, règle d'envoi, API). Sur le vrai réseau : l'envoi part
  vers un hôte public (example.com répond 405) et **ne part pas** vers un nom public qui
  résout en 127.0.0.1.
- Android (émulateur API 35, serveur jetable) : l'écran de réglages, une adresse reçue du
  distributeur enregistrée sur le serveur (`genre = unifiedpush`), un jeton faux ignoré, deux
  messages qui donnent « 2 nouveaux messages » sans liaison permanente, et le retour
  automatique à la liaison quand le distributeur a disparu.
- **Pas encore vérifié** : un vrai distributeur (ntfy) installé sur un vrai téléphone. Les
  diffusions du distributeur ont été simulées avec `adb shell am broadcast`.

## Pas encore fait

- La **box maison comme distributeur** : elle relève déjà le courrier, elle pourrait réveiller
  le téléphone elle-même, sans aucun tiers.
- La relève **chez un proche** (box maison, étape 4) tourne dans le service de liaison : avec
  UnifiedPush, elle n'a lieu que lorsque l'application est ouverte.
- Le service `RAISE_TO_FOREGROUND` de la spécification n'est pas exposé : l'application n'a
  pas besoin de passer au premier plan pour annoncer un courrier.
