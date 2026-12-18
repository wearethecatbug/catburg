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
