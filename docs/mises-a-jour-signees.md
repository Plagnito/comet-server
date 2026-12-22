# Mises à jour signées (application de bureau et box maison)

L'application de bureau se met à jour toute seule en demandant les fichiers au serveur
Comet qu'elle utilise. Ce serveur n'est qu'un relais : l'application n'installe un
fichier que si sa **signature Ed25519** correspond à la clé publique qu'elle embarque,
`desktop/cle-mises-a-jour.pem`. Un serveur compromis, ou mal choisi, ne peut donc pas
faire installer autre chose que ce que la construction a signé.

## Ce qui est signé

Pour chaque installateur : un en-tête fixe, la **version**, la **plateforme** (`win32`,
`linux`) et l'**empreinte SHA-512** du fichier. L'application recalcule l'empreinte sur
le fichier téléchargé, et refuse :

- un fichier sans signature, ou dont la signature ne correspond pas ;
- un installateur authentique annoncé sous une autre version ou servi à une autre
  plateforme ;
- une version égale ou antérieure à celle installée, même authentique (pas de retour
  vers une version vulnérable).

Un fichier refusé est effacé et n'est jamais installé. La vérification est dans
`desktop/maj-signee.cjs`, testée par `server/test/maj-signee.test.js`.

macOS : seul un `.dmg` est construit, sans archive de mise à jour ; l'application macOS
ne se met pas à jour toute seule.

## Signer une construction

La signature s'ajoute aux fichiers de canal produits par electron-builder
(`latest.yml`, `latest-linux.yml`) sous la forme d'une ligne `cometSignature: …` :

```bash
node scripts/signer-mises-a-jour.mjs release --cle chemin/vers/cle-privee.pem
```

ou avec la clé dans la variable `COMET_UPDATE_SIGNING_KEY` (contenu PEM), comme le fait
la construction automatique. Le script revérifie chaque signature avec la clé publique
de l'application et s'arrête si la clé secrète ne lui correspond pas.

## Distribuer sa propre application

Si vous construisez et distribuez vos propres installateurs, générez votre paire de
clés et remplacez `desktop/cle-mises-a-jour.pem` par votre clé publique :

```bash
node -e "const c=require('crypto');const k=c.generateKeyPairSync('ed25519');console.log(k.privateKey.export({type:'pkcs8',format:'pem'}));console.log(k.publicKey.export({type:'spki',format:'pem'}))"
```

Gardez la clé privée hors du dépôt, et sauvegardez-la : sans elle, plus aucune mise à
jour ne sera acceptée par les applications déjà installées, qui devront être
réinstallées à la main.

## Limite

Une application installée avant l'arrivée de cette vérification fait sa prochaine mise
à jour avec l'ancien code, qui ne vérifie rien. Les mises à jour suivantes sont
vérifiées.

## La box maison

Une box maison installée sous Linux (deploy/installer-box.sh) se met à jour seule, avec la
**même clé de publication**, mais pas le même message signé : un en-tête distinct
(`comet-box-maj-v1`) fait qu'une signature d'installateur de bureau ne vaut rien pour une box,
et inversement.

**Ce qui est signé.** Le central fabrique l'archive de la box lui-même, à la volée : deux
archives du même code ne sont jamais identiques à l'octet. On signe donc la **liste des
fichiers** avec l'empreinte SHA-256 de chacun, la **version** (le commit) et un **numéro de
série** (l'heure du commit). La liste vient de `server/src/services/contenu-box.js`, lu à la
fois par le central (l'archive) et par la construction (la signature).

**Qui signe.** Le flux `.github/workflows/box-signature.yml`, à chaque envoi sur `main` :
`node scripts/signer-box.mjs --publier` signe avec `COMET_UPDATE_SIGNING_KEY`, revérifie avec
`desktop/cle-mises-a-jour.pem` et dépose `<commit>.json` sur la branche `box-signatures`. Le
central lit ce fichier avec son jeton GitHub et le relaie (`GET /api/box/maj`) ; il ne peut ni
le fabriquer ni le modifier. Un serveur auto-hébergé qui signe ses propres versions les dépose
dans le dossier `COMET_BOX_SIGNATURES`.

**Ce que la box vérifie** (`server/box/maj.js`, minuteur systemd `comet-box-maj.timer`,
environ une fois par heure) :

- la signature, avec la clé posée à l'installation dans `/etc/comet-box/cle-maj.pem` ;
- une série strictement supérieure à celle installée (pas de retour vers une version
  ancienne, même authentique) ;
- **chaque fichier** de l'archive contre la liste signée, à l'octet ; un fichier absent de la
  liste n'est jamais écrit, un chemin qui sortirait du dossier de la box est refusé ;
- après l'échange des dossiers et le redémarrage, que la box tient 45 s sans redémarrage
  automatique ; sinon l'ancien code revient et la version n'est plus retentée.

Les dépendances ne sont réinstallées (`npm ci`) que si `package-lock.json` a changé ; ce
fichier fait partie de la liste signée, et il fixe l'empreinte de chaque dépendance.

**Ce que ça ne couvre pas.** L'installation elle-même (`curl … | sudo bash`) fait confiance
au serveur qui sert le script : c'est elle qui pose la clé. Relancer l'installation à la main
reste possible à tout moment, et repart de ce qu'elle installe. Une version que la
construction n'a pas (encore) signée n'est pas installée : la box l'écrit dans son journal
(`journalctl -u comet-box-maj`) et attend la suivante. La box sous Windows
(`installer-box.ps1`) ne se met pas encore à jour seule.

Désactiver : relancer l'installation avec `--sans-maj-auto` (`--maj-auto` la rétablit).
Forcer une passe : `sudo systemctl start comet-box-maj`.
