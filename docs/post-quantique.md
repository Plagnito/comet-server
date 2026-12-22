# Clé post-quantique X-Wing (étapes 1 et 2, 03/12/2026)

## Pourquoi

Chaque compte Crymios a une clé RSA-OAEP 2048 bits : elle enveloppe la clé AES de chaque
contenu chiffré (courrier, pièces jointes, agenda, tâches, canaux, contacts, coffre…). RSA est
sûr aujourd'hui, mais un ordinateur quantique suffisamment grand le casserait. Le risque est
« enregistrer maintenant, déchiffrer plus tard » : quelqu'un qui garde aujourd'hui des contenus
chiffrés pourrait les ouvrir le jour où une telle machine existera. Les recommandations
publiques (NIST) déconseillent RSA-2048 après 2030 et l'interdisent après 2035.

## Ce qui est fait

- **Une seconde clé par compte : X-Wing** (X25519 + ML-KEM-768, draft-connolly-cfrg-xwing-kem).
  C'est un hybride : il reste sûr tant que l'UNE de ses deux moitiés tient. Une faiblesse
  découverte dans ML-KEM ne ferait pas tomber sous le niveau de X25519 ; un ordinateur
  quantique qui casse X25519 bute sur ML-KEM.
- **Tirée sur l'appareil**, au premier passage d'un appareil à jour (`auth.jsx`,
  `preparerClePQ`). Sa graine (32 octets) est scellée dans **la même enveloppe** que la clé
  RSA (`enc_private_key`, champ `pq`), par la clé dérivée du mot de passe. Ce scellement est
  symétrique (AES-GCM 256) : un ordinateur quantique n'y change rien.
- **Certifiée par l'identité Ed25519** du compte : « crymios-cle-pq-v1 \n clé RSA \n clé
  X-Wing ». Un appareil n'utilise la clé X-Wing d'un destinataire que si ce certificat est
  valable (`noterClesPQ`) : sans quoi le serveur pourrait glisser sa propre clé et tout lire.
- **Utilisée automatiquement** : `encryptMessage`, `wrapKeyFor` enveloppent en X-Wing
  (`xw1:` + base64) pour tout destinataire dont la clé est retenue, en RSA sinon.
  `decryptMessage` et `unwrapKey` ouvrent les deux formats. Les écrans n'ont pas changé.
- **Où les clés des destinataires sont retenues** : la rédaction (avec la vérification des
  identités), l'agenda et les tâches, le canal « Général », et sa propre clé pour tout ce
  qu'on chiffre pour soi (contacts, notes, coffre…).
- **Garde-fous serveur** : `PUT /api/users/cle-pq` vérifie le certificat contre les clés
  actuelles du compte, refuse une enveloppe sans la graine (`pq_manquant`) et le remplacement
  d'une clé publiée (`cle_pq_existe`). Un changement de mot de passe dont l'enveloppe a perdu
  la graine est refusé (`garderGrainePQ`) : ce qui a été chiffré pour elle resterait sinon
  illisible partout. Remplacer la clé RSA ou l'identité efface la clé X-Wing publiée
  (déclencheur `cle_pq_suit_les_cles`), et les correspondants repassent sur RSA.

## Étape 2 : les contenus déjà stockés

À chaque ouverture d'un appareil à jour, une fois la clé X-Wing prête, `client/src/migration-pq.js`
reprend en arrière-plan les clés de ce compte encore enveloppées en RSA, par lots
(`GET /api/cles-pq`) : courriers (`message_keys`), coffre (`vault_entries`, `vault_pending`),
canaux (`channel_members`), boîtes partagées (`shared_mailbox_members`), agenda et tâches
(`events`, `event_exceptions`, `tasks`, enveloppe `chiffre`). Pour chacune, l'appareil l'ouvre
avec sa clé RSA, la ré-enveloppe pour sa clé X-Wing, **vérifie qu'il sait rouvrir la nouvelle
et qu'elle redonne la même clé**, puis l'envoie (`POST /api/cles-pq`). Les contenus eux-mêmes
ne changent pas.

Le serveur ne remplace une clé que si elle est toujours celle que l'appareil a lue (deux
appareils en même temps, une écriture entre-temps : la seconde ne fait rien), seulement par
une enveloppe X-Wing, et seulement les clés de CE compte. Une clé qui ne s'ouvre pas est
laissée telle quelle ; ce qui reste est repris à l'ouverture suivante.

Limite : la **box maison** garde sa copie des anciennes clés de courrier jusqu'à ce que le
message change (elle ne reprend une clé qu'avec son message). Elle est chez l'utilisateur, pas
chez nous ; la faire tout relire serait une resynchronisation complète du courrier.

## Android (03/12/2026, comet-mail-android#25)

L'application Android lit et écrit au format X-Wing (`XWing.kt`, assemblé à partir de
BouncyCastle et vérifié contre des vecteurs produits par ce client web). Elle retrouve la
graine dans l'enveloppe du mot de passe et la garde en re-scellant, la conserve dans le magasin
du téléphone pour le service de relève, et n'utilise la clé X-Wing d'un destinataire que si son
identité l'a certifiée. Une version de l'application antérieure à cette mise à jour n'ouvre pas
les contenus `xw1:`. L'application ne crée pas elle-même la clé X-Wing d'un compte et ne
ré-enveloppe pas les anciens contenus : c'est le premier appareil web ou de bureau à jour qui le
fait ; un téléphone connecté avant cela invite à se reconnecter.

## Alerte si un correspondant perd sa clé post-quantique (07/12/2026)

Chaque appareil retient les adresses pour qui il a déjà chiffré en X-Wing
(`comet.cles.pq.vues`, à côté des clés certifiées). Si, plus tard, le serveur ne présente
plus de clé X-Wing certifiée pour l'une d'elles (retrait, appareil ancien, clé RSA
remplacée… ou serveur qui la cache pour forcer RSA seul), l'envoi demande confirmation : le
message ne serait protégé que par RSA, qu'un ordinateur quantique futur pourrait ouvrir.
Pas de fausse alerte quand la clé est déjà retenue par la liste des clés X-Wing
(`/api/cles-pq`) : le message partira bien en X-Wing. Contrôle dans
`verifierClesDestinataires` (`pqVue`, `pqCertifiees`), testé dans
`server/test/post-quantique.test.js`.

## Ce qui n'est PAS encore fait (étapes suivantes)

- **Fédération** : les correspondants d'autres serveurs restent en RSA.
- **Boîtes partagées, sauvegardes de la box, graine de l'identité de signature** : encore RSA.
- **Signatures** (Ed25519) : leur remplacement post-quantique (ML-DSA) est un chantier à part,
  moins urgent, car une signature ne se casse pas après coup sur des données déjà enregistrées.
- **Retrait du serveur** : il peut ne pas transmettre la clé X-Wing d'un destinataire ; on
  retombe alors sur RSA (la confidentialité d'aujourd'hui), sans alerte. Il ne peut pas en
  substituer une (certificat).

## Bibliothèque

`@noble/post-quantum` (préréglage `ml_kem768_x25519`, version figée). Elle n'a pas encore
été auditée par un tiers (seulement par son auteur, en avril 2026) : c'est la raison principale
de choisir un hybride. Les navigateurs n'offrent pas encore ML-KEM dans WebCrypto (essai Chrome
150 à 154 au 03/12/2026) ; quand ce sera le cas, `envelopper` et `desenvelopper` dans
`client/src/crypto.js` sont les deux seuls endroits à changer.
