# Confidentialité dans la durée — phase 2

> Décision de Plagnito (20/11/2026) : **option C**, chaque compte choisit ; **B par défaut**
> (effacement du courrier chiffré au bout de 12 mois). S'appuie sur la signature de
> l'auteur (`docs/signature-auteur.md`).
>
> **État (21/11/2026)** : **construit sur les quatre plateformes** — serveur, web,
> Android (comet-mail-android, branche securite/confidentialite-persistante) et poste
> Windows (comet-entreprise, même nom de branche). Voir « Mise en œuvre » en bas.

## Le problème

Chaque compte a une paire RSA, et le courrier chiffré reste sur le serveur. Qui obtient un
jour la clé privée — appareil déverrouillé volé, ou base du serveur plus mot de passe —
lit **tout** le courrier encore stocké.

## Ce qui protège vraiment, et ce qui ne protégerait pas

Une première version de ce document proposait de **faire tourner** les clés de
chiffrement chaque mois et d'effacer les anciennes. En la détaillant, le gain s'effondre :
pour qu'un appareil neuf rouvre le courrier avec un simple mot de passe, chaque clé
d'époque doit être rangée sur le serveur, scellée — en dernier ressort — sous ce mot de
passe. Une copie ancienne de la base, plus le mot de passe obtenu plus tard, rouvre alors
tout. Une vraie confidentialité persistante exige des clés qui ne quittent jamais
l'appareil, ce qui casse « je me connecte depuis n'importe quel navigateur ». On ne la
promet donc pas.

Ce qui tient, et que cette phase construit :

1. **Le courrier qui n'existe plus ne fuit plus.** Option B : le courrier chiffré de plus
   de N mois (12 par défaut) est **effacé** — copie de la boîte, clé enveloppée, et le
   chiffré lui-même quand plus aucune boîte n'y renvoie. Un vol d'appareil ou une fuite
   de la base n'expose plus que la fenêtre de conservation. Avant l'effacement,
   l'application prévient et propose d'**exporter** sur l'appareil ce qu'on veut garder.
2. **La clé de chiffrement est certifiée par l'identité.** Chaque compte signe sa clé de
   chiffrement avec son identité Ed25519 (`comet-cle-chiffrement-v1\n<clé RSA SPKI>`).
   Avant d'envoyer, l'appareil vérifie ce certificat contre l'identité qu'il a retenue :
   **le serveur ne peut plus glisser sa propre clé** à la place de celle d'un
   correspondant connu. Aujourd'hui, seule la comparaison du numéro de sécurité le
   détectait.

## Les choix de conservation

| Réglage | Effet |
|---|---|
| **12 mois** (défaut des nouveaux comptes), ou 6, ou 24 | Le courrier **chiffré** plus ancien est effacé du serveur, pour toutes les copies de ce compte |
| **Conserver** | Rien n'est effacé ; l'application dit que le vieux courrier reste exposé à une fuite future |
| *non choisi* (comptes existants) | Rien n'est effacé ; un bandeau demande de choisir |

- Seul le courrier **chiffré** est concerné : le courrier reçu de l'extérieur en clair, le
  serveur l'a lu de toute façon, et l'effacer sans prévenir surprendrait.
- L'effacement porte sur **les copies de ce compte** : un correspondant qui garde son
  historique garde sa copie. C'est la règle de toute messagerie.
- **Comptes existants** : aucun effacement tant qu'ils n'ont pas choisi. Basculer en
  masse vers 12 mois effacerait d'un coup des années de courrier au déploiement ; si on
  le décide, ce sera avec un préavis.

## Ce que ce n'est pas (à dire tel quel dans la doc de sécurité)

- Pas une confidentialité persistante au sens cryptographique : un serveur malveillant
  peut garder des copies au lieu d'effacer ; l'effacement repose sur son honnêteté.
- Canaux d'équipe et boîtes partagées : non concernés (MLS, phase 3, bibliothèque
  éprouvée).
- Métadonnées (qui écrit à qui, quand) : inchangées.
- Pièces jointes relayées : leurs fichiers chiffrés restent sur le serveur après l'effacement
  du message (comme après une suppression manuelle). Leur clé n'était que dans le message
  effacé : même une clé privée volée ne les rouvre plus, mais elles occupent encore de la
  place. Les gros transferts expirent, eux, par leur propre rétention.

## Mise en œuvre (serveur et web)

**Réglage.** Colonnes `users.conservation_mois` (NULL = pas choisi, 0 = conserver, 6/12/24)
et `conservation_depuis`. Un déclencheur donne 12 mois à tout NOUVEAU compte (hors boîtes
partagées et comptes système), quel que soit le chemin de création ; la colonne n'a PAS de
valeur par défaut, qui aurait aussi étiqueté les comptes existants.

