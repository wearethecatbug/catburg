# TimeTag push worker

TimeTag already exposes the endpoints through the Next route adapter at `src/app/api/account/push/[...action]/route.ts`. It forwards `GET`, `POST`, `PUT`, and `DELETE` requests under `/api/account/push/*` to `handlePushRequest(request)` and preserves the `/api/account` cookie scope. `handlePushRequest` obtains the current account only through the shared account HTTP module. It never reads a cookie or auth provider itself.

Every state-changing push request also needs `X-TimeTag-Account` set to `encodeURIComponent` of the account id that initiated it. The route compares that value with the account authenticated by the cookie before reading a body or mutating storage. This prevents a request left in flight by one account from being applied after another tab changes the shared session.

Subscription status reads can also supply `X-TimeTag-Account` to bind a recovery attempt to its initiating account. A supplied value that differs from the authenticated account returns `403 account-mismatch` before the subscription lookup. Reads without the header use the authenticated account.

`GET /api/account/push/subscriptions/:installationId` returns a positive `subscriptionVersion` for both active and inactive installations. A missing installation has a null version. `expiresAt` is null for inactive and missing installations. `PUT` without `If-Match` can only create a missing installation. To renew an existing installation, pass its observed version as a single strong quoted decimal such as `If-Match: "2"`. A malformed header returns `400 invalid-subscription-version`. A missing or mismatched precondition returns `412 subscription-version-conflict`. A later explicit renewal can use the current version after a withdrawal, expiration, or provider 404/410. Keep the version fixed for the original attempt and its retries.

`DELETE` of an existing installation returns `204` and advances its version even if it is already inactive. A delayed `PUT` carrying an earlier version cannot re-enable it. `DELETE` of a missing installation returns `404 subscription-not-found` and does not record a revocation. An identical request with a retained idempotency receipt replays the original response without mutating the installation. Changing the version on a request with the same idempotency key returns `409 idempotency-key-reused`.

When withdrawing consent for a first `PUT` with an unknown outcome, send `DELETE` with `X-TimeTag-Pending-Create: 1` for that exact installation. If the installation is missing, the server stores an inactive version with empty credentials before returning `204`. This prevents the delayed first `PUT` from activating it. The reservation counts toward the retained installation limit and a full store returns `429 storage_limit`. Other supplied header values return `400 invalid-pending-create`. Keep the header and idempotency key on retries of the same withdrawal.

For local development, set `TIMETAG_PUSH_DATA_DIR` to an existing, private absolute directory that is not shared with another host. Set `TIMETAG_PUSH_VAPID_SUBJECT`, `TIMETAG_PUSH_VAPID_PUBLIC_KEY`, and `TIMETAG_PUSH_VAPID_PRIVATE_KEY` in the server process environment only. Do not commit, log, or expose those values in a client bundle.

For Firebase production, `TIMETAG_SYNC_DATABASE_URL` is mandatory: startup fails closed rather than selecting SQLite. For other environments, setting that URL selects PostgreSQL for both API and worker; without it, the existing private-directory SQLite path remains development-only. Every process validates all three VAPID values before it creates a service. Never place their values, the database URL, account identifiers, endpoints, subscriptions, or push payloads in logs, health checks, supervisor configuration, or this runbook.

## Browser admission setup

Before starting the API, set the exact `TIMETAG_AUTH_ORIGIN` and explicit
`TIMETAG_PUSH_ADMISSION_MODE=required`. Set the server-only
`TIMETAG_PUSH_ADMISSION_AUTHORITY` to a stable, independently generated
32-byte random value encoded as base64url without padding. Keep it private
and consistent across API processes sharing the same origin and store.

Use the same PostgreSQL database or private `timetag-push.sqlite` as the
Push API. After verifying the target and before starting the API, provision
the admission schema and authority from `apps/timetag`:

```sh
node -e "require('./backend/auth/admission-store.cjs').provisionBrowserAdmissionFromEnvironment().catch(() => { console.error('TIMETAG_ADMISSION_PROVISION_FAILED'); process.exitCode = 1 })"
```

The command takes settings from the server environment and reports only a
fixed failure code. Run it for first setup and rerun it on existing stores
before starting an API version that uses the credential lookup indexes. Stop
all API processes sharing the store first and allow time to index retained
history. A successful run preserves existing publications and authority and
can be repeated. A partial schema or mismatched authority requires
investigation. Failed provisioning rolls back, and a previous API version
can run with the indexes in place.

Request handling checks the configured authority and schema independently of
VAPID and worker readiness. It does not provision or repair them. Loss or
replacement of the store requires an authorized recovery procedure and
continuity verification before the API serves new admission.

