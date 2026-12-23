# Inviter une personne d'un autre serveur à un événement

Un événement reste sur le serveur de son organisateur (A). Le serveur de la personne invitée (B) en
garde une copie, pour l'afficher et le rappeler même quand A ne répond pas. A pousse chaque changement,
B renvoie la réponse. Il n'y a pas d'agenda partagé dans Crymios : on partage des événements, un par un.

## Règles

1. **Titre, description et lieu restent chiffrés de bout en bout.** L'appareil de l'organisateur enveloppe
   la clé de l'événement pour chaque personne. A et B voient les horaires, la répétition, le fuseau, la
   couleur, qui invite qui et la réponse. L'organisateur l'accepte avant l'envoi, et le serveur est nommé.
2. **L'invité ne voit que l'organisateur et sa propre réponse**, pas les autres invités : leurs adresses
   ne sortent pas de A.
3. **Le contenu est signé** par l'identité de l'organisateur (celle qui signe ses messages) : ni A ni B ne
   peuvent changer le titre, l'heure ou le lieu sans que l'appareil de l'invité le voie.
4. **Une invitation ne fait rien toute seule** : pas de rappel, pas d'occupation tant qu'elle n'est pas acceptée.
5. **Changer l'horaire redemande la réponse.** Changer le titre, non.
6. **Un serveur plus ancien** ne reçoit rien : l'organisateur l'apprend au moment d'inviter, et le reste
   de l'événement est enregistré normalement.
7. La salle, la visioconférence et leurs liens restent propres à A : ils ne sont pas transmis.

## Heures et fuseaux