**Préavis.** L'effacement ne commence que 30 jours après le choix. Raccourcir la durée (ou
passer de « conserver » à une durée) relance le préavis ; l'allonger ne le relance pas.

**Balayage** (`server/src/services/conservation.js`, toutes les heures, 2 000 éléments au
plus par passage). Pour chaque compte dont le préavis est écoulé : éléments de boîte dont le
message est chiffré, hors brouillons et envois programmés, arrivés depuis plus de N mois.
Effacés : l'élément (le journal de synchronisation l'annonce aux appareils), la clé du
message enveloppée pour ce compte, et le message lui-même s'il ne reste plus aucune boîte
qui y renvoie (une réponse qui le citait perd son lien `in_reply_to`).

**API.**

| Route | Effet |
|---|---|
| `GET /api/conservation` | `{ mois, choisi, depuis, actifLe, choix, preavisJours, echeance: { nombre, premiere }, applicable }` |
| `PUT /api/conservation { mois }` | 0, 6, 12 ou 24 ; autre valeur : 400 ; boîte partagée : 409 |
| `GET /api/conservation/export` | `?tout=1` ou `?jours=N`, `&apres=<itemId>` : le courrier **chiffré** tel que stocké, par pages de 100 (`suite`). Ne marque rien comme lu et n'applique pas « détruire après lecture ». Les copies cachées ne sont jamais listées. |
| `PUT /api/users/certificat-cle { certificat }` | pose le certificat ; vérifié contre les clés ACTUELLES |
| `POST /api/users/cle-signature` | accepte `certificat` en plus (facultatif, vérifié s'il est là) |

`GET /api/users/recipients` rend en plus `signPublicKey` et `certificat` pour chaque
destinataire de ce serveur ; `GET /api/users/keys?signature=1` rend `certificats` ;
`GET /api/auth/me` rend `certificatCle`. Le certificat est effacé (déclencheur) dès que la
clé RSA ou la clé d'identité change, sauf si la même écriture en pose un neuf.

**Certificat.** Signature Ed25519 de `comet-cle-chiffrement-v1\n<clé RSA publique SPKI en
base64>`, en base64 (64 octets). Le vecteur commun `docs/vecteur-signature-v1.json` porte
`cleRsaPublique`, `texteCertificat` et `certificatCle` (Ed25519 est déterministe : chaque
plateforme doit retrouver exactement cette valeur).

**Contrôle à l'envoi (web).** Pour chaque destinataire de ce serveur :

| Situation | Effet |
|---|---|
| Certificat présent mais faux | **envoi bloqué** |
| Certificat juste, identité inconnue de l'appareil | identité retenue, adresse marquée « certifiée » |
| Certificat juste, identité différente de celle retenue | confirmation (« nouvelle identité »), puis la nouvelle est retenue |
| Pas de certificat, adresse déjà vue certifiée | confirmation (certificat disparu) |
| Pas de certificat, jamais vu certifié (ancienne application) | rien ne change |

Les correspondants d'autres serveurs passent par la même table : le certificat voyage dans
la réponse de `/v1/cles` de leur serveur, à côté de l'attestation `comet-cle-v2` qui fournit
la clé d'identité (voir `server/src/federation/PROTOCOLE.md`). Un serveur distant qui
présente une clé non signée par l'identité est refusé dès notre serveur, et l'appareil
revérifie de son côté.

**Export.** `.mbox` (mboxrd) déchiffré sur l'appareil, en clair, après un avertissement ;
les pièces jointes pair-à-pair n'y sont pas, leurs noms sont rappelés en bas du message.

**Android et poste Windows.** Même certificat (vecteur commun retrouvé à l'octet près),
même table de contrôle avant envoi, même réglage, même format d'export. Android : section
dans Paramètres > Confidentialité, bandeau dans la boîte de réception, refus d'envoi dans
une fenêtre qui reste à l'écran, export vers un fichier choisi par l'utilisateur. Windows :
carte dans Paramètres > Compte, confirmation par une fenêtre système. Vérifié sur deux
vrais téléphones (Note 10, Honor) contre un serveur jetable, y compris une substitution de
clé simulée (envoi bloqué) et une identité changée (confirmation).

**Fédération.** Le certificat voyage entre serveurs (ci-dessus).
Android le lit dans l'enregistrement attesté de `/users/recipients` ; le poste Windows, dans
`/users/keys`, où le serveur retient pour chaque correspondant distant le certificat qu'il a
vérifié (effacé dès qu'une de ses clés change). Même table partout.

**Poste Windows : bandeau.** La boîte de réception porte le même bandeau que le web
(invitation à choisir, ou messages à l'échéance avec Exporter ; « Plus tard » : 7 jours).
