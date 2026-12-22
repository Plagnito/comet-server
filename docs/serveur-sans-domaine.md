# Serveur sans domaine (chantier E4) — conception

> État au 07/12/2026 : **conçu, pas construit.** Ce document décrit l'architecture retenue,
> ce qui existe déjà et peut être repris, les lots, et les décisions qui restent à prendre.

## Le but

Aujourd'hui, héberger son propre serveur Crymios (`@plagnito/crymios-server`) suppose un nom
de domaine, un certificat HTTPS et un port ouvert sur la box Internet. C'est le principal
obstacle pour quelqu'un qui n'est pas administrateur réseau.

Avec E4, un serveur installé chez soi doit être joignable **sans domaine, sans certificat et
sans ouvrir de port**, par les applications natives (bureau, Android). Le navigateur, lui,
garde besoin de HTTPS : il ne sait pas vérifier un serveur par sa clé.

## Ce qui existe déjà (la box maison)

La box maison fait déjà presque tout ce dont E4 a besoin :

- **un canal chiffré Noise XX** (`client/src/noise.js`) entre l'appareil et la box : la box
  répond (`server/box/index.js`, « Sessions du canal »), l'appareil initie
  (`client/src/canalbox.js`) ;
- **deux transports** pour ce même canal : le relais du central (`/api/box/canal`, il ne voit
  que des trames chiffrées) et le réseau local (`ws://<box>:4799/canal`), que l'application
  de bureau prête au navigateur par son pont (`desktop/canal-local.cjs`) ;
- **la reconnaissance par la clé** : la box affiche un code, l'appareil le compare puis
  certifie la clé de la box avec l'identité Ed25519 du compte ;
- **des requêtes d'API dans le canal** : `client/src/boxcanal-app.js` fait passer les lectures
  et modifications du courrier par le canal (`definirTransportBox` dans `api.js`).

Ce qui manque pour un serveur complet : ce n'est plus une boîte aux lettres annexe du compte
mais **le** serveur du compte, y compris l'inscription, la connexion et l'interface elle-même.

## L'architecture retenue

```
  application de bureau                     relais (interchangeable)            serveur chez soi
  ┌───────────────────────────┐            ┌──────────────────────┐          ┌──────────────────┐
  │ fenêtre ← http://127.0.0.1 │            │ apparie par clé      │          │ crymios-server   │
  │ pont local (Electron)  ───────Noise XX──────────────────────────────────►│ répondeur Noise  │
  │  HTTP + WebSocket tunnelés │  (trames  │ ne voit que des      │ ◄────────│ connexion        │
  └───────────────────────────┘  chiffrées)│ trames chiffrées     │ sortante │ sortante, aucun  │
                                            └──────────────────────┘          │ port ouvert      │
                                                                              └──────────────────┘
```

1. **Le serveur ouvre une connexion SORTANTE** vers un ou plusieurs relais et s'y annonce par
   l'empreinte de sa clé statique Noise. Aucun port n'est ouvert chez soi.
2. **Le relais apparie** un appareil qui demande « l'empreinte X » avec le serveur qui
   l'annonce, puis recopie les trames dans les deux sens. Il ne voit ni le contenu ni les
   identifiants ; il voit des adresses IP et des volumes.
3. **L'application de bureau ouvre un pont local** (`http://127.0.0.1:<port>`) : la fenêtre
   charge l'interface habituelle depuis ce pont, qui fait passer chaque requête HTTP et chaque
   WebSocket dans le canal Noise. L'interface web n'a presque rien à savoir : pour elle, le
   serveur est à une adresse locale.
4. **La confiance** vient de la clé, pas d'un certificat : l'adresse d'un serveur sans domaine
   est son empreinte (`crymios:<empreinte>@<relais>`), donnée par l'assistant `init` sous
   forme de texte et de QR code. Un relais qui se ferait passer pour le serveur échoue à la
   poignée de main Noise.

C'est le modèle de Syncthing (identifiants d'appareil + relais publics) appliqué à un serveur.

## Les lots

| Lot | Contenu | Réutilise |
|---|---|---|
| E4.1 | Répondeur Noise dans `crymios-server` : HTTP tunnelé (requêtes et réponses en trames), clé statique générée par `init`, empreinte affichée | répondeur de la box |
| E4.2 | Protocole de relais générique (annonce, appariement par empreinte, limites de débit) ; un relais de référence publié en paquet séparé | `/api/box/canal` |
| E4.3 | Pont local dans l'application de bureau : serveur `127.0.0.1`, tunnel HTTP, puis WebSocket (temps réel, visio) ; écran « Choisir mon serveur » qui accepte une adresse `crymios:` | `canal-local.cjs` |
| E4.4 | Android : même tunnel dans l'application native | `Canal` Android de la box |
| E4.5 | Plusieurs relais par serveur (repli), et connexion directe sur le réseau local quand l'appareil est à la maison | transport local de la box |

E4.1 à E4.3 suffisent pour un premier usage réel : un serveur sur un vieux PC, utilisé depuis
l'application de bureau, n'importe où.

## Ce qu'il faut décider avant de construire

- **Qui fait tourner les relais.** Le central de Plagnito peut en être un (il relaie déjà pour
  la box), mais le plan est qu'il n'en soit pas le seul : relais publiés par d'autres
  instances, ou relais chez un proche. Un relais coûte de la bande passante.
- **Le courrier venu d'Internet.** Un serveur sans domaine n'a pas d'enregistrement MX : il ne
  reçoit **pas** de courriel ordinaire. Il garde la messagerie Crymios entre comptes, la
  fédération (si son relais la transporte) et l'envoi par un relais SMTP (`docs/relais-envoi.md`).
  À dire clairement à l'installation.
- **La fédération.** Les autres serveurs le joindraient par le même relais ; le protocole de
  fédération actuel suppose un domaine HTTPS. À adapter, ou à exclure de E4.
- **Le navigateur.** Sans domaine, pas d'accès depuis un navigateur. Accepté par le plan.

## Ce qu'on ne promettra pas

- Le relais voit **qui parle à quel serveur et combien**, pas quoi. C'est moins qu'aujourd'hui
  (le serveur central voit tout le trafic HTTPS déchiffré), mais ce n'est pas rien.
- Un relais en panne rend le serveur injoignable de l'extérieur tant qu'aucun autre relais
  n'est configuré (E4.5).

## Questions fréquentes

### Peut-on héberger Crymios chez soi sans nom de domaine ?

Pas encore. C'est le chantier E4, conçu mais pas construit au 07/12/2026. Aujourd'hui, un
serveur Crymios personnel a besoin d'un domaine et de HTTPS ; une box maison, elle, n'en a
pas besoin, car elle passe par un canal chiffré relayé.

### Le relais pourra-t-il lire le courrier ?

Non. Il recopie des trames chiffrées de bout en bout entre l'application et le serveur (Noise
XX) ; la clé du serveur est vérifiée par l'application. Il voit les adresses IP, les heures et
les volumes échangés.

### Un serveur sans domaine recevra-t-il des courriels de Gmail ou d'Outlook ?

Non : recevoir du courriel ordinaire exige un enregistrement MX, donc un domaine. Il pourra en
envoyer par un relais SMTP, et échanger avec les autres comptes Crymios.