Before admitting existing browser sessions, verify a cutover boundary that
prevents earlier app tabs from invoking native subscription mutations and
rejects their unguarded subscription requests. Verify browser and session
compatibility separately before rollout.

Use `TIMETAG_PUSH_ADMISSION_MODE=disabled` only for an explicitly configured,
isolated loopback Auth-only fixture with no configured Push bindings,
protected-session cookies, eligible old clients or outstanding Push work.
It does not require an admission store. The Push API denies requests before
opening its runtime. Missing or invalid mode leaves Login and managed
registration without credential authorization.

## Worker startup

Start the API and a separate worker from `apps/timetag` with the same validated PostgreSQL URL and VAPID environment: `node backend/push/worker.cjs`. Both await the idempotent database migration before serving or polling. The worker writes a redacted operational failure code to stderr if a polling cycle fails; the process supervisor must collect that output, restart unexpected exits, and send `SIGTERM` or `SIGINT` for deploys. On either signal it stops claiming new rows, waits for the active provider call to finish, closes its runtime-owned PostgreSQL pool, and then exits. Do not kill it mid-flight: an already-started provider delivery is intentionally retained as `unknown` rather than replayed. The worker health record contains only heartbeat, age of the oldest queued occurrence, number of unknown outcomes, and a redacted error code; it is internal operational state, not a public endpoint or metric.

PostgreSQL Push and account Sync initialize the same schema and serialize mutations with the same account lock. A command that activates a linked reminder carries a positive integer `taskRevision` from a confirmed live task. The revision must belong to the task's current lifetime. Ordinary edits keep that lifetime, and a restored or recreated task starts a new one. The service rejects an unconfirmed or stale linked activation with `422 task_not_confirmed`, including an exact replay of an earlier successful command.

For tasks created before Push tracked lifetimes, the service establishes the first provable revision on the first lookup or edit. It uses the contiguous live revisions still present in Sync history, stopping at a gap or deletion. If history cannot confirm an earlier revision, the confirmed live revision is the lower bound.

A committed Sync task deletion cancels queued and leased deliveries on all installations for that task. In-flight and settled outcomes retain their dispatch state. Undo restores task eligibility for an explicit Push command using the new confirmed revision. A still-future occurrence cancelled before dispatch can receive a new lease. Installations still need active consent, and manually disabled reminders remain disabled on Undo.

A worker is healthy after a successful heartbeat no older than 45 seconds, provided its latest health state has no polling failure. `PUSH_RUNTIME_UNAVAILABLE` makes the worker unhealthy immediately when the database can record the failure. If the database is unavailable, the last successful heartbeat ages out and the supervisor still receives the failure code. A successful poll clears the polling failure. Configuration and new subscription enablement are unavailable while the worker is unhealthy. Subscription revocation requires a reachable store and an exact authorized withdrawal, even when the worker is unhealthy.

PostgreSQL workers use short `SKIP LOCKED` leases before an outbound call. Expired undispatched leases can be reclaimed. The worker commits `in_flight` before invoking the provider and holds the account lock on the same database session through the start of the call. After the commit it rechecks occurrence freshness, subscription expiry, and the dispatch lease before invoking the provider. Sync deletion and unsubscribe serialize with that start and can commit while the provider response is pending. An abandoned `in_flight` row, a transport timeout or reset, a malformed or lost result, and an explicit 5xx all leave the outcome `unknown`. An explicit 429 permits bounded retries. Other explicit 4xx responses are terminal failures, and 404/410 also deactivate the subscription used for the send. Generic notification payloads contain no task text.

Investigate repeated `PUSH_RUNTIME_UNAVAILABLE`, a stale heartbeat, growing queue age or an increase in unknown outcomes through the worker supervisor and internal health state. Check database connectivity and worker startup first for polling failures. For `PUSH_DELIVERY_FAILED`, check provider availability and configuration using redacted diagnostics. Keep unknown occurrences under remote ownership during recovery.

If an update keeps the same occurrence and task link while a send is in flight, a definite provider refusal allows fallback for that exact occurrence subject to the usual freshness and eligibility checks. The provider attempt retains its lease and original retry authorization.

