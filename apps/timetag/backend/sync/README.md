# TimeTag sync backend

`createSyncService({ pool, now })` owns PostgreSQL migrations, transactional `sync(actor, envelope)` and idempotent `purge()`. The fixture supplies its pool/search path; production must provide `TIMETAG_SYNC_DATABASE_URL`. Run `await service.migrate()` before serving.

`handleSyncRequest(request, { service, requireVerifiedAccount })` serves only `POST /api/account/sync`. It authenticates a verified current account and requires `X-TimeTag-Account: encodeURIComponent(uid)` before reading JSON. The v1 request and response are validated by `src/domain/sync-contract`; an injected verifier must return `{ uid, accountId, verified: true }`.

Objects, devices, cursors, receipts and transfers are UID-scoped. The service serializes an account transaction, retains changes/tombstones for 30 days, rejects an expired own cursor with `RESYNC_REQUIRED` and a malformed/foreign cursor with `CURSOR_INVALID`. A post-retention bootstrap sends current objects and a new account cursor generation; stale null-base writes are fenced by the retention time but a newly created operation may proceed. Receipts store metadata rather than old payload copies. Push subscriptions, delivery leases and all transport credentials remain outside this model.

The environment-backed Sync route initializes the shared PostgreSQL Push schema before serving. When a task is deleted, the Sync transaction also cancels its queued and leased Push deliveries across the authenticated account's installations. A conflicting batch rolls both changes back. The Push store keeps a recorded revision boundary for a live task until deletion. The Sync tombstone and history still expire after 30 days.

Internal v1 clients can send `X-TimeTag-Task-Lifetime: 1` on each bootstrap request, including continuation pages. A live task change can then include `firstLiveRevision`, the earliest recorded revision the server can prove belongs to that account's current task lifetime. If the server first establishes this boundary after older Sync history expires, it uses the first revision in the retained contiguous live history or the current confirmed revision if no earlier one is provable. Clients treat older reminder proofs as stale. The field is omitted when the Push schema or matching lifecycle row is absent. Other header values, incremental changes, conflict records, tombstones and other entity types use the existing response shape.

Every successful response has an opaque cursor, including an empty incremental checkpoint. Continue pagination only while `changes.length === 1000`; otherwise retain that checkpoint for the next incremental request.

## Request batches and scheduled retention

One `POST /api/account/sync` request may contain many pending operations, but it may contain only one operation for each `(entity, entityId)` pair. The client may retain multiple edits for an object; submit those edits in separate requests so every accepted record and every conflict refers to committed server state. Reusing an `operationId` remains the idempotent replay mechanism.

Retention is not a background service in this package. Configure the production scheduler to call the existing public `purge()` API at least daily after the application has run `migrate()`. Run the following as its own Node script with `apps/timetag` as the working directory; it loads the configured `TIMETAG_SYNC_DATABASE_URL`, creates the normal PostgreSQL pool, then runs:

```js
const { Pool } = require('pg');
const { createSyncService } = require('./backend/sync/service.cjs');

async function main() {
  const databaseUrl = process.env.TIMETAG_SYNC_DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error('TIMETAG_SYNC_DATABASE_URL is required for scheduled retention.');
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const service = createSyncService({ pool });
    await service.migrate();
    await service.purge();
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error('Scheduled retention failed.');
  process.exitCode = 1;
});
```

The scheduler must use the same production database and runtime configuration as the API. Do not run it against a local or fixture database. `purge()` is transactional and safe to invoke repeatedly; it removes expired change history, tombstones, receipts, and transfer records according to the 30-day retention policy.

## Guest-transfer recovery

Before enabling guest transfer, keep a tested compatible application version and its sync service available under the same origin. A pre-sync application is not a recovery client: it cannot read the account sync envelope or contact this API. Do not roll transferred accounts back to it.

Keep daily PostgreSQL backups for at least seven days. The pilot recovery goals are recovery within four hours and loss of at most 24 hours of data; they are goals, not automated guarantees. Test restores periodically using an isolated copy. A restored database may be older than transfer acknowledgements, so reconcile the gap with the compatible forward service before allowing writes; do not blindly replay local, transfer, or receipt operations into it.

Guest data is device-local until a confirmed transfer. It has no account download or server recovery path. After a transfer starts, preserve the signed-in account's UID-scoped pending state and let the compatible client resume or complete that transfer. Only remove guest records after its acknowledged cleanup completes. For an expired cursor or retention boundary, use the client's normal clean resync/bootstrap flow rather than importing or replaying old operations.
