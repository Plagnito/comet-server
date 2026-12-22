# Relais de courrier personnel

Recevez le courrier de **votre nom de domaine** (`vous@votredomaine.fr`) dans Crymios, sans
serveur à garder allumé. Le relais s'installe dans **votre** compte Cloudflare. Il chiffre chaque
message dès son arrivée, le garde le temps que vos appareils le copient, puis l'efface.

> **En essai.** Il faut une version de l'application de bureau qui contient l'écran **Paramètres →
> Mon domaine** ; elle n'est pas encore publiée. Utilisez **un domaine qui ne reçoit pas de courrier
> important**. Pour l'instant, on reçoit seulement : on ne peut pas répondre depuis son domaine.

## Avant de commencer

| Il vous faut | Où le trouver |
|---|---|
| Un nom de domaine | chez le vendeur où vous l'avez acheté |
| Un compte Cloudflare gratuit | [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) |
| Votre domaine ajouté à Cloudflare | bouton **Add a domain**, puis suivez les étapes |
| L'application de bureau Crymios | page **Télécharger** de votre serveur Crymios |

**Votre domaine reçoit déjà du courrier ?** Le relais prend la place de la messagerie actuelle :
les nouveaux messages n'y arriveront plus. Crymios vous le dit avant, et garde les anciens réglages
pour revenir en arrière.

## Installer avec l'assistant

Ouvrez **Paramètres → Mon domaine**.

1. Cliquez sur **Se connecter à Cloudflare**. Votre navigateur s'ouvre : choisissez votre compte,
   puis acceptez. **Vous devez voir** « C'est fait » dans le navigateur, et vos domaines dans Crymios.
2. Choisissez votre domaine. **Vous devez voir** la liste de ce qui va changer. Rien n'a encore bougé.
3. Cliquez sur **Installer**. La première fois, comptez une à deux minutes. **Vous devez voir**
   « C'est installé ».
4. Écrivez à une adresse de votre domaine depuis une autre boîte (Gmail, par exemple). Le message
   doit apparaître dans votre boîte de réception.

Si une étape échoue, l'écran dit pourquoi, et votre ancienne messagerie est remise en place.
Recommencer reprend l'installation. Crymios rend l'accès à votre compte Cloudflare dès qu'il a fini.

**L'écran ne propose pas « Se connecter à Cloudflare » ?** Votre version de l'application n'a pas
encore l'assistant : suivez l'installation à la main.

## Installer à la main

