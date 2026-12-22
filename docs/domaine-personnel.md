# Son propre nom de domaine, sans passer par le serveur central — conception

> État au 22/12/2026 : **le relais (P1) est écrit et testé en local**, dans le moteur de Cloudflare
> ([relais-courrier/](../relais-courrier/LISEZMOI.md)), et mesuré sur un vrai compte Cloudflare
> gratuit. L'application de bureau sait s'y brancher (P2, écran « Mon domaine »), dans une version
> pas encore publiée. L'assistant qui installe tout (P4) est écrit et testé contre un faux Cloudflare ;
> son client OAuth est encore privé (« L'assistant », plus bas). Rien n'a encore reçu de vrai courrier par Email Routing.

## Le but

Une personne qui possède `acme.fr` utilise Crymios comme boîte aux lettres de `lea@acme.fr`,
vers et depuis n'importe qui (Gmail, Outlook…). Son courrier ne passe **jamais** par le serveur
central : il ne le reçoit pas, ne le garde pas, ne le relaie pas. Le central en panne, le
courrier continue d'arriver.

Cela complète la décision du 29/11/2026 (un vrai domaine = son propre serveur) : le « serveur »
devient un petit relais que la personne possède, sans machine à garder allumée.

## Pourquoi un relais, et pas directement l'appareil

Un expéditeur livre à l'adresse que donnent les enregistrements MX du domaine, sur le port 25,
à l'heure qu'il choisit. Un PC ou un téléphone n'y est pas joignable en permanence. Il faut donc
quelque chose qui réponde toujours. Deux voies, selon ce que la personne a déjà :

| Voie | Pour qui | Ce qui reçoit | Changement DNS |
|---|---|---|---|
| **A. Relais personnel** | domaine sans messagerie, ou qui veut quitter la sienne | un Worker dans **son** compte Cloudflare | DNS du domaine chez Cloudflare |
| **B. Messagerie déjà hébergée** | domaine avec des boîtes chez un hébergeur (IMAP/SMTP) | l'hébergeur actuel | aucun |

La voie B existe à moitié : les comptes externes marchent, mais c'est **le serveur** qui se
connecte en IMAP et garde le mot de passe scellé (`server/src/services/mailbridge.js`). Il faut
que l'application s'y connecte elle-même. Un navigateur ne sait pas ouvrir de connexion IMAP :
bureau et Android seulement.

## Voie A : l'architecture

```
 Gmail, Outlook…          compte Cloudflare de la personne               ses appareils
 ┌────────────┐  SMTP   ┌───────────────────────────────────┐  HTTPS   ┌──────────────────┐
 │ expéditeur │ ──────► │ Email Routing → Worker             │ ◄─────── │ app Crymios      │
 └────────────┘         │  1. chiffre avec la clé PUBLIQUE   │  relève  │ déchiffre, range │
                        │  2. range le scellé (Durable Object)│  accuse │ sur l'appareil   │
                        │  3. l'efface une fois accusé       │ ───────► │                  │
                        └───────────────────────────────────┘          └──────────────────┘
                              le serveur central n'est pas sur ce chemin
```

1. **Réception.** La règle « catch-all » d'Email Routing envoie toutes les adresses du domaine au
   Worker. Une adresse inconnue est refusée pendant l'échange SMTP (`setReject`), donc
   l'expéditeur reçoit un rebond.
2. **Scellement immédiat.** Le message brut entier (en-têtes, corps, pièces jointes, enveloppe)
   est chiffré en AES-256-GCM, et la clé enveloppée avec la clé publique RSA du compte. Le Worker
   **n'analyse pas** le message : c'est l'application qui le lit, après déchiffrement. Moins de
   calcul, et moins de code exposé à ce qu'écrit un inconnu.
3. **Rangement.** Un Durable Object à stockage SQLite, le message découpé en morceaux. Restent en
   clair : un identifiant, la boîte destinataire, la date et la taille.
4. **Relève.** Chaque appareil copie, vérifie, puis accuse. Le relais efface quand les appareils
   attendus ont tous accusé : les règles de [remise-directe.md](remise-directe.md), y compris
   celle qui interdit d'effacer un message qu'aucun appareil n'a copié.
5. **Erreur passagère.** Le Worker laisse remonter l'exception : Cloudflare répond 4xx et
   l'expéditeur réessaie. Il doit donc reconnaître un message déjà rangé.

### L'enveloppe post-quantique

Le client sait aussi envelopper en X-Wing, mais en JavaScript pur, plus coûteux. Le premier lot
utilise RSA-OAEP (natif). X-Wing viendra si la mesure sur un vrai Worker gratuit le permet.

### L'envoi

| Depuis | Chemin |
|---|---|
| Bureau, Android | connexion directe de l'application au relais SMTP choisi par la personne |
| Navigateur | son Worker, qui parle au même relais SMTP (connexions TCP sortantes) |
| Offre Workers payante | Email Sending de Cloudflare, en option |

L'offre gratuite d'Email Sending n'envoie qu'à des adresses vérifiées : elle ne suffit pas pour
écrire à tout le monde. Cloudflare présente aussi ce service pour des courriels automatiques ;
son usage pour une correspondance personnelle reste à confirmer avant de le proposer.

Entre deux comptes Crymios, un message écrit à `lea@acme.fr` doit rester chiffré de bout en bout,
sans repasser par le SMTP : le domaine publiera quelle clé Crymios répond pour quelle adresse.
Ce point se conçoit avec la transparence des clés ([transparence-cles.md](transparence-cles.md)).

## Ce qui a été vérifié (documentation Cloudflare, 22/12/2026)

| Besoin | Réponse |
|---|---|
| Recevoir gratuitement | oui, sans plafond annoncé du nombre de messages |
| Toutes les adresses vers un Worker | oui (règle « catch-all ») |
| DNS chez Cloudflare | obligatoire ; des MX existants doivent d'abord être retirés |
| Taille d'un message | 25 Mio au plus |
| Garder le scellé | Durable Objects SQLite, 5 Go au total sur l'offre gratuite |
| R2 (stockage d'objets) | écarté : demande de souscrire un abonnement, même pour la part gratuite |
| Expéditeur usurpé | refusé par Cloudflare selon la politique DMARC du domaine imité |
| Temps de calcul gratuit | 10 ms annoncées par message (voir la mesure) |

### Le chiffrement tient-il dans l'offre gratuite ?

Mesuré le 22/12/2026 sur un vrai compte Cloudflare gratuit : le gestionnaire `email()` du relais,
appelé par une requête HTTP d'essai, temps CPU relevé par `wrangler tail`.

| Message | 20 Ko | 200 Ko | 1 Mo | 3 Mo | 5 Mo | 10 Mo | 24 Mo |
|---|---|---|---|---|---|---|---|
| Chiffrer (Worker) | 1 à 2 ms | 1 à 2 ms | 2 ms | 4 à 6 ms | 8 à 9 ms | 10 à 17 ms | 28 à 45 ms |

Un relevé isolé à 24 Mo est monté à 130 ms. Ranger le message coûte à peu près autant, compté à part
(Durable Object).

Le courrier courant est loin de la limite annoncée de 10 ms. Les gros messages la dépassent, et
**aucun n'a été coupé**, même enchaînés (14 de 10 Mo, puis 9 de 24 Mo). C'est une tolérance
constatée, pas une promesse de Cloudflare : `TAILLE_MAX_MO` permet de baisser la limite. Reste à
confirmer avec du vrai courrier arrivant par Email Routing, sur un domaine d'essai.

## Qui voit quoi

| | Serveur central | Cloudflare | Relais SMTP d'envoi |
|---|---|---|---|
| Contenu du courrier reçu | rien | en clair **au passage** ; scellé ensuite | — |
| Contenu du courrier envoyé à l'extérieur | rien | seulement si l'envoi passe par le Worker | en clair |
| Qui écrit à qui | rien | oui | oui, à l'envoi |

Le Worker ne détient que la clé **publique**. Quelqu'un qui vole le compte Cloudflare peut
détourner le courrier à venir, pas relire l'ancien.

## Dans l'application de bureau (P2)

- `client/src/relais-courrier.js` : le code d'installation, les requêtes signées, l'ouverture. La clé
  publique du code est recalculée depuis la clé privée de l'appareil, jamais prise au serveur : un
  serveur malveillant y mettrait la sienne.
- `client/src/relais-releve.js` : télécharger, ouvrir, écrire scellé, relire, rouvrir, puis accuser. Les
  messages rejoignent la copie locale de la remise directe, donc la même boîte de réception.
- `desktop/relais-courrier.cjs` : la politique de sécurité de la page ne lui laisse joindre que son
  serveur. L'application transporte ses requêtes, vers un relais en https à nom public seulement.
- `client/src/components/MonDomaine.jsx` : l'écran. Il n'apparaît que si l'application a ce pont ; un
  navigateur ou une ancienne version ne montre rien.

La réponse est masquée sur ces messages tant que P3 n'existe pas : elle partirait d'une autre adresse
que celle qui a reçu.

## Les lots

| Lot | Contenu |
|---|---|
| P1 | Le relais : réception, scellement, boîte, relève, accusés ; mesure sur un vrai Worker gratuit |
| P2 | Bureau : appairage, relève, rangement avec le courrier gardé sur le PC |
| P3 | Envoi : relais SMTP direct depuis le bureau, HTML et pièces jointes |
| P4 | Assistant d'installation : l'application pose le relais et les DNS après « Se connecter à Cloudflare » (voir « L'assistant ») |
| P5 | Android, puis le navigateur |
| P6 | Voie B : IMAP/SMTP direct depuis l'application, sans le serveur |

P1 à P3 s'essaient sur un sous-domaine ou un domaine de test, sans toucher à un courrier existant.

## L'installation : la partie qui décide de tout

Quelqu'un qui n'a jamais touché un enregistrement DNS doit y arriver seul. Règles pour l'assistant
et pour chaque guide :

- **Une étape, un geste, un résultat visible** (« vous devez voir… »). Pas d'étape sans contrôle.
- **Le relais dit lui-même où l'on en est** : sa page d'accueil annonce que le code manque, qu'il a
  été coupé, ou que tout est prêt, et donne le geste suivant.
- **Une erreur ne perd pas de courrier.** Tant que l'installation n'est pas finie, le relais répond
  « réessayez plus tard » à l'expéditeur, jamais « adresse inconnue ».
- **Prévenir avant de remplacer** une messagerie existante, et dire comment revenir en arrière.
- **Pas de jargon sans explication**, et le guide complet sur la documentation en ligne en même temps que
  l'écran de l'application, pas après.
- **Essai par une personne qui n'est pas du métier** avant d'annoncer la fonction.

Cible, le domaine étant chez Cloudflare : se connecter, choisir le domaine, lire ce qui va changer,
accepter. L'application fait le reste.

## L'assistant (P4)

`desktop/connexion-cloudflare.cjs` ouvre le navigateur de la personne (OAuth, code d'autorisation avec
PKCE, sans secret). `desktop/installer-relais.cjs` fait l'installation. L'accès reste dans le
processus principal : la page, chargée depuis un serveur, ne le voit jamais. Il n'est pas gardé, et
il est rendu à la fin, à l'annulation, ou après trente minutes sans geste.

Un jeton d'API à copier a été écarté : il faudrait le fabriquer, le coller, puis penser à le supprimer.

L'ordre des gestes compte :

1. le relais, puis l'attente qu'il réponde, puis le branchement de l'app ; le domaine n'a pas bougé ;
2. l'ancienne messagerie, notée sur le PC ;
3. la règle « toutes les adresses », **avant** les MX : une adresse sans règle reçoit un refus définitif ;
4. les anciens MX retirés, Email Routing activé (Cloudflare refuse de l'activer tant qu'ils existent) ;
5. un échec en 3 ou 4 remet les MX et la règle d'origine. Si même cela échoue, l'écran donne les
   enregistrements à remettre.

Refusé : écraser un Worker du même nom qui n'est pas ce relais, donner son code à un relais qui sert
déjà un autre compte Crymios, continuer si le domaine a changé depuis l'accord.

### Ce qu'il reste à faire pour l'allumer

Le client OAuth « Crymios » existe depuis le 22/12/2026 dans le compte Cloudflare de l'éditeur
(**Manage Account**, **OAuth clients**), en **privé**. L'assistant reste caché tant que `public` est faux dans
`desktop/connexion-cloudflare.json` ; `CRYMIOS_ASSISTANT_ESSAI=1` le montre pour l'essayer. Ses réglages :

- méthode d'authentification `none` (client public, PKCE) ;
- adresses de retour `http://localhost:8979/retour`, `http://localhost:18979/retour` et
  `http://localhost:28979/retour` ;
- permissions : `zone.read`, `dns.write`, `zone-settings.write`, `email-routing-rule.write` et
  `workers-scripts.admin`. Ce dernier, parce que « Edit » ne peut pas créer l'adresse `workers.dev`
  d'un compte neuf ;
- pour le rendre public : nom, logo, adresse du site, domaine vérifié. Ce passage est **définitif**.

Vérifié sur le vrai Cloudflare le 22/12/2026 : la connexion, l'examen d'un domaine, le relais posé (4 s, puis
2 s avant qu'il réponde), sa mise à jour, le refus d'un autre compte, l'accès rendu. Ce compte avait déjà une
adresse `workers.dev` : sa création sur un compte neuf n'a pas été essayée. À vérifier avant de publier, sur
un domaine d'essai : que la règle se pose avant l'activation, qu'un enregistrement SPF existant ne bloque
rien, et l'arrivée de vrai courrier.

## Ce qu'on ne promet pas

- Un courriel venu de Gmail n'est pas chiffré de bout en bout : il circule en clair jusqu'au relais.
- La voie A remplace la dépendance au central par une dépendance à Cloudflare. Elle appartient à
  la personne et se quitte en changeant les DNS, mais elle existe. La voie B n'en a pas besoin.
- Le navigateur charge toujours l'interface depuis un serveur Crymios. Seules les applications
  de bureau et Android s'en passent pour relever ce courrier.
- Le courrier relevé puis effacé n'existe plus que sur les appareils : la sauvegarde compte.
