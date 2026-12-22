# Comet security model

What end-to-end encryption protects in Comet, what it does not, and the cryptographic
decisions that are deliberately left open. Written for administrators and for anyone
deciding whether Comet fits their threat model.

## The short version

- The server stores and carries encrypted mail, team chat and the password vault **without
  being able to read them**. Keys are generated and used in the browser or the desktop app.
- The server **distributes public keys**, and the "From" line of a message between accounts
  is **asserted by a server**, not signed by the sender. Comparing the safety number with
  your correspondent is what turns "the server says this is Dominique's key" into a
  verified fact.
- Account keys are **static**: someone who later obtains an account's private key can read
  that account's past encrypted mail that is still stored. There is no forward secrecy yet.

## Keys and encryption

| Item | Algorithm | Where the secret lives |
|---|---|---|
| Account key pair | RSA-OAEP 2048, SHA-256 | Generated in the browser. The private key is stored on the server **wrapped** by a key derived from the password on the device (PBKDF2-SHA-256, 600 000 iterations, then HKDF and AES-GCM — see "The password and the server" below). Accounts created before this scheme used PBKDF2 250 000 directly and are migrated at their next sign-in. |
| Message | AES-256-GCM, fresh key per message | The message key is wrapped with RSA-OAEP for each reader. |
| Team channel | AES-256-GCM channel key | Wrapped for each member. |
| Shared mailbox | Its own RSA key pair, private key under an AES "box key" | Box key wrapped for each member. |
| Server identity (federation) | Ed25519 | On the server, sealed with the server secret. |

After sign-in, the session token and the unlocked private key are kept **in memory only**:
reloading or closing the window requires signing in again.

## The password and the server

**What was wrong.** Until this scheme, the same password did two jobs: it was sent to the
server at every sign-in to authenticate, and it was the input of the key that wraps the
account's private key — a wrapped key that the server itself stores. Whoever saw a sign-in
request (a compromised server, a request log, a proxy that terminates TLS) therefore had
everything needed to unwrap the private key and read the account's encrypted mail.

**What the client does now ("KDF v2").** The password never leaves the device:

```
master   = PBKDF2-SHA-256(password as UTF-8, per-account salt, 600 000 iterations)
authKey  = HKDF-SHA-256(master, salt "comet-kdf-v2", info "comet/v2/auth")   → sent to the server
wrapKey  = HKDF-SHA-256(master, salt "comet-kdf-v2", info "comet/v2/wrap")   → stays on the device
```

The server receives `authKey`, hashes it with bcrypt as it used to hash the password, and
stores the salt and iteration count so that any device can redo the derivation
(`POST /api/auth/prelogin`). HKDF is one-way: knowing `authKey` does not give `wrapKey`.
The private key is wrapped by `wrapKey` (AES-256-GCM with a context label). Every proof of
"current password" (two-factor setup, password change, identity reset) is `authKey` too.

**Migration.** An account created before this scheme signs in the old way one last time;
the client then derives the new keys, re-wraps the private key and calls
`POST /api/auth/kdf-upgrade`. From then on the old way no longer opens the account, and an
outdated app is told to update. Unknown addresses get a stable, plausible answer from
`prelogin`, so the route does not reveal which accounts exist or have migrated.

**What it does not change — said plainly.**

- **Offline guessing by the server operator** remains possible: the operator holds the
  bcrypt hash and the wrapped key, and can try passwords at the cost of one full PBKDF2 per
  guess. A long password is still what protects you. Only an asymmetric PAKE (OPAQUE)
  would remove this; it is not implemented.
- **A server that actively serves malicious code** to the web interface can make it send
  the password. That is true of every web application that encrypts in the browser, and
  of the desktop app, which loads its interface from the server it is pointed at. The
  Android app ships its own code: it is protected, and it refuses a server that offers the
  old scheme for an account that has already migrated.
- **Password strength** can no longer be checked by the server, which never sees the
  password. The same policy (length and zxcvbn score) runs on the device; a modified client
  could skip it, and would only weaken its own account.

## Authenticity of keys and senders (audit finding C-21)

**What a malicious or compromised server could do.** A Comet server hands out the public
keys of its own accounts. It could give you *its* key instead of a colleague's, read what
you send, and re-encrypt it for the real recipient. It could also show a message as coming
from one of its accounts: messages are encrypted *to* the recipient, and anyone can encrypt
to a public key. Since author signatures (below), it can no longer do so *silently*.

**What limits it today.**

- **Safety number.** On a message from another Comet account, "Safety number" shows
  60 digits computed from both addresses and both public keys (SHA-512 iterated). Both
  people see the same number only if neither server swapped a key. This works between
  accounts of the **same server** as well as across servers. Compare it out loud or over
  another channel, then mark the correspondent as verified on your device; the mark is tied
  to that exact key, so a later key change clears it.
- **Federation.** A key coming from another server is vouched for by that server's Ed25519
  signature, which **your app** verifies; your own server relays it but cannot forge it.
  Your device remembers each remote server's key and accepts a new one only through a chain
  of rotations, each signed by the previous key (see below).
- **Between servers,** every request is signed by the sending server, so a third party
  cannot impersonate a server. The sending server itself remains trusted for the "From"
  line of its own accounts.

