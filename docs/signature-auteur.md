# Signature de l'auteur — protocole v1

Un message chiffré dit **qui peut le lire**. Il ne disait pas **qui l'a écrit** : la ligne
« De » était affirmée par le serveur, et un serveur malveillant (ou compromis) pouvait
fabriquer un message chiffré au nom de n'importe qui, puisque les clés publiques des
destinataires sont publiques. Ce document fixe, à l'octet près, comment l'auteur signe et
comment chaque appareil vérifie. Les quatre clients (web, Android, Entreprise .NET, et le
serveur pour ses tests) l'implémentent à l'identique ; un vecteur commun le vérifie.

Aucune primitive inventée : Ed25519 (RFC 8032), HKDF-SHA256 (RFC 5869), AES-256-GCM.

## 1. La clé d'identité

- Chaque compte a une paire **Ed25519**, tirée au hasard sur l'appareil (graine de 32 octets).
- Elle est **indépendante** de la clé de chiffrement RSA : quand les clés de chiffrement
  tourneront (confidentialité persistante, phase 2), l'identité restera la même.
- Clé publique publiée : **SPKI DER en base64**, soit
  `302a300506032b6570032100` ‖ 32 octets.

### Rangement de la graine

La graine est scellée sous une clé dérivée de la **clé privée RSA** du compte, que seul un
appareil déverrouillé détient :

```
cleSceau = HKDF-SHA256(IKM  = max(p,q) ‖ min(p,q),      // facteurs premiers RSA, chacun
                                                        // gros-boutiste sans zéro de tête
                       sel  = UTF-8("comet-signature-v1"),
                       info = UTF-8("comet/v1/sceau-cle-signature"),
                       L    = 32)
enveloppe = {"v":1,"iv":"<12 octets b64>","data":"<AES-256-GCM(cleSceau, iv, graine,
             AAD = UTF-8("comet-cle-signature-v1")) b64>"}
```

- Le serveur garde l'enveloppe mais **ne peut ni la lire ni en fabriquer une** : sans les
  facteurs premiers, pas de `cleSceau`, et AES-GCM refuse toute enveloppe qui n'en vient pas.
- **Pourquoi p et q, et pas l'exposant privé `d`.** `d` n'est pas unique : `e⁻¹ mod φ(n)` et
  `e⁻¹ mod λ(n)` déchiffrent tous deux. Le navigateur, Node et Android rendent le `d` stocké
  dans la clé ; .NET sous Windows (CNG) le **recalcule** à l'export. Une enveloppe scellée
  sur un téléphone ne s'ouvrait donc pas sur le poste Entreprise — le vecteur commun l'a
  montré. Les facteurs premiers, eux, sont uniques pour une clé donnée.
- Changer de mot de passe ou passer au KDF v2 ne touche pas la clé RSA : l'enveloppe reste
  valable telle quelle.
- Un appareil qui ouvre l'enveloppe recalcule la clé publique depuis la graine et **refuse**
  la paire si elle diffère de la clé publiée.

## 2. Ce que le serveur stocke et distribue

| Où | Quoi |
|---|---|
| `users.sign_public_key`, `users.enc_sign_key` | clé publique et enveloppe |
| `POST /api/users/cle-signature` `{publicKey, enveloppe}` | 201 si aucune ; 200 si identique ; 409 `cle_signature_existe` sinon |
| `GET /api/auth/me` | `signPublicKey`, `encSignKey` |
| `GET /api/users/keys?signature=1` | `{ keys, signatureKeys }` (sans le paramètre : réponse d'avant, inchangée) |
| vues de courrier (`from`) | `signPublicKey` de l'expéditeur |

Quand la clé RSA d'un compte est **remplacée** (réinitialisation du mot de passe,
« remplacer la clé »), la clé de signature est effacée : l'appareil en crée une neuve, et
les correspondants voient « clé changée ». C'est voulu — une identité perdue ne se
reconstitue pas en silence.

## 3. Le message signé

Le contenu en clair d'un message est un objet JSON `O` (`subject`, `body`, `attachments`…).
L'expéditeur :

1. sérialise `O` **une fois** : `I` = le texte JSON obtenu ;
2. calcule `lecteurs` = les adresses pour lesquelles il enveloppe la clé du message (celles
   qui pourront le lire), en minuscules, sans doublon, triées par ordre des unités de code ;
   aucune ne contient `,` ni de saut de ligne ;
3. prend `date` = l'heure d'envoi, ISO-8601 UTC à la milliseconde (`2026-11-20T12:00:00.000Z`) ;
4. signe en Ed25519 les octets UTF-8 de

```
comet-signature-v1\n<lecteurs joints par ",">\n<date>\n<I>
```

5. chiffre l'objet `O` augmenté d'un membre `signe` :

```json
{ "subject": "…", "body": "…", "attachments": [],
  "signe": { "v": 1, "lecteurs": ["…"], "date": "…", "cle": "<SPKI b64>",
             "contenu": "<I>", "sig": "<64 octets b64>" } }
```

Les membres de `O` restent au premier niveau : une **ancienne application** affiche le
message comme avant et ignore `signe`. Une application à jour affiche ce que contient
`contenu` (le texte signé), jamais les copies du premier niveau.

