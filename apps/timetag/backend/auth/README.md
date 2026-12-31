# Local account backend contract

`handleAccountRequest(request)` is the only HTTP-facing export. The App Router
adapter imports the explicit CJS export (`const { handleAccountRequest } =
require('../../../backend/auth/http.cjs')`) and passes the incoming `Request`
unchanged; it creates no alternate auth surface. `http.d.cts` exposes the same
named type to TypeScript. The private service seam is
`createAuthService({ origin, dataDir, now?, random? })`; `readLocalOutbox()` is
available only to a trusted local test/developer process which holds that
service instance, never over HTTP. That process must call `close()` before
removing its fixture directory (particularly on Windows).
`closeCachedAuthService()` is the equivalent trusted process-lifecycle seam
for an adapter fixture that used the environment-backed handler.

Set both values explicitly before enabling the adapter:

- `TIMETAG_AUTH_ORIGIN`: a plain `http` or `https` loopback origin, for example
  `http://127.0.0.1:43173`.
- `TIMETAG_AUTH_DATA_DIR`: an already-existing absolute private directory. The
  service creates `timetag-auth.sqlite` there. It never silently falls back to
  a project, user, or active-development data directory. The directory and an
  existing database must not be symbolic links; restrict its OS permissions to
  the local developer/test identity.

The local SQLite outbox is the message sink. It contains the only raw
verification links and is intentionally absent from all HTTP responses. A link
is `${origin}/verify-email#email=...&token=...`; fragments are not transmitted
to the server. The page must make the explicit same-origin POST to
`/api/account/verify` with `{ email, token }`, then clear the fragment.

Registration accepts `{ email, password, name? }`. `name`, when present, is a
trimmed 1–80 character display name saved only for a newly created account.
Older clients may omit it. A verified `/current` response includes `name` only
for accounts that have one, so accounts created before this addition preserve
their existing response shape. The SQLite migration adds a nullable column and
does not overwrite a name on duplicate registration.

Links expire after 15 minutes. Resend is limited to one per 60 seconds and
three per rolling 15 minutes; issuing a replacement invalidates the prior
link. Verification is an immediate SQLite transaction with a conditional token
redemption, so one concurrent request wins. Password hashes use per-account
salted Node `scrypt`; stored verification and session values are SHA-256
digests of opaque random values. The outbox is pruned after 24 hours and capped
at 500 newest messages.

The selected runtime is Node 24's built-in `node:sqlite` (the TimeTag CI uses
Node 24). On runtimes without it, initialization fails closed with HTTP 503;
the unchanged TimeTag app is unaffected until an adapter invokes this feature.
Cookies are HttpOnly, SameSite=Strict, host-only (no Domain), Path
`/api/account`, and Secure for HTTPS. Browser cookies have no port scope; use a
dedicated configured loopback host/origin and do not treat a local HTTP cookie
as a cross-port secret boundary.

For an isolated run, choose a free loopback port other than `3003`, create a
fresh private fixture directory outside the repository, set both variables to
that exact origin/directory before the server starts, and use the same origin
in the browser. The handler requires the explicit direct `Host` and (for POST)
`Origin`; it does not trust forwarded headers or Next's internally reconstructed
request URL, which can reflect the server bind host instead of the browser
host. It returns a non-diagnostic 403 for a mismatch and 503 for an
unconfigured/unavailable local store. It has no network delivery, no fallback
data path, and no need for real credentials.