- **Author signatures** ([`signature-auteur.md`](signature-auteur.md)). Each account has
  an Ed25519 identity key, created on the device; the server stores its seed sealed under a
  key derived from the account's RSA private key, so it can neither read it nor forge one.
  Mail is signed *inside* the encrypted payload (content, readers and date) and verified on
  the recipient's device, which remembers each sender's signing key. A message the server
  fabricates shows in **red** (wrong or foreign signature); an unsigned message from someone
  who signs shows in **orange**. With both signing keys known, the safety number (v2) covers
  them too. Web, Android and the Windows workstation implement it and agree byte for byte
  on a shared test vector.
- **Certified encryption key** ([`confidentialite-persistante.md`](confidentialite-persistante.md)).
  The identity key signs the account's RSA public key (`comet-cle-chiffrement-v1`). Before
  encrypting, the web app checks that signature against the identity it remembers for each
  recipient on the same server: a key the identity did not sign **blocks the send**; a new
  identity, or a certificate that disappears for an address that had one, asks for
  confirmation. The server can therefore no longer swap in its own key for a known
  correspondent without the sender seeing it. Android and the Windows workstation apply
  the same check, and agree byte for byte on the shared test vector.

**What is still not covered.** A message sent "from" a shared mailbox, team channels, and
messages written by an older app are not signed. On first contact the signing key is taken
from the directory (trust on first use), exactly like the encryption key: compare safety
numbers before trusting a correspondent with anything sensitive.

## Forward secrecy (audit finding C-22)

**The limit.** Account keys do not change on their own. Whoever later obtains an account's
private key — from an unlocked device, or from the server database plus the account
password, since the wrapped key can be attacked offline — can decrypt that account's
encrypted mail **still stored** on the server, past and future.

**What limits it today.**

- **Retention of encrypted mail** ([`confidentialite-persistante.md`](confidentialite-persistante.md)).
  Each account chooses how long the server keeps its encrypted mail: 6, 12 or 24 months, or
  everything. New accounts start at 12 months; existing accounts keep everything until
  they choose. Past that age, the account's copy is erased (mailbox entry, wrapped message
  key, and the ciphertext once no mailbox refers to it), so a key stolen later only opens
  the retention window. Erasing starts 30 days after the choice is made or shortened; the
  app warns before anything is erased and offers an `.mbox` export, decrypted on the
  device. This relies on the server actually erasing: it protects against later theft of
  your keys, not against a malicious server keeping copies.
- A strong password: the wrapped private key is only as strong as the password.
- Disappearing and burn-after-reading messages reduce what is kept.
- "Replace the key and erase my mail" (Settings, Security) creates a new key pair and
  deletes the account's encrypted mail.
- Shared mailboxes rotate their keys when a member is removed: the former member cannot
  read anything that arrives afterwards, but keeps what they already read.

**Decision.** Forward secrecy is **not implemented**. Protocols that provide it (X3DH and
the Double Ratchet, or MLS, RFC 9420, for groups) assume devices that keep per-conversation
state and exchange messages interactively. Comet mail is store-and-forward, an account
signs in from any browser with its password, and team channels and shared mailboxes share
keys between members. The realistic paths are MLS for team chat and shared mailboxes, and
periodic rotation of account keys for mail. Rotation was studied and **dropped**: for a
new device to reopen mail with a password, every old key would have to be stored on the
server sealed under that password, so an old database copy plus the password would still
open everything. Erasing expired mail (above) is what actually bounds the exposure. MLS for
team chat and shared mailboxes is not built yet.

## Team channels

A channel key is shared by all members and does not change. Members cannot be removed from
a channel yet; anyone who was a member keeps the key and can read the channel's messages.

## Federation: server key rotation

A server's identity key can be rotated by its administrator. Each rotation is signed by the
previous key, and the server publishes the **whole chain** in `/.well-known/comet`. A peer
that remembers an older key accepts the new one only if it can follow signed steps from the
key it knows; it keeps the proofs it accepted and passes them to devices together with the
keys of that server's accounts, so a device that remembered an older key verifies the path
itself. A key that changes **without** such a chain pauses exchanges with that server until
an administrator compares fingerprints. Protocol details (in French):
[`server/src/federation/PROTOCOLE.md`](../server/src/federation/PROTOCOLE.md).

## What is visible to the server

Who writes to whom, when, and the size of messages; which channels exist and who is in
them; presence and free/busy for people you work with. Notes, contacts, boards and
pipelines are **not** end-to-end encrypted: they are stored in clear text.

**Calendar and tasks** (since 30/11/2026): the title, description and location of an event,
and the title and notes of a task, are encrypted on the device with a key drawn for that
item and wrapped for each reader (the owner, the invitees, the person a task is assigned
to), exactly like mail. The server stores the envelope and hands each account only its own
wrapped key (`server/src/util/enveloppe-contenu.js`, `client/src/agenda-chiffre.js`). It
still sees, by design: start and end times, recurrence, all-day flag, color, room,
reminder delay, invitees and their answers, a task's due date, priority and completion —
it needs them for reminders, room booking and free/busy. Reminders it sends say "an event
at 14:00", not its title. Events imported from an external calendar stay in clear (they
already exist there), and encrypted events are never synchronized to it. Items created before
this change are encrypted by the owner's device the next time it opens the calendar or the
task list; overrides of a single occurrence made before that stay in clear.
