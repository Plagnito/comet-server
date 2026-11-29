# Passkeys — step 1: a second factor next to the TOTP code

A passkey (WebAuthn) can replace the 6-digit code at sign-in and in the proof asked before a
sensitive change (new password, 2FA setup, key replacement, adding or removing a passkey).
The password is still required: it derives the key that unlocks the mailbox (KDF v2), and a
passkey does not touch that key. Unlocking the mailbox with a passkey alone needs the PRF
extension; that is step 2.

## Rules

- **TOTP first.** A passkey can only be added to an account whose TOTP is active, and TOTP
  cannot be turned off while a passkey remains (`409 passkeys_actives`). The Android app does not
  speak WebAuthn yet (Crymios Entreprise, the other client concerned, was retired on 29/11/2026): an account protected by a passkey alone would
  be locked out of it. It keeps asking for the code, and recovery codes keep working
  everywhere. This rule is lifted once the Android app supports passkeys.
- **One domain per passkey.** The relying-party ID is the host name of the request's public
  address (`COMET_BASE_URL`, `COMET_AUTRES_ADRESSES`, see `server/src/util/adresse-publique.js`).
  Each passkey stores the rpID it was created under; only those of the current domain are
  offered. A passkey made on `crymios.<domain>` does not work on `comet.<domain>` — set
  `COMET_BASE_URL` before users start adding passkeys. The desktop app loads the server URL,
  so it uses the same domain as the browser (Windows Hello answers in both).
- **Single-use challenges.** One pending challenge per account and purpose (`connexion`,
  `preuve`, `ajout`), deleted as soon as a response is examined, successful or not. Synced
  passkeys keep their signature counter at 0, so the consumed challenge — not the counter —
  is what stops a captured response from being replayed.
- **Same failure accounting as codes.** A rejected passkey counts as a failed proof
  (`auth_proof_attempts`, five failures lock that proof family for fifteen minutes).
- **No personal data handed to the authenticator.** The WebAuthn user handle is an HMAC of
  the account number, not the address or the number itself.

## API

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/auth/login` | — | With TOTP active, the reply also says `passkey: true` when the account has a passkey for this domain. |
| `POST /api/auth/2fa/passkey/options` | `tmpToken` | Sign-in challenge. |
| `POST /api/auth/2fa/passkey/verify` | `tmpToken`, `reponse` | Opens the session, like `/2fa/verify`. |
| `GET /api/auth/passkeys` | session | List (name, dates, synced, `ici` = usable on this domain). |
| `POST /api/auth/passkeys/options-ajout` | session | Creation options (TOTP must be active). |
| `POST /api/auth/passkeys` | session + password + factor | Saves the new passkey (`reponse`, optional `nom`). Revokes other sessions, like any security change. |
| `POST /api/auth/passkeys/options-preuve` | session | Challenge for a proof; the answer goes in `currentPasskey`. |
| `POST /api/auth/passkeys/supprimer` | session + password + factor | Removes one passkey (`id`). |

Every route that goes through `securityChange` accepts `currentPasskey` in place of
`currentCode`. The assertion is verified **before** the transaction (WebAuthn verification is
asynchronous; an SQLite transaction must not stay open across an `await`) by the
`preuvePasskey` middleware, and consumed inside it.

Verification uses `@simplewebauthn/server` (server) and `@simplewebauthn/browser` (client).
Tests (`server/test/passkeys.test.js`) drive a software P-256 authenticator that signs exactly
what a browser would send.