Il vous faut en plus [Node.js](https://nodejs.org) 22 ou plus récent, votre code d'installation
(**Paramètres → Mon domaine**, bouton **Copier le code**) et, si le domaine reçoit déjà du courrier,
vos enregistrements **MX** actuels, notés quelque part.

### 1. Poser le relais

Dans le dossier `relais-courrier`, lancez ces trois commandes, l'une après l'autre :

```
npm install
```
```
npx wrangler login
```
```
npx wrangler deploy
```

La deuxième ouvre votre navigateur : acceptez l'accès.

**Vous devez voir** une adresse qui finit par `workers.dev`. Ouvrez-la : la page dit
« Il manque le code d'installation ». C'est normal.

### 2. Donner votre code

```
npx wrangler secret put CODE_INSTALLATION
```

Collez votre code, puis appuyez sur Entrée. Ce code ne contient que des clés publiques : il permet
de chiffrer pour vous, pas de vous lire.

**Vous devez voir**, en rechargeant la page du relais : « Le relais est prêt ».

### 3. Le brancher à Crymios

Dans **Paramètres → Mon domaine**, collez l'adresse du relais (celle qui finit par `workers.dev`),
puis cliquez sur **Brancher**.

**Vous devez voir** : « Le relais est branché. Il n'a encore reçu aucun message. »

### 4. Lui envoyer le courrier du domaine

Sur le site de Cloudflare :

1. ouvrez **Email Service**, puis **Email Routing** ;
2. choisissez votre domaine avec **Onboard Domain** et acceptez les enregistrements proposés ;
3. dans les règles, activez **Catch-all**, action **Send to a Worker**, et choisissez
   `crymios-courrier`.

« Catch-all » veut dire « toutes les adresses » : `contact@`, `lea@` et les autres arrivent au
même endroit.

**Vous devez voir** la règle marquée active. Comptez quelques minutes, parfois quelques heures, pour que le
changement soit connu partout.

### 5. Vérifier

Écrivez à votre nouvelle adresse depuis une autre boîte (Gmail, par exemple). Aucun message d'erreur
ne doit vous revenir, et le message doit apparaître dans votre boîte de réception. L'application
regarde toutes les deux minutes ; **Relever maintenant** évite d'attendre.

**Vous devez voir**, dans **Mon domaine** : « Votre domaine reçoit son courrier ici. »

## Si ça ne marche pas

| Ce que vous voyez | Pourquoi | Que faire |
|---|---|---|
| « Il manque le code d'installation » | l'étape 2 n'est pas faite | refaites l'étape 2 |
| « Le code d'installation est incomplet » | il a été coupé en le copiant | recopiez-le en entier, puis refaites l'étape 2 |
| Cloudflare : « Non-Cloudflare MX records exist » | une ancienne messagerie est encore branchée | notez les anciens enregistrements **MX**, supprimez-les, recommencez l'étape 4 |
| L'expéditeur reçoit « Adresse inconnue » | vous avez retiré « toutes les adresses » | ajoutez l'adresse dans **Mon domaine** |
| L'expéditeur reçoit « Message trop gros » | plus de 25 Mo | voir « Les limites » |
| « Ce relais est installé pour un autre compte Crymios » | le code vient d'un autre compte | refaites l'étape 2 avec le code de ce compte |
| « Votre clé Crymios a changé » | vous avez une nouvelle clé de chiffrement | refaites l'étape 2 avec le nouveau code |
| Rien n'arrive, aucune erreur | le changement n'est pas encore connu partout | attendez une heure, puis réessayez |

Une installation à moitié faite ne perd pas de courrier : le relais demande à l'expéditeur de
réessayer plus tard.

## Mettre à jour, revenir en arrière

- **Mettre à jour**, à la main : récupérez la nouvelle version, puis `npx wrangler deploy`. Le code et le
  courrier en attente sont gardés.
- **Revenir à l'ancienne messagerie** : relevez d'abord tout votre courrier dans Crymios, désactivez
  Email Routing pour ce domaine, puis remettez vos anciens enregistrements **MX**. Si l'assistant a
  fait l'installation, **Mon domaine** les affiche.
- **Supprimer le relais** : `npx wrangler delete`. Le courrier pas encore relevé est perdu.

## Les limites

- **Taille** : 25 Mo par message, le maximum de Cloudflare. Un fichier joint grossit d'un tiers
  pendant le transport : comptez environ 18 Mo de pièces jointes.
- **Place** : 4 Go de courrier en attente (`PLACE_MAX_MO`). Au-delà, les expéditeurs réessaient.
- **Envoi** : ce relais reçoit seulement. L'envoi viendra séparément.

## Questions fréquentes

### Qui peut lire mon courrier ?

Vos appareils. Le relais n'a que votre clé publique : il chiffre et ne sait pas relire. Un message
envoyé depuis Gmail ou Outlook arrive toutefois en clair chez Cloudflare, qui le voit passer avant
que le relais ne le chiffre. Les serveurs de Crymios ne sont pas sur ce chemin.

### Et si on me vole mon compte Cloudflare ?

Le voleur pourrait détourner les messages à venir, pas lire ceux déjà chiffrés. Activez la double
authentification de Cloudflare.

### Plusieurs personnes peuvent-elles utiliser le même domaine ?

Oui. La personne invitée vous envoie son code d'installation ; vous l'ajoutez dans **Mon domaine**,
« Partager le domaine avec quelqu'un », puis vous lui donnez une adresse. Chacune a sa clé, et même la
personne qui a installé le relais ne peut pas relever le courrier des autres.

### Que se passe-t-il si je n'allume aucun appareil pendant un mois ?

Le courrier attend. Un message que personne n'a copié n'est jamais effacé.

### Où est mon courrier une fois relevé ?

Sur votre PC, chiffré, dans le dossier « Courrier-local » de l'application, et nulle part ailleurs :
copiez ce dossier de temps en temps. Un second PC branché au même relais garde sa propre copie des
messages suivants.
