# Passkeys — step 1: a second factor next to the TOTP code

A passkey (WebAuthn) can replace the 6-digit code at sign-in and in the proof asked before a
sensitive change (new password, 2FA setup, key replacement, adding or removing a passkey).
The password is still required: it derives the key that unlocks the mailbox (KDF v2), and a
passkey does not touch that key. Unlocking the mailbox with a passkey alone needs the PRF
extension; that is step 2.

## Rules

- **TOTP first.** A passkey can only be added to an account whose TOTP is active, and TOTP
  cannot be turned off while a passkey remains (`409 passkeys_actives`). Installed Android apps
  from before passkeys, and phones that cannot use one (see [Android app](#android-app)), only
  know the code: an account protected by a passkey alone would be locked out of them. The code
  and the recovery codes keep working everywhere. See [Lifting "TOTP first"](#lifting-totp-first).
- **One domain per passkey.** The relying-party ID is the host name of the request's public
  address (`COMET_BASE_URL`, `COMET_AUTRES_ADRESSES`, see `server/src/util/adresse-publique.js`).
  Each passkey stores the rpID it was created under; only those of the current domain are
  offered. A passkey made on `crymios.<domain>` does not work on `comet.<domain>` — set
  `COMET_BASE_URL` before users start adding passkeys. The desktop app loads the server URL,
  so it uses the same domain as the browser (Windows Hello answers in both). The Android app
  uses the domain of the server it is connected to, and shares its passkeys with the browser.
- **The origin is the server's address, or a declared Android app.** A browser signs the address
  of the page; an Android app signs its certificate (`android:apk-key-hash:…`). Both are
  accepted for a challenge, and the rpID must match in both cases. A browser cannot write an
  Android origin, so nothing changes for the web.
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
| `GET /.well-known/assetlinks.json` | — | Android apps allowed to use this domain's passkeys. |

Every route that goes through `securityChange` accepts `currentPasskey` in place of
`currentCode`. The assertion is verified **before** the transaction (WebAuthn verification is
asynchronous; an SQLite transaction must not stay open across an `await`) by the
`preuvePasskey` middleware, and consumed inside it.

## Android app

The app (`Plagni/comet-mail-android`) goes through Android's Credential Manager. It offers the
passkey next to the code at sign-in, and lists, adds and removes passkeys under
Settings → Privacy → Account security.

**Linking the app to the domain.** Android only lets an app use a domain's passkeys if that
domain declares it in `/.well-known/assetlinks.json`. The server publishes the file and accepts
the matching origin (`server/src/services/app-android.js`). The official app
(`com.plagnito.crymios`, certificate SHA-256 `7E:8C:A8:C3:…:5A:93`) is declared by default, so a
self-hosted server works with it without any setting. For an app you build and sign yourself:

```
COMET_ANDROID_APPS=org.example.app=AA:BB:…        # replaces the default list
COMET_ANDROID_APPS=com.plagnito.crymios=7E:8C:…,org.example.app=AA:BB:…   # both
COMET_ANDROID_APPS=non                            # no Android app
```

Read a fingerprint with `apksigner verify --print-certs app.apk`. An unreadable entry grants
nothing and is logged. A store that re-signs the app (Google Play App Signing) produces another
certificate, which must be added to the list.

**What the server needs.** A real domain name, HTTPS on port 443 with a certificate phones trust,
and `/.well-known/assetlinks.json` answering 200 in `application/json`, without redirection or
login page in front. Google's passkey manager may fetch it from Google's servers and not from the
phone: a server reachable only on the local network or through a VPN may be refused. An IP address
or a `.local` name cannot have passkeys at all.

**What the phone needs.** Android 14 or later, with a passkey manager turned on (Google's,
Samsung's, Bitwarden…). On Android 8 to 13, passkeys only exist through Google Play services; the
app does not embed that library, so these phones keep using the code.

**Checks made by the app.** On Android, the signature names the app and not the site, and the same
app serves every Crymios server. A server could therefore relay another server's challenge. The
app refuses any request whose rpID is not exactly the host name of the server it is connected to
(`Passkeys.verifierDomaine`). It also reads `assetlinks.json` first, so that a server too old to
accept the app is explained as such, without spending one of the five attempts.

**Deployment order.** Server first, app second. An updated server changes nothing for older apps
(they ignore `passkey: true`). An updated app on an older server says that the server does not
recognise the app yet, and asks for the code.

## Lifting "TOTP first"

Not done. It requires the app above to be published and adopted, and an answer for the phones that
still cannot use a passkey (Android 13 and earlier, no passkey manager, server without a domain).
What would change:

- `routes/auth.js`: `409 passkeys_actives` in `/2fa/disable`, `409 totp_requis` in the two
  passkey-adding routes, and `if (user.totp_enabled)` in `/login`, which decides alone today whether
  a second factor is asked;
- `utilisateurEnAttente` (same file), which refuses an account without TOTP;
- `services/reauth.js`: `factorNeeded` and `preuveFraiche` look at `totp_enabled` only;
- recovery codes, created by `/2fa/enable` and erased by `/2fa/disable`: an account with passkeys
  only would have none;
- the last passkey of an account without a code must not be removable without a warning, and
  passkeys belong to one domain: under the server's other address, such an account would have no
  second factor to show;
- the texts of the web and Android apps that say the code stays active.

## Implementation

Verification uses `@simplewebauthn/server` (server) and `@simplewebauthn/browser` (client).
Tests (`server/test/passkeys.test.js`) drive a software P-256 authenticator that signs exactly
what a browser would send.