Les horaires sont des heures « au mur » (`AAAA-MM-JJTHH:MM`), comme avant. L'appareil de l'organisateur y
joint son fuseau (`fuseau`, nom IANA). La répétition se calcule **dans ce fuseau**, puis chaque
occurrence est convertie pour l'affichage chez l'invité (une réunion à 9 h à Paris reste à 9 h à Paris
après le changement d'heure). Une journée entière ne se convertit pas. Sans fuseau : heure au mur.

L'arithmétique reste en heures au mur (`server/src/services/agenda-occurrences.js`) : occurrence n = début
+ n jours, + 7n jours, ou + n mois comptés depuis le début de la série ; un mois sans ce jour (le 31) est
sauté. `occurrenceDate` est le jour d'origine, même si l'occurrence a été déplacée.

La fin d'une journée entière est son dernier jour, compris, qu'elle soit écrite `2026-09-12` (agenda extérieur) ou
`2026-09-12T00:00` (la même, répétée par le serveur). Partout ailleurs, une fin à minuit pile ne compte pas pour le
jour qui commence. `POST`, `PATCH` et les exceptions refusent en 400 une fin avant le début (`horaire_invalide`) et
un jour ou une heure qui n'existe pas (`date_invalide`) ; un horaire déjà enregistré ainsi et renvoyé tel quel passe.

## Signature

`signature = { v: 1, cle, sig, le }` : `cle` = identité Ed25519 (base64), `le` = ms epoch, `sig` sur :

    crymios-evenement-v1
    <uid>
    <date de l'occurrence modifiée AAAA-MM-JJ, vide pour l'événement lui-même>
    <debut>
    <fin>
    <1 si journée entière, sinon 0>
    <fuseau ou vide>
    <recurrence ou vide>
    <jusqu'au ou vide>
    <le>
    <SHA-256 hexadécimal de "<iv>.<ct>">

Lignes jointes par `\n`, sans retour final. Pour une occurrence modifiée, `recurrence` et « jusqu'au » sont vides.
Sur l'appareil de l'invité, l'identité est celle retenue pour l'adresse de l'organisateur, sinon celle
qu'atteste son serveur (mêmes règles que les partages de fichiers, `docs/stockage-et-fichiers.md`, L12) :
signature valable = rien à dire ; absente = « non signé » ; fausse ou d'une autre identité = contenu bloqué.

## Entre l'appareil et son serveur

`uid` : 16 octets au hasard en base64url (22 caractères), tirés par l'appareil, définitifs une fois posés.

### Côté organisateur

`POST /api/calendar`, `PATCH /api/calendar/:id` et `POST /api/calendar/:id/exception` acceptent en plus :

    uid, fuseau, signature,
    distants: [{ email, cle }]     // TOUTES les personnes d'autres serveurs ; cle : clé de l'événement enveloppée pour elle

- `invitees` et `chiffre.cles` ne concernent que les comptes de ce serveur. Une adresse d'un autre serveur
  mise dans `invitees` est ignorée et rendue dans `nonInvites: [adresse]` (réponse du POST et du PATCH).
- `distants` demande `chiffre`, `uid` et `signature`. Au plus 50 personnes. `distants: []` retire tout le monde.
- PATCH sans `distants` : permis si l'événement n'a personne d'un autre serveur, ou si seuls `reminderMinutes`,
  `roomId`, `isConference` ou `invitees` changent. Sinon **409 `distants_requis`** (application pas à jour).
- PATCH avec `distants` : `chiffre`, `signature`, et les horaires effectifs doivent être ceux signés. Le
  serveur ne vérifie pas la signature, il la transporte.
- Exception non annulée d'un événement qui a des `distants` : `startsAt`, `endsAt`, `chiffre`, `signature` et
  `distants` obligatoires (409 `distants_requis`). Annulée : rien de plus.
- Refus : 400 `distant_inconnu` (adresse jamais résolue par `/users/recipients`, avec `adresse`), 400
  `sans_adresse` (l'organisateur n'a pas d'adresse joignable), 400 `chiffre_requis`, 400 `signature_invalide`,
  409 `distant_ancien` et 502 `distant_injoignable` (avec `domaine` et `adresse`). Rien n'est alors enregistré.
  Une personne DÉJÀ invitée n'est pas recontrôlée.

La vue d'un événement gagne `uid`, `fuseau`, `signature` et

    distants: [{ email, nom, domaine, status, envoi, raison }]

`status` : `pending`, `accepted`, `declined`. `envoi` : `attente`, `remis`, `echec` (`raison` : une phrase).
`envoi` et `raison` ne vont qu'à l'organisateur.

### Côté invité

`GET /api/calendar` rend aussi les invitations d'autres serveurs, dans la même forme, avec :

    id: "d:<domaine>:<uid>", isOwner: false, invitees: [], distants: [], room: null,
    distant: { domaine }, organisateur: { email, nom },
    uid, fuseau, signature, chiffre: { v, ct, iv, cle },
    myStatus, reminderMinutes (le mien), annule: true si l'organisateur l'a annulé

`startsAt` et `endsAt` sont dans le fuseau de l'organisateur : l'appareil convertit. La plage demandée est
élargie d'un jour de chaque côté pour ces éléments. Une occurrence modifiée porte sa propre `signature`,
son `chiffre`, `isException: true` et `occurrenceDate`.

    PATCH  /api/calendar/distants/:domaine/:uid   { status?, reminderMinutes?, vu? }  → { event }
    DELETE /api/calendar/distants/:domaine/:uid   refuse si besoin, et retire de mon agenda → { ok }

`vu` = `{ startsAt, endsAt, recurrence, recurrenceUntil }` : l'horaire de la série que la personne avait sous les
yeux en répondant. S'il a changé depuis : 409 `horaire_change`, rien n'est enregistré. Facultatif.

Une occurrence modifiée dont la clé ne nous est pas parvenue porte `contenuDeSerie: true` (contenu de la série,
signature de l'occurrence) : l'appareil ne montre que son horaire.

Événement temps réel : `{ type: 'agenda:invitation' }` (invité) et `{ type: 'agenda:reponse' }` (organisateur).

## Ce que l'appareil de l'organisateur vérifie avant de signer

- Une personne d'ailleurs déjà dans la liste, mais jamais acceptée sur cet appareil pour cet événement, est
  annoncée comme une nouvelle : notre serveur a pu l'y ajouter. Sur un second appareil, la question revient une fois.
- L'horaire de base d'une série, que la fenêtre ne montre pas, est signé de nouveau sans question s'il porte déjà
  notre signature ; sinon il est montré et doit être accepté.

## Entre serveurs

Capacité annoncée dans `/.well-known/comet` : `agenda`. Requêtes signées comme les autres.

    POST /v1/agenda/invitation   { v:1, pour, de: { adresse, nom }, evenement }
    POST /v1/agenda/annulation   { v:1, pour, uid, revision }
    POST /v1/agenda/reponse      { v:1, pour: <organisateur>, de: <invité>, uid, statut, revision }

    evenement = { uid, revision, debut, fin, jour, fuseau, couleur, rappel, recurrence, jusqua,
                  chiffre: { v, ct, iv }, cle, signature,
                  exceptions: [{ date, annulee, debut, fin, couleur, chiffre, cle, signature }] }

- **L'état entier part à chaque fois** : un avis perdu ou doublé ne casse rien. B ignore une `revision`
  inférieure à celle qu'il a. Un avis non remis est réessayé, et c'est l'état du moment qui part.
- B refuse un `de` qui n'est pas du serveur émetteur, et un changement d'organisateur pour un même `uid`.
- `statut` : `accepted`, `declined`, `pending`, `partie` (retiré de l'agenda : A n'envoie plus rien).
  Une réponse à une `revision` antérieure au dernier changement d'horaire est ignorée.
- B répond à une invitation par `{ ok: true, statut }`, la réponse qu'il a gardée : A s'aligne dessus. Sans
  cela, une personne retirée puis remise avant que l'annulation ne parte restait « accepté » d'un côté et
  « en attente » de l'autre.
- Modifier ou annuler une seule occurrence ne redemande pas la réponse.
- Annulation : une invitation acceptée reste visible, barrée, jusqu'à ce que la personne la retire ; une
  invitation sans réponse ou refusée disparaît.
- Limites chez B, par membre : 1 000 invitations, 200 d'un même serveur (20 toujours possibles), 200
  occurrences modifiées par événement, contenu chiffré de 64 Kio, 8 Mio en tout pour un même serveur. Une liste
  rendue à l'appareil porte au plus 8 Mio de contenus d'invitations sans réponse d'un même serveur : au-delà,
  celles en trop n'y sont pas. Les acceptées y sont toujours.
- `revision` est l'heure de l'enregistrement (ms), jamais moins que la précédente plus un : une base restaurée
  d'une sauvegarde ne recule pas.

## Rappels

Celui de l'organisateur est proposé à l'invité, qui choisit le sien. B le calcule dans le fuseau de
l'organisateur, à chaque occurrence, et seulement si l'invitation est acceptée. Le message ne donne pas le
titre, que le serveur ne connaît pas.

## Ce qu'on ne promet pas

- Pas de disponibilités d'un serveur à l'autre : elles restent « inconnu ».
- Un serveur peut taire une annulation ou en inventer une (elles ne sont pas signées : l'écran dit « annoncé
  comme annulé »), ou montrer un ancien état signé comme le dernier.
- Un événement d'ici n'est pas signé : notre propre serveur en connaît et en garde les horaires, et peut donc les
  changer. Il peut aussi présenter une invitation d'ailleurs comme un événement d'ici.
- Quand on invite une adresse pour la première fois, c'est notre serveur qui dit si elle est d'ici ou d'ailleurs,
  comme pour le courrier. Comparer le numéro de sécurité reste le seul moyen d'en être sûr.
- Les invitations reçues ne suivent pas un compte qui déménage vers un autre serveur.