Scheduling requires an active, unexpired subscription for the same account and installation. Each account may retain up to 256 active remote reminders on active, unexpired installations. Re-enabling an installation applies the same aggregate limit before its retained schedules become eligible again. Storage is independently bounded per account: 256 retained installation identities, 4,096 retained reminder/fence identities, 4,096 terminal delivery rows, and 1,024 idempotency receipts. Existing renewals, updates and cancellations retain their current identity; only a new identity can receive `storage_limit`. The worker skips queued work for inactive or expired installations. A browser may ask `POST /api/account/push/reminders/fallback` for the exact due occurrence using only its installation, reminder id, and canonical occurrence time. The account-bound response is `local`, `pending`, or `remote`. A queued occurrence becomes local while its subscription is inactive, the worker is unhealthy, or it is still queued 70 seconds after its due time. An expired, undispatched lease can be transferred atomically to local delivery; a live lease remains pending. An in-flight or unknown outcome remains pending even after the freshness window: operators must not replay it or manually grant local delivery. Sent, explicitly cancelled, suppressed and missed occurrences remain remote-owned; quiet hours and later cancellation also prevent local delivery. The server consumes a local occurrence so a later worker cannot duplicate it.

While the first linked Create is pending, the browser may attach `X-TimeTag-Pending-Task` with the encoded task ID and `X-TimeTag-Task-Revision` with the confirmed revision in decimal. The request body keeps its three occurrence fields. Both headers must be present and valid when either is supplied.

With shared PostgreSQL, an occurrence due within the last 75 seconds can become local if the task and subscription are eligible and the reminder has no server record, delivery history, or retirement fence for that installation. Quiet hours still apply. A bounded clock difference or newer task revision can return `pending` for retry. If the first linked recurring Create advances past an occurrence due within that window, the server retains that exact occurrence for local fallback, even if the original request named an earlier occurrence. The fallback must match the task proof and reminder generation from that Create, and the future occurrence stays scheduled for Web Push. Established remote occurrences follow the same arbitration as requests without the headers.

Configuration exposes only the public VAPID application server key. No endpoint, subscription keys, reminder text, or VAPID private material is emitted from API responses or logs. Browser-visible notifications are generic and use the fixed route `/`. Endpoint policy accepts only canonical HTTPS FCM, Apple `web.push.apple.com`, and Mozilla `updates.push.services.mozilla.com/wpush/v1|v2` addresses with valid subscription keys.

Run SQLite import offline from an operator-controlled maintenance process. Verify that every API and worker process using the source SQLite database has stopped. Keep the source and destination API and worker processes stopped through import and verification. Use a trusted absolute directory containing the final stopped SQLite database or a consistent backup of that snapshot. Keep any matching SQLite sidecars with the database so the reader includes committed WAL rows. Keep the backup private.

SQLite import into the shared Sync schema keeps legacy linked history within the account's delivery retention policy and cancels its unattempted queued deliveries. A newly confirmed linked command is required to schedule again. If the confirmed task's live revision history starts above revision 1, its imported reminder requires an explicit undo-deletion command or a new schedule for the same task.

SQLite recorded definite refusals and ambiguous sends with the same retry counter. A queued, cancelled, failed, missed or suppressed occurrence with a recorded retry attempt is imported as durable unknown history with its attempt count. This applies to both standalone and linked reminders. An imported retry returns `remote` to local fallback. An imported lease also becomes unknown and returns `pending`. Unknown occurrences cannot be requeued, and the ordinary terminal cap excludes them.

Cancellation can clear a first provider lease before SQLite records an attempt. To keep a cancelled occurrence renewable, the importer requires the exact occurrence and adjacent cancellation generation, either an explicit cancellation or an atomic replacement by another occurrence on the same schedule. It also requires a trusted source-clock bound at or after the change and strictly before the cancelled occurrence was due. Missing, malformed, mismatched or contradictory evidence leaves the occurrence `unknown`. An occurrence reconstructed after its delivery row was pruned stays `unknown` even with valid clock evidence. Local fallback returns `pending` for these unknown occurrences. This may skip one alert per affected occurrence. Future recurrences remain eligible under the usual rules.

When an imported queued retry or lease matches the current generation and exact occurrence of an active standalone reminder, import retires the one-time occurrence or queues the next eligible future recurrence. With shared Sync, linked reminders still need a confirmed activation. A recurring schedule can then advance to the next eligible future occurrence. An attempted one-time occurrence cannot be activated again.

The import retains evidence for local fallback when the source shows an exact enabled linked occurrence that is still future, queued and never attempted. This requires the matching Sync task to be active and provably in its first lifetime at import. A lifetime starting above revision 1 can reflect earlier deletion or purged history and is excluded. Imports made before this evidence was recorded also remain outside this handoff.