La signature est **à l'intérieur** du chiffré : le serveur ne voit pas qui a signé quoi de
plus que ce qu'il sait déjà, et ne peut pas l'ôter sans casser AES-GCM. Les pièces jointes
sont couvertes : leur clé AES est dans `I`, et AES-GCM authentifie leur contenu.

## 4. Vérification sur l'appareil du destinataire

L'appareil retient, par adresse, la clé de signature qu'il a vue (`adresse → cle`, au
premier message valide dont la clé est celle de l'annuaire). Puis :

| Cas | Affichage |
|---|---|
| `signe` présent, signature valide, `cle` = clé de l'annuaire = clé retenue, lecteur ∈ `lecteurs` | **Signé par l'expéditeur** (et « vérifié » si le numéro de sécurité v2 a été comparé) |
| signature valide, mais le lecteur ∉ `lecteurs` (et n'est pas l'expéditeur) | orange : signé, mais ne vous était pas adressé (transféré) |
| `signe` absent, l'appareil ne connaît aucune clé de signature pour l'expéditeur | gris : non signé (ancienne application, message système) |
| `signe` absent alors que l'appareil a retenu une clé pour l'expéditeur | orange : **non signé, alors que cette personne signe ses messages** |
| signature invalide, `signe` mal formé, ou `cle` ≠ clé de l'annuaire / clé retenue | **rouge : ne pas faire confiance à ce message** |

La dernière ligne est le cœur du dispositif : un serveur qui fabrique un message au nom de
quelqu'un ne peut pas le signer avec sa clé. Il peut seulement publier une **autre** clé
pour cette personne — l'appareil qui a retenu la vraie le voit ; les autres le voient en
comparant le numéro de sécurité.

## 5. Numéro de sécurité v2

Même calcul que la v1 (`server/src/federation/PROTOCOLE.md`), avec l'octet de version `1`
au lieu de `0`, et pour clé la concaténation **RSA SPKI ‖ Ed25519 SPKI**. Il n'est utilisé
que lorsque les **deux** correspondants ont une clé de signature ; sinon la v1 reste
affichée. Une marque « vérifié » porte désormais sur le couple de clés : passer en v2
demande de comparer à nouveau.

### 5 bis. Vérifier en personne par QR code (07/12/2026)

Sous le numéro de sécurité, « Afficher mon code » montre un QR code, et « Scanner son code »
lit celui du correspondant (détecteur de QR intégré au navigateur, là où il existe : Chrome
et Edge sur Android et macOS, Safari récent ; ailleurs, « Coller son code » accepte le texte).
Le code (`client/src/verification-qr.js`) porte **les deux moitiés** : l'empreinte de MES
clés, et celle des clés que MON appareil voit pour l'autre. Qui le scanne vérifie les deux :
une substitution dans un seul sens suffit à le faire échouer, avec un message qui dit
lequel. Réussi, il marque le correspondant comme vérifié sur cet appareil ; chacun scanne le
code de l'autre pour être vérifié des deux côtés.

Empreinte : SHA-256 de `crymios-empreinte-v1
<adresse>
<clé RSA>
<clé de signature>`,
tronquée à 128 bits ; la clé de signature ne compte que si les deux en ont une (même règle
que le numéro v2). Le code ne contient que des adresses et des empreintes : rien de secret.

Limite dite telle quelle : l'application de bureau sous Windows n'a pas de détecteur de QR
intégré ; il faudrait une bibliothèque de décodage (jsQR, par exemple), pas encore ajoutée.
Le collage et le numéro de 60 chiffres restent disponibles.

## 6. Limites de la v1

- **Boîtes partagées** : un envoi « depuis » une boîte n'est pas signé (la boîte n'a pas
  encore d'identité Ed25519 propre à partager entre membres). Affiché « non signé ».
- **Canaux d'équipe** : non signés ; ils relèvent de MLS (phase 2).
- **Premier contact** : la clé de l'annuaire est crue (TOFU) tant que le numéro de sécurité
  n'est pas comparé — comme pour le chiffrement.
- **Fédération** : l'attestation d'un serveur distant porte aussi la clé de signature
  (texte `comet-cle-v2`, §7) ; un serveur qui ne la connaît pas encore donne la v1 seule.

## 7. Fédération

L'enregistrement de clé d'un compte distant gagne un champ et une seconde attestation :

```
comet-cle-v2\n<adresse>\n<clé RSA>\n<clé de signature ou vide>\n<date>
```

`signature` (v1) reste fournie pour les serveurs anciens ; `signature2` couvre la v2.

## 8. Phase 2 : confidentialité persistante (non faite)

Avec une identité stable, les clés de chiffrement peuvent tourner : une nouvelle paire de
chiffrement à intervalle fixe, **signée par la clé d'identité** (le destinataire refuse
une clé de chiffrement non signée par l'identité qu'il a retenue), les anciennes clés
privées effacées après une durée de rétention. Une clé volée n'expose alors que la
période en cours. Pour les canaux d'équipe et les boîtes partagées : MLS (RFC 9420), via
une bibliothèque éprouvée, jamais une implémentation maison.
