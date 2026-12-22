# Journal de transparence des clés (chantier C2)

> État au 10/12/2026 : **lot 1** (serveur, application web et de bureau, script de témoin),
> et l'application Android depuis la **2.5.0** ; **lot 2** (têtes signées vérifiées par
> l'appareil, têtes échangées dans les messages, clé absente bloquée) sur le web et le bureau,
> et sur Android depuis la **2.6.0**.

## Le problème

Pour écrire à quelqu'un, l'appareil demande sa clé publique au serveur. Un serveur
malveillant (ou piraté) peut répondre par **sa propre clé** : il déchiffre, relit, rechiffre
avec la vraie clé et fait suivre. Les certificats d'identité (`docs/confidentialite-persistante.md`)
et la vérification en personne (QR, C1) protègent les correspondants qui se connaissent déjà ;
ils ne protègent pas une **première** prise de contact, ni la personne qui ne compare jamais
son numéro de sécurité.

## Le principe

Le serveur tient un **journal public des clés** qui ne peut que grandir :

- chaque fois qu'une clé d'un compte de ce serveur change (création, changement de mot de
  passe avec nouvelle clé, ajout de l'identité ou de la clé post-quantique), une entrée est
  ajoutée ;
- les entrées forment un **arbre de Merkle** (RFC 9162, celui de Certificate Transparency) ;
  sa « tête » (taille, racine, date) est **signée** par la clé d'identité du serveur, celle
  de la fédération ;
- une entrée ne contient **que des empreintes SHA-256** : de l'adresse (préfixée), de la clé
  de chiffrement RSA, de l'identité Ed25519 et de la clé X-Wing. Le journal se recopie sans
  livrer la liste des adresses en clair.

Trois contrôles en découlent, tous faits **sur l'appareil** :

1. **Avant d'envoyer** : pour chaque destinataire de ce serveur, l'appareil demande la preuve
   que la clé reçue figure au journal. Une clé **différente** de celle du journal, une clé
   **absente** du journal (lot 2), une preuve fausse, ou l'entrée d'une autre adresse
   **bloquent l'envoi**.
2. **À chaque tête vue** : elle doit être **signée** par la clé du serveur que l'appareil a
   retenue à la première tête (lot 2), et **prolonger** la précédente (preuve de cohérence).
   Un journal qui rétrécit ou réécrit une entrée passée bloque l'envoi et le dit.
3. **Pour son propre compte** : à chaque ouverture, l'appareil relit les clés publiées à son
   adresse et les compare à celles qu'il a **ouvertes** (clé privée, identité, X-Wing). Une clé
   qu'il ne connaît pas déclenche une alerte, gardée jusqu'à ce qu'on l'acquitte.

Le contrôle 3 est ce qui rend le contrôle 1 utile : pour tromper un expéditeur, le serveur doit
**publier** la fausse clé au journal, et le titulaire de l'adresse la voit à sa prochaine
ouverture.

Durcissement lié, fait dans le même lot : l'appareil ne **certifie** plus la clé de chiffrement
que le serveur annonce pour son compte sans avoir vérifié qu'elle correspond à sa clé privée
(module et exposant). Avant, un serveur qui remplaçait cette clé obtenait de l'appareil
lui-même un certificat valide pour la clé substituée.

**Android.** Le correctif de certification y est arrivé dans la 2.4.1, et les trois contrôles
dans la 2.5.0 (comet-mail-android#34 et #35), avec les mêmes règles et les mêmes messages. Le
code Kotlin est confronté à des vecteurs produits par `client/src/transparence.js` lui-même :
mêmes racines, et exactement les mêmes preuves acceptées.

## Lot 2 : comparer les têtes entre appareils

Un serveur peut montrer un journal à une victime et un autre au reste du monde (**équivoque
ciblée**) : chacun des deux journaux est cohérent avec lui-même, donc aucun des contrôles
ci-dessus ne le voit. Il faut que deux observateurs **comparent** ce qu'ils ont vu.

- **La signature.** L'appareil vérifie la signature Ed25519 de chaque tête et retient la clé du
  serveur à la première. Une autre clé n'est acceptée que par une chaîne de **rotations
  signées**, chacune par la clé précédente, pour ce domaine (`/api/transparence/tete` publie
  désormais `domaine` et `rotations`, la même chaîne que la fédération). Une tête non signée,
  mal signée ou signée par une clé inconnue bloque l'envoi.
- **L'échange.** Chaque message chiffré emporte, dans son contenu chiffré et signé par son
  auteur, la dernière tête signée vue par cet auteur (champ `journal`). Le serveur ne peut ni
  l'ôter ni la changer. Le lecteur la compare à la sienne : même taille et même racine, ou une
  preuve de cohérence de la plus petite vers la plus grande. Une tête reçue cohérente et plus
  récente devient la référence de l'appareil.
- **La preuve.** Deux têtes signées par la même clé qui ne se prolongent pas sont la preuve que
  le serveur a menti. L'appareil la garde (`{type: 'crymios-equivoque-v1', cleServeur,
  tetes}`), l'alerte propose **Copier la preuve**, et n'importe qui la revérifie :

```
node scripts/temoin-transparence.mjs --preuve preuve.json https://crymios.exemple
```

  Même taille et racines différentes se suffisent ; pour deux tailles différentes, le témoin
  demande au serveur la preuve de cohérence, qu'il ne peut pas fournir s'il a montré deux
  journaux. Un serveur qui refuse (taille « hors du journal ») a raccourci le sien : c'est aussi
  une preuve. Même code de sortie que le témoin : `2` quand le serveur a menti.
- **La clé absente** du journal bloque désormais l'envoi, sur un serveur qui tient un journal.
  Le serveur journalise toute clé changée avant de répondre à une demande de preuve : une clé
  qui vient de changer n'est jamais absente.


| Route | Accès | Rôle |
|---|---|---|
| `GET /api/transparence/tete` | public | taille, racine, date, signature, clé du serveur |
| `GET /api/transparence/entrees?debut=&fin=` | public | entrées brutes (1 000 au plus par appel) |
| `GET /api/transparence/coherence?de=&a=` | public | preuve que l'arbre de taille `de` est un préfixe de celui de taille `a` |
| `GET /api/transparence/preuve?email=` | compte | dernière entrée d'une adresse et sa preuve d'inclusion |
| `GET /api/transparence/moi` | compte | toutes les entrées de sa propre adresse |

Le code commun (arbre, preuves, format d'entrée) est `client/src/transparence.js` : le
serveur, le navigateur et le témoin importent **le même fichier**.

## Le témoin

N'importe qui peut surveiller un serveur, sans compte, depuis une autre machine :

```
node scripts/temoin-transparence.mjs https://crymios.exemple --etat temoin.json --complet
```

Il vérifie la signature de la tête, sa cohérence avec la dernière tête vue (gardée dans
`--etat`) et, avec `--complet`, recalcule la racine à partir de toutes les entrées. Avec
`--preuve fichier.json`, il revérifie une preuve d'équivoque copiée depuis une application. Code de
sortie : `0` tout va bien, `1` panne (rien n'est conclu), `2` **le serveur a menti** — les deux
têtes signées sont alors affichées : elles prouvent la falsification à n'importe qui.

## Ce que ce lot ne fait PAS encore

- **Équivoque ciblée, en partie.** Les têtes ne se comparent qu'entre personnes qui
  s'écrivent, avec des applications à jour. Une victime qui ne reçoit aucun message (ou
  seulement d'anciennes versions) n'est pas protégée par l'échange, et un serveur qui isole
  complètement un groupe de personnes peut lui montrer un journal à part. Les témoins ne
  reçoivent pas les têtes des appareils d'eux-mêmes : seule une preuve copiée à la main leur
  parvient. Des témoins qui publient ce qu'ils ont vu, ou des serveurs qui cosignent leurs
  têtes, fermeraient ce trou ; ce n'est pas fait.
- **Lien entre une tête reçue et le serveur.** Une tête reçue n'est comparée que si elle est
  signée par la clé que l'appareil a retenue pour SON serveur : un correspondant d'un autre
  serveur envoie la tête de son propre journal, qui est ignorée.
- **Serveur sans journal ou injoignable.** La vérification est sautée (l'envoi se fait comme
  avant) : c'est ce qui permet à l'application de parler à un serveur pas encore à jour.
- **Correspondants d'autres serveurs.** Leur clé passe par l'attestation signée de leur
  serveur (fédération) ; le journal de leur serveur n'est pas encore consulté.
- **Alias.** Un alias porte la clé de son titulaire : la preuve donnée est celle du titulaire,
  sans le nommer. L'appareil compare alors les clés, pas l'adresse.
- **Ce que révèle le journal public.** Pas d'adresse en clair, mais le **nombre** de comptes,
  la **date** de chaque changement de clé, et une adresse **devinée** peut être confirmée en
  calculant son empreinte. Une empreinte salée par compte (VRF, comme CONIKS) l'empêcherait ;
  elle n'est pas faite.
- **Coût.** Une preuve se calcule à la demande sur tout l'arbre : quelques millisecondes pour
  des milliers de comptes, à mettre en cache au-delà.

## Questions fréquentes

### Le serveur peut-il encore me donner une fausse clé pour un correspondant ?

Il peut essayer, mais il doit alors l'inscrire dans son journal public, sinon votre appareil
refuse d'envoyer. Et dès que ce correspondant ouvre Crymios, son appareil voit dans le journal
une clé qu'il n'a pas créée et l'alerte. La substitution n'est plus silencieuse.

### Que faire si Crymios m'affiche « Journal des clés : quelque chose ne va pas » ?

Si vous venez de changer de mot de passe ou de réinitialiser votre compte sur un autre
appareil, c'est cette nouvelle clé que l'appareil ne connaissait pas encore : reconnectez-vous
et acquittez. Sinon, le serveur a publié une clé à votre nom sans vous : prévenez vos
correspondants et comparez vos numéros de sécurité.

### Comment Crymios repère-t-il un serveur qui montre un journal différent à chacun ?

Chaque message chiffré emporte la dernière version du journal vue par son auteur, signée par le
serveur. L'appareil du lecteur la compare à la sienne. Si les deux versions signées ne peuvent
pas venir du même journal, le serveur a menti : l'alerte « Journal des clés : quelque chose ne
va pas » s'affiche, avec un bouton pour copier la preuve, que le script
`scripts/temoin-transparence.mjs --preuve` revérifie sur n'importe quelle machine.

### Faut-il un compte pour surveiller un serveur ?

Non. La tête, les entrées et les preuves de cohérence sont publiques. Le script
`scripts/temoin-transparence.mjs` se lance depuis n'importe quelle machine, par exemple dans
une tâche planifiée toutes les heures.
