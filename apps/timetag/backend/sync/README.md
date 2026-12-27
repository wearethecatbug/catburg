# TimeTag sync backend

`createSyncService({ pool, now })` owns PostgreSQL migrations, transactional `sync(actor, envelope)` and idempotent `purge()`. The fixture supplies its pool/search path; production must provide `TIMETAG_SYNC_DATABASE_URL`. Run `await service.migrate()` before serving.

`handleSyncRequest(request, { service, requireVerifiedAccount })` serves only `POST /api/account/sync`. It authenticates a verified current account and requires `X-TimeTag-Account: encodeURIComponent(uid)` before reading JSON. The v1 request and response are validated by `src/domain/sync-contract`; an injected verifier must return `{ uid, accountId, verified: true }`.

Objects, devices, cursors, receipts and transfers are UID-scoped. The service serializes an account transaction, retains changes/tombstones for 30 days, rejects an expired own cursor with `RESYNC_REQUIRED` and a malformed/foreign cursor with `CURSOR_INVALID`. A post-retention bootstrap sends current objects and a new account cursor generation; stale null-base writes are fenced by the retention time but a newly created operation may proceed. Receipts store metadata rather than old payload copies. Push subscriptions, delivery leases and all transport credentials remain outside this model.

Every successful response has an opaque cursor, including an empty incremental checkpoint. Continue pagination only while `changes.length === 1000`; otherwise retain that checkpoint for the next incremental request.