Set `TIMETAG_PUSH_ADMISSION_MODE` before startup. Use `required` with the
[separate admission setup](../push/README.md#browser-admission-setup) for a
Push-capable target. Only an isolated loopback Auth-only fixture that meets
the linked conditions may use `disabled`.

## Firebase Dev provider

Set `TIMETAG_AUTH_PROVIDER=firebase-dev` to select the separate TimeTag Dev
provider. This mode requires `TIMETAG_AUTH_ORIGIN`,
`TIMETAG_FIREBASE_PROJECT_ID`, and `TIMETAG_FIREBASE_WEB_API_KEY`. The web API
key identifies the Firebase project. Firebase HTTPS account lookup validates the
provider token before TimeTag establishes a session.

Firebase Dev does not open the local SQLite account database or its outbox. It
uses a bounded process-local opaque `timetag_firebase_dev_session` cookie, valid
for at most one hour, and retains the Firebase ID token only on the server. Each
`/current` and verification resend checks the token with Firebase, validates
the project audience, issuer, subject, expiry, authentication time and provider
revocation boundary, then clears stale sessions. A process restart clears these
development sessions.

Registration immediately requests Firebase email verification and returns a
session for the unverified account so it can request another message. Password
recovery returns the same accepted response for known and unknown valid
addresses. Firebase's hosted action pages perform verification and password
resets, so this loopback development integration supplies no `continueUrl` or
custom action handler.

For the Auth Emulator only, set `FIREBASE_AUTH_EMULATOR_HOST` to a loopback
host and port and use project `demo-timetag-auth`. The provider rejects any
other emulator project so a real TimeTag Dev project cannot redirect its
authentication traffic to an emulator.

For Dev and the Auth Emulator, set `TIMETAG_PUSH_ADMISSION_MODE` before startup
and follow the [separate admission setup](../push/README.md#browser-admission-setup)
for `required`. An emulator setting alone does not qualify a target for
`disabled`.

## Firebase production provider

`TIMETAG_AUTH_PROVIDER=firebase-production` is a separate, fail-closed path;
it never falls back to local or Firebase Dev. It requires the exact HTTPS
`TIMETAG_AUTH_ORIGIN`, the shared `TIMETAG_SYNC_DATABASE_URL`,
`TIMETAG_FIREBASE_PROJECT_ID`, `TIMETAG_FIREBASE_WEB_API_KEY`, and server-only
`TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON`. An emulator setting, a malformed
credential, an HTTP origin, an unapproved direct `Host`/mutation `Origin`, or
an unavailable database/Admin verifier produces a non-diagnostic 503/403.
Forwarded headers are never trusted.

Set `TIMETAG_PUSH_ADMISSION_MODE=required` and complete the
[separate admission setup](../push/README.md#browser-admission-setup) before
starting the API.

The provider validates every Firebase ID token through Admin
`verifyIdToken(token, true)`, then checks subject/localId, project audience and
issuer, expiry, `auth_time`, email status, disabled accounts, and the current
Admin revocation boundary. It issues only a one-hour host-only,
`HttpOnly; Secure; SameSite=Strict` opaque
`timetag_firebase_production_session` cookie. PostgreSQL persists only a
SHA-256 digest of that opaque token; raw ID tokens, passwords, credentials, and
Firebase session material are never persisted, returned, or logged. A
best-effort unverified resend token exists only in a capped, expiry-pruned
process-memory cache and expires with the session, so a restart degrades safely
to unavailable resend.

`postgres-store.cjs` exports `migrateAuth(pool)`. It owns
`timetag_auth_identities`, `timetag_auth_profiles`, and
`timetag_auth_sessions`; its schema has no cross-module foreign key to sync.
The canonical Firebase UID is shared with `timetag_sync_*`, which sync creates
only after the server has verified the current account. Restore retains
identities/profiles and deliberately excludes bearer sessions.

Use one dedicated PostgreSQL database per TimeTag environment and Firebase
project. Do not share it with Firebase Dev, reuse pre-existing development UID
rows, or rebind it to another Firebase project. Before a pilot, validate that
the configured database is empty of development data and belongs only to the
configured production Firebase project; this schema is not multi-project.

Production `/current` returns additive `capabilities` with
`passwordReset`, `sessionProof: "firebase-production-v1"`, and `sync`, where
`sync` is true only for a freshly verified email. Existing local/Firebase Dev
responses remain byte-compatible unless callers negotiate
`X-TimeTag-Session-Contract: 1`, which adds their explicit provider proof and
verified-only `sync` capability. This client-visible capability is advisory:
sync still authenticates only through server-side `requireVerifiedAccount`.

When a client negotiates `X-TimeTag-Session-Contract: 1`, an authenticated
`/current` response also carries `X-TimeTag-Session-Generation`. It is a
domain-separated SHA-256 marker of the current opaque cookie, never the cookie
or the database lookup digest. It is stable for that cookie and changes on a
new login, so clients can ignore a delayed response for an older same-account
session. It is omitted for guests and callers that do not negotiate the
contract.

Successful production logins also remove at most 64 expired or revoked session
rows. Indexed, skip-locked cleanup is deliberately bounded, preserves every
unexpired unrevoked session, and lets concurrent logins continue independently.

The public disposable test seam is
`createFirebaseProductionAuthService({ environment, pool, now, fetchImpl, auth
})`; injected `auth` implements Admin `verifyIdToken(idToken, true)` and
`getUser(uid)`. `handleAccountRequest(request, { service })` is the matching
trusted in-process HTTP-handler seam. The App Router passes only `request`, so
neither injection is routable.

## Profile and current-session logout

An authenticated local `GET /api/account/current` adds a top-level `profile`
to the established account response. It contains `displayName`, optional
`nickname`, `firstName` and `lastName`, an `avatar` (`{ kind: "initials" }` or
`{ kind: "preset", id: "sun" | "moon" | "leaf" | "star" }`), and an opaque
`revision`. Guests never receive a profile. Existing local accounts receive an
initial profile from their stored display name without changing their sessions.

`POST /api/account/profile` accepts `{ expectedAccountId, profile }` and the
exact profile revision in `If-Match`. `displayName` is required (trimmed 1–80
characters); the other text fields are optional, trimmed, and empty values
clear them. Unknown fields, URLs and uploaded files are rejected. A successful
compare-and-update returns `200 { account, profile }` with a replacement
revision. A missing `If-Match` is `428 { error: "precondition-required" }`;
malformed input or an unowned expected account is `412 { error:
"precondition-failed" }`; a stale revision for the same owner is `409 {
error: "profile-conflict", profile }`.

`POST /api/account/logout` accepts `{ expectedAccountId }`. It revokes only the
presented valid session and returns `204` without `Set-Cookie`; other sessions
remain valid. Missing, expired, revoked, or mismatched sessions return `401 {
error: "unauthenticated" }`.

Firebase Dev profile persistence is deliberately opt-in: set
`TIMETAG_PROFILE_DATA_DIR` to an existing absolute non-symlink private
directory. The provider then uses only `timetag-profile.sqlite`, keyed by the
Firebase Dev provider, verified project ID and Firebase `localId`; it never
opens the local auth database. Without this variable Firebase Dev preserves
its prior `/current` response and profile writes return unavailable. If the
configured directory is absent or unavailable, existing Firebase Dev login,
current and logout operations keep working with that same no-profile response;
profile writes return unavailable and never fall back to the auth database.

## Offline recovery of an abandoned Account execution

The designated operator must verify that every Account API executor serving
the exact configured origin and admission store has stopped. Hold the
deployment's restart block through the recovery transaction. If you cannot
verify the origin, database, complete stop or restart block, leave the receipt
fenced. Elapsed time, a lost heartbeat, a database disconnect, a normal restart
and browser reports provide no evidence that an executor has stopped.

While the restart block is held, use a read-only query against the stopped
deployment's admission database to obtain the exact receipt. For SQLite, bind
the configured origin as `?`.

```sql
SELECT s.scope_hash, s.owner_hash,
       json_extract(p.publication, '$.executing.executionId') AS execution_id
FROM timetag_admission_proof_scopes AS s
JOIN timetag_account_publications AS p
  ON p.origin = s.origin AND p.scope_hash = s.scope_hash
WHERE s.origin = ? AND s.state = 'signing-in';
```

For PostgreSQL, use `$1` for the origin and
`p.publication::jsonb #>> '{executing,executionId}'` for the execution ID.
Select only the exact abandoned receipt you can identify. The operation needs
the scope hash, owner hash and execution ID. Keep browser cookies, raw scope
keys and complete publication records out of the maintenance output.

In a trusted maintenance process, load `recoverAbandonedAccountExecution` from
`admission.cjs` and open the existing admission store with
`openAdmissionStores(environment)` from `admission-store.cjs` using the stopped
deployment's configuration. Pass its `store` and the canonical configured
origin with the three receipt values.

```js
const recovered = await recoverAbandonedAccountExecution({
  store, origin, scopeHash, ownerHash, executionId, withStoppedAccountExecutors,
});
```

The operator supplies `withStoppedAccountExecutors({ origin, store }, recover)`.
For that exact origin and store instance, call and await `recover()` only while
the full stop is verified and the restart block is held. To decline, return
without calling `recover()`. Close the store when the operation returns, then
release the restart block. A `true` result means the transaction marked the
exact execution terminal. `false` leaves the receipt unchanged, including an
already terminal, mismatched or pending-publication case. If the operation
rejects, keep the restart block while checking the terminal marker for the same
receipt. Read it with `json_extract(p.publication, '$.executing.terminal')` on
SQLite or `p.publication::jsonb #>> '{executing,terminal}'` on PostgreSQL.

Recovery preserves the selected credential and generation, pending publication
handling, Current, logout and Push state. It makes no provider call. A new Login
or managed Register requires a fresh ticket and deliberate submission.