From the due time through the next 75 seconds, the browser can obtain a local grant for that retained occurrence while the same task lifetime, reminder generation, installation consent and quiet-hours policy still permit delivery. Until the window ends, the 4,096-row terminal cap prioritizes the current handoff over ordinary terminal history. An eligible repeat request can recover the same grant. A confirmed renewal before due restores normal queue arbitration for an unattempted occurrence. A confirmed activation that advances the same recurrence during the freshness window can preserve local fallback for the exact old occurrence while queuing only the future occurrence for Push. A reschedule, task relink or deletion leaves that handoff behind.

Set `TIMETAG_SYNC_DATABASE_URL` to the intended PostgreSQL target and supply the three server-side VAPID values listed above in the maintenance process environment. Set `TIMETAG_PUSH_LEGACY_DATA_DIR` to the absolute source directory for this invocation. The script reads the digest from the same ordered committed rows the importer uses, including committed WAL rows. It checks the snapshot before opening the PostgreSQL runtime, which runs its schema migration before returning.

Set `TIMETAG_PUSH_LEGACY_CLOCK_UPPER_BOUND_MS` to the bound in Unix milliseconds only when complete independent records or deterministic clock control establish that every actual clock read across all source executors and restarts through quiescence was within that bound, with continuous history and no clock rollback or source restore. Otherwise leave this input unset to omit clock evidence. The script binds a supplied bound to the digest of the final snapshot.

Run the JavaScript below from `apps/timetag` using `node --input-type=commonjs -`. Save the block to a private file. In PowerShell, pipe it with `Get-Content -Raw -LiteralPath '<private-script-path>' | node --input-type=commonjs -`. In a POSIX shell, use `node --input-type=commonjs - < '<private-script-path>'`.

```js
function fail(code) {
  process.stderr.write(`[timetag-push-import] ${code}\n`);
  process.exitCode = 1;
}

async function main() {
  const { isAbsolute } = require('node:path');
  const {
    TIMETAG_SYNC_DATABASE_URL: databaseUrl,
    TIMETAG_PUSH_LEGACY_DATA_DIR: dataDir,
    TIMETAG_PUSH_LEGACY_CLOCK_UPPER_BOUND_MS: clockBound,
  } = process.env;
  if (!databaseUrl || !dataDir || !isAbsolute(dataDir)) {
    return fail('PUSH_IMPORT_CONFIGURATION_INVALID');
  }

  let upperBoundMs;
  if (clockBound !== undefined) {
    upperBoundMs = Number(clockBound);
    if (!/^-?\d+$/.test(clockBound) || !Number.isSafeInteger(upperBoundMs)) {
      return fail('PUSH_IMPORT_CLOCK_BOUND_INVALID');
    }
  }

  const { readLegacySourceDigest } = require('./backend/push/service.cjs');
  const sourceDigest = readLegacySourceDigest({ dataDir });
  if (sourceDigest === null) return fail('PUSH_IMPORT_SOURCE_MISSING');

  const input = { dataDir };
  if (upperBoundMs !== undefined) {
    input.clockEvidence = { sourceDigest, upperBoundMs, quiesced: true, continuous: true };
  }

  const { createPushRuntimeFromEnvironment } = require('./backend/push/runtime.cjs');
  const runtime = await createPushRuntimeFromEnvironment();
  let result;
  try {
    if (runtime.database !== 'postgres') return fail('PUSH_IMPORT_CONFIGURATION_INVALID');
    result = await runtime.service.importLegacy(input);
  } finally {
    await runtime.close();
  }

  if (result?.imported === true) {
    process.stdout.write('imported\n');
  } else if (result?.imported === false && result.reason === 'already-imported') {
    process.stdout.write('already-imported\n');
  } else {
    fail('PUSH_IMPORT_UNEXPECTED_RESULT');
  }
}

main().catch(() => fail('PUSH_IMPORT_FAILED'));
```

The importer preserves case-sensitive installation IDs. Exit status zero and `imported` confirm a new import. Exit status zero and `already-imported` confirm that the same snapshot was previously imported, even if the clock evidence changes. A missing or symlinked source database, invalid configuration, or unexpected result produces a redacted error and a nonzero exit. A different snapshot requires an empty PostgreSQL push store, and a conflicting insert rolls back the entire import.

Imported idempotency receipts replay their original results and reject a changed request using the same key. Verify the result before admitting traffic or starting the destination worker.

Push credentials, worker state, queued deliveries, subscriptions, and installation identities are excluded from account backup restore. A restore starts with an empty worker state; clients must establish a newly authenticated, verified account session, renew consent and subscription, and schedule only future occurrences before remote delivery can resume.
