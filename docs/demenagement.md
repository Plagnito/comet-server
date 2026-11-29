# Déménager un compte Crymios vers un autre serveur

> **Décisions de Plagnito (29/11/2026)** : chacun déménage **son propre** compte (rien ne part sans
> son geste, même dans une entreprise) ; le compte passe **d'un serveur à l'autre** par la
> fédération ; l'ancienne adresse **redirige** vers la nouvelle ; **tout le personnel** part.
> C'est l'étape C3 de `docs/plan-decentralisation.md`.

## Le principe

Le chiffrement de bout en bout fait l'essentiel du travail : le courrier, le coffre-fort et la
clé privée du compte partent **tels quels, toujours chiffrés**. La clé privée reste enveloppée
par le mot de passe (KDF v2) ; le compte arrive donc avec **le même mot de passe**, et aucun
des deux serveurs ne voit jamais un contenu en clair.

## Ce qui part

| Part | Contenu |
|---|---|
| Identité | adresse d'origine, nom, couleur, empreinte du mot de passe et paramètres KDF, clé RSA publique et privée enveloppée, identité de signature Ed25519 (scellée), certificat de clé, double authentification par code (secret et codes de secours) |
| Courrier | messages (chiffré, fil, réponses), clé de message **du compte seulement**, dossiers, lu/suivi/reporté, destinataires, catégories, règles de tri |
| Personnel | contacts, agenda (et exceptions de récurrence), tâches, notes, cartes, modèles, coffre-fort |
| Correspondants | pour chaque expéditeur ou destinataire : son adresse fédérée, son nom, ses clés publiques |

**Ce qui reste** sur l'ancien serveur : la messagerie d'équipe, les boîtes partagées et les
données d'organisation (elles appartiennent aussi aux autres), les sessions et appareils, les
passkeys (liées au nom de domaine de l'ancien serveur : à recréer), les comptes de courrier
externes liés (leurs mots de passe sont scellés avec le secret de l'ancien serveur).

## Sur le nouveau serveur

- Le compte reçoit **sa nouvelle adresse** (celle qu'il a choisie sur le nouveau serveur) ;
  tout le reste est recopié. Numéros neufs : chaque ligne est renumérotée, les liens suivent
  (message → réponse, dossier `cat:<n>` → nouvelle catégorie, tâche → tâche parente…).
- Chaque correspondant de l'ancien serveur devient un **correspondant distant** (`users`
  marqué `distant_domaine`, sans connexion possible), avec ses clés : on peut lui répondre par
  la fédération, et les signatures de ses messages se vérifient toujours.
- Seules les colonnes connues des deux côtés passent : deux versions différentes du serveur
  ne cassent pas le déménagement.

## Le transfert

Côté personne : **Paramètres › Autres serveurs › Déménager mon compte** (la section n'apparaît
que si ce serveur est relié à la fédération, `COMET_DOMAINE`).

1. Elle donne sa nouvelle adresse (`prenom@entreprise.fr`). A l'annonce à B
   (`POST /v1/arrivee/annonce`, requête fédérée signée) avec ses clés publiques et un jeton
   aléatoire. B accepte si ses arrivées sont ouvertes (`COMET_ARRIVEES=ouvertes`, ou à défaut
   s'il accepte les inscriptions) et si le nom est libre. L'écran montre l'**empreinte de B** :
   la personne peut la comparer avec celle que lui donne l'administrateur de B.
2. Elle confirme avec son mot de passe et son second facteur (code, code de secours ou
   passkey). Son appareil **signe** la redirection avec son identité Ed25519 :
   `comet-demenagement-v1`, identifiant du départ, ancienne adresse, nouvelle adresse. Le texte
   est construit **sur l'appareil**, à partir de l'adresse tapée : A ne peut pas lui faire
   signer un autre départ. A vérifie la signature, ferme toutes les sessions du compte, puis
   prévient B (`/v1/arrivee/pret`), qui la vérifie à son tour avec la clé annoncée.
3. B tire le paquet de A page par page (`/v1/demenagement/page`, jusqu'à 12 Mio par page,
   jeton exigé, réservé au domaine choisi). Il vérifie que le paquet porte **les clés
   annoncées et signées**, reconstruit le compte en une transaction, puis prévient A
   (`/v1/demenagement/termine`).
4. A efface les données personnelles du compte. Le compte devient chez A le **correspondant
   distant** de la nouvelle adresse (mêmes clés) et l'ancienne adresse reste un **alias**
   « Déménagé » vers lui : elle ne peut pas être reprise.
5. L'appareil, déconnecté, affiche le suivi sur l'écran de connexion
   (`GET /api/demenagement/depart/<id>/etat`, sans session : l'identifiant aléatoire sert de
   laissez-passer), puis l'adresse où se reconnecter. Sur B on se connecte avec **la nouvelle
   adresse** (ou le nom nu) et **le même mot de passe**.

## La redirection

| Qui écrit à l'ancienne adresse | Ce qui se passe |
|---|---|
| un compte resté sur A | le message part par la fédération vers la nouvelle adresse, sans rien faire |
| un autre serveur, message **déjà en route** | A refuse la livraison en donnant la nouvelle adresse ; le serveur expéditeur la renvoie là-bas une fois, de lui-même (même clé RSA : rien à rechiffrer) |
| un autre serveur, **nouveau** message | la recherche de clé répond « a déménagé : écrivez à X » ; l'envoi s'arrête avec ce message, il ne retombe **jamais** en courrier hors Crymios |

Limite connue : un compte **du nouveau serveur B** qui écrit à l'ancienne adresse d'une
personne arrivée sur B reçoit un non-remis qui donne la nouvelle adresse (pas de renvoi local).

## Éprouvé

- `server/test/demenagement-federe.test.js` : trois vrais serveurs (départ, arrivée, un
  correspondant ailleurs) — annonce, refus d'une signature pour une autre destination et d'un
  mauvais mot de passe, transfert, connexion sur B avec la nouvelle adresse, courrier d'avant
  lisible avec la même clé, et les trois cas de redirection.
- 29/11/2026, essai réel : édition centrale sur le PC, **édition publique sur un Raspberry Pi 5**
  (Node 24, ARM), reliés par un tunnel SSH. Compte créé par l'interface (KDF v2), déménagé par
  l'interface, reconnecté sur le Pi, courrier d'avant et d'après le départ lus.

## État

- 29/11/2026 : moteur du paquet, transfert, redirection et écrans faits.
- À faire : les fichiers des pièces jointes de courrier externe (seules leurs métadonnées
  partent) ; renvoi local de l'ancienne adresse sur le serveur d'arrivée ; afficher la
  nouvelle adresse dans l'annuaire de l'ancien serveur.
