'use strict';

const POLL_FAILURE = 'PUSH_RUNTIME_UNAVAILABLE';

// Durable PostgreSQL outbox. The API service owns reminder/subscription
// mutation; this module only leases and settles already-enqueued deliveries.

function createOutbox({
  pool,
  now,
  sendPush,
  withTransaction,
  lockAccount,
  canDeliverForTask,
  advanceAfterConsumption,
  pruneTerminalDeliveries,
  MAX_ATTEMPTS,
  RETRIES_MS,
  LEASE_MS,
  FRESHNESS_MS,
  HEALTHY_HEARTBEAT_MS,
} = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('pool is required');
  if (typeof now !== 'function') throw new TypeError('now is required');
  if (typeof sendPush !== 'function') throw new TypeError('sendPush is required');
  if (typeof withTransaction !== 'function') throw new TypeError('withTransaction is required');
  if (typeof lockAccount !== 'function') throw new TypeError('lockAccount is required');
  if (typeof canDeliverForTask !== 'function') throw new TypeError('canDeliverForTask is required');
  if (typeof advanceAfterConsumption !== 'function') throw new TypeError('advanceAfterConsumption is required');
  if (typeof pruneTerminalDeliveries !== 'function') throw new TypeError('pruneTerminalDeliveries is required');
  if (!Number.isInteger(MAX_ATTEMPTS) || MAX_ATTEMPTS < 1) throw new TypeError('MAX_ATTEMPTS is required');
  if (!Array.isArray(RETRIES_MS) || RETRIES_MS.length < 1 || RETRIES_MS.some((value) => !Number.isFinite(value) || value < 0)) throw new TypeError('RETRIES_MS is required');
  if (!Number.isFinite(LEASE_MS) || LEASE_MS < 1 || !Number.isFinite(FRESHNESS_MS) || FRESHNESS_MS < 0 || !Number.isFinite(HEALTHY_HEARTBEAT_MS) || HEALTHY_HEARTBEAT_MS < 0) throw new TypeError('outbox timing is invalid');

  let lastError = null;
  const at = () => {
    const value = now();
    if (!(value instanceof Date) || Number.isNaN(value.valueOf())) throw new TypeError('now must return a valid Date');
    return value;
  };
  const retryDelay = (attempt) => RETRIES_MS[Math.min(attempt, RETRIES_MS.length - 1)];
  const boundedLimit = (limit) => Math.max(1, Math.min(8, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 1));
  const same = (left, right) => left !== null && right !== null && String(left) === String(right);
  const statusOf = (value) => {
    try {
      const status = value?.statusCode ?? value?.status ?? value?.response?.statusCode ?? value?.response?.status;
      return Number.isInteger(status) ? status : Number.NaN;
    } catch {
      return Number.NaN;
    }
  };
  const isFresh = (dueAt, current) => {
    const due = new Date(dueAt);
    return !Number.isNaN(due.valueOf()) && due <= current && due.valueOf() >= current.valueOf() - FRESHNESS_MS;
  };
  const payloadFor = (row) => ({
    v: 1,
    occurrenceId: row.occurrence_id,
    scheduleId: String(row.schedule_id),
    reminderId: row.reminder_id,
    route: '/',
    title: 'Reminder',
    body: 'You have a reminder',
    tag: `timetag:${row.occurrence_id}`,
  });

  async function settle(client, row, state, current, { attempt, nextAttempt, lastError: error } = {}) {
    const result = await client.query(`UPDATE timetag_push_deliveries
      SET state=$6, attempt=COALESCE($7,attempt), next_attempt_at=COALESCE($8,next_attempt_at),
          lease_token=NULL, lease_until=NULL, last_error=$9
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
        AND state='in_flight' AND lease_token=$5`, [
      row.uid, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token,
      state, attempt ?? null, nextAttempt ?? null, error ?? null,
    ]);
    if (!result.rowCount) return false;
    if (state !== 'queued') {
      await advanceAfterConsumption(client, row, current);
      await pruneTerminalDeliveries(client, row.uid);
    }
    return true;
  }

  async function terminalFromLease(client, row, state, current) {
    const result = await client.query(`UPDATE timetag_push_deliveries
      SET state=$6, lease_token=NULL, lease_until=NULL
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
        AND state='leased' AND lease_token=$5`, [
      row.uid, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token, state,
    ]);
    if (!result.rowCount) return false;
    await advanceAfterConsumption(client, row, current);
    await pruneTerminalDeliveries(client, row.uid);
    return true;
  }

  async function claimDueDeliveries(limit = 1) {
    // in_flight is the durable point after which a provider may have observed
    // the notification. Reconcile it under the same uid lock the API uses;
    // it becomes unknown and advances its occurrence, never queued for replay.
    const expired = await pool.query(`SELECT uid, installation_id, reminder_id, occurrence_id, lease_token
      FROM timetag_push_deliveries
      WHERE state='in_flight' AND lease_until < $1
      ORDER BY lease_until, uid, installation_id, reminder_id
      LIMIT $2`, [at(), boundedLimit(limit)]);
    for (const candidate of expired.rows) {
      await withTransaction(async (client) => {
        await lockAccount(client, candidate.uid);
        const key = [candidate.uid, candidate.installation_id, candidate.reminder_id, candidate.occurrence_id, candidate.lease_token];
        const locked = await client.query(`SELECT lease_until FROM timetag_push_deliveries
          WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
            AND state='in_flight' AND lease_token=$5
          FOR UPDATE`, key);
        if (!locked.rowCount) return;
        const current = at();
        const changed = await client.query(`UPDATE timetag_push_deliveries
          SET state='unknown', lease_token=NULL, lease_until=NULL, last_error='PUSH_DELIVERY_FAILED'
          WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
            AND state='in_flight' AND lease_token=$5 AND lease_until < $6
          RETURNING *`, [...key, current]);
        if (changed.rowCount) {
          await advanceAfterConsumption(client, changed.rows[0], current);
          await pruneTerminalDeliveries(client, candidate.uid);
          lastError = 'PUSH_DELIVERY_FAILED';
        }
      });
    }
    return withTransaction(async (client) => {
      // A lease means no provider call occurred. Only these rows may return to
      // queued. An expired in-flight lease is deliberately made unknown.
      await client.query(`WITH expired AS (
        SELECT d.uid, d.installation_id, d.reminder_id, d.occurrence_id
        FROM timetag_push_deliveries AS d
        WHERE d.state='leased' AND d.lease_until < $1
        ORDER BY d.lease_until, d.uid, d.installation_id, d.reminder_id
        FOR UPDATE SKIP LOCKED
        LIMIT $2
      ) UPDATE timetag_push_deliveries AS d
        SET state='queued', lease_token=NULL, lease_until=NULL
        FROM expired
        WHERE (d.uid, d.installation_id, d.reminder_id, d.occurrence_id) =
              (expired.uid, expired.installation_id, expired.reminder_id, expired.occurrence_id)`, [at(), boundedLimit(limit)]);
      const claimed = await client.query(`WITH candidates AS (
        SELECT d.uid, d.installation_id, d.reminder_id, d.occurrence_id
        FROM timetag_push_deliveries AS d
        JOIN timetag_push_installations AS s
          ON s.uid=d.uid AND s.installation_id=d.installation_id
        WHERE d.state='queued' AND d.next_attempt_at <= $1
          AND s.active=true AND (s.expires_at IS NULL OR s.expires_at > $1)
        ORDER BY d.due_at, d.uid, d.installation_id, d.reminder_id
        FOR UPDATE OF d SKIP LOCKED
        LIMIT $2
      ) UPDATE timetag_push_deliveries AS delivery
        SET state='leased', lease_token=gen_random_uuid(),
            lease_until=$1 + ($3 * interval '1 millisecond')
        FROM candidates
        WHERE (delivery.uid, delivery.installation_id, delivery.reminder_id, delivery.occurrence_id) =
              (candidates.uid, candidates.installation_id, candidates.reminder_id, candidates.occurrence_id)
        RETURNING delivery.*`, [at(), boundedLimit(limit), LEASE_MS]);
      return claimed.rows;
    });
  }

  async function prepareDispatch(client, row) {
    const delivery = await client.query(`SELECT d.*, r.record, r.active AS reminder_active, r.task_id, r.task_revision,
        r.intent_sequence AS current_intent, s.endpoint, s.auth_key, s.p256dh_key,
        s.version AS subscription_version, s.active AS subscription_active, s.expires_at,
        f.quiet_until
      FROM timetag_push_deliveries AS d
      LEFT JOIN timetag_push_reminders AS r
        ON r.uid=d.uid AND r.installation_id=d.installation_id AND r.reminder_id=d.reminder_id
      LEFT JOIN timetag_push_installations AS s
        ON s.uid=d.uid AND s.installation_id=d.installation_id
      LEFT JOIN timetag_push_focus AS f
        ON f.uid=d.uid AND f.installation_id=d.installation_id
      WHERE d.uid=$1 AND d.installation_id=$2 AND d.reminder_id=$3 AND d.occurrence_id=$4
        AND d.state='leased' AND d.lease_token=$5
      FOR UPDATE OF d`, [row.uid, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token]);
    const live = delivery.rows[0];
    if (!live) return null;
    const current = at();
    if (!live.lease_until || new Date(live.lease_until) < current) return null;
    const canonical = live.record?.schedule ? `${live.schedule_id}:${live.record.schedule.nextOccurrenceAt}` : null;
    if (!live.reminder_active || canonical !== live.occurrence_id || (live.intent_sequence !== null && !same(live.intent_sequence, live.current_intent))
      || !await canDeliverForTask(client, row.uid, live.task_id, live.task_revision)) {
      await terminalFromLease(client, row, 'cancelled', current);
      return null;
    }
    if (!isFresh(live.due_at, current)) {
      await terminalFromLease(client, row, 'missed', current);
      return null;
    }
    if (live.quiet_until && (new Date(live.quiet_until) > current || new Date(live.quiet_until) > new Date(live.due_at))) {
      await terminalFromLease(client, row, 'suppressed', current);
      return null;
    }
    if (!live.subscription_active || (live.expires_at && new Date(live.expires_at) <= current)) {
      await terminalFromLease(client, row, 'local', current);
      return null;
    }
    const marked = await client.query(`UPDATE timetag_push_deliveries
      SET state='in_flight', lease_until=$6
      WHERE uid=$1 AND installation_id=$2 AND reminder_id=$3 AND occurrence_id=$4
        AND state='leased' AND lease_token=$5
      RETURNING lease_until`, [
      row.uid, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token,
      new Date(current.valueOf() + LEASE_MS),
    ]);
    if (!marked.rowCount) return null;
    return {
      intentSequence: live.intent_sequence,
      taskId: live.task_id,
      request: {
        endpoint: live.endpoint,
        keys: { auth: live.auth_key, p256dh: live.p256dh_key },
        payload: payloadFor(live),
        subscriptionVersion: live.subscription_version,
      },
      dueAt: new Date(live.due_at),
      expiresAt: live.expires_at ? new Date(live.expires_at) : null,
      leaseUntil: new Date(marked.rows[0].lease_until),
    };
  }

  async function sendWithinLease(request, remainingMs) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('push send timed out'), { code: 'ETIMEDOUT' })), remainingMs);
    });
    try {
      // The executor invokes the sender synchronously and captures a thrown
      // error. Attach the race before releasing the dispatch lock.
      const provider = new Promise((resolve) => resolve(sendPush(request)));
      return statusOf(await Promise.race([provider, timeout]));
    } catch (error) {
      const rejectedStatus = statusOf(error);
      return rejectedStatus >= 400 && rejectedStatus < 500 ? rejectedStatus : Number.NaN;
    } finally {
      clearTimeout(timer);
    }
  }

  async function startDispatch(row) {
    const client = await pool.connect();
    let locked = false;
    let transactionOpen = false;
    let discard = true;
    try {
      // Sync and Push mutations use the transaction form of this same lock.
      // Hold the session form across COMMIT and synchronous sender entry so
      // cancellation can neither overtake the call nor wait on its result.
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [row.uid]);
      locked = true;
      transactionOpen = true;
      await client.query('BEGIN');
      const dispatch = await prepareDispatch(client, row);
      await client.query('COMMIT');
      transactionOpen = false;
      if (!dispatch) return null;

      const current = at();
      const remainingMs = dispatch.leaseUntil.valueOf() - current.valueOf();
      const unsent = !isFresh(dispatch.dueAt, current) ? 'missed'
        : dispatch.expiresAt && dispatch.expiresAt <= current ? 'local'
        : remainingMs <= 0 ? 'queued' : null;
      if (unsent) {
        // No provider invocation occurred. Settle the durable marker while
        // cancellation and other dispatchers still wait on the account lock.
        transactionOpen = true;
        await client.query('BEGIN');
        await settle(client, row, unsent, current);
        await client.query('COMMIT');
        transactionOpen = false;
        return null;
      }
      return { dispatch, providerStatus: sendWithinLease(dispatch.request, remainingMs) };
    } catch (error) {
      if (transactionOpen) {
        // If the transaction could not be cleared, close the session with
        // its lock instead of attempting to return the client to the pool.
        await client.query('ROLLBACK').catch(() => { locked = false; });
      }
      throw error;
    } finally {
      try {
        if (locked) {
          const result = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [row.uid]);
          discard = result.rows[0]?.unlocked !== true;
        }
      } catch {
        // A failed unlock leaves the lock state uncertain. Destroy the client.
      } finally {
        client.release(discard);
      }
    }
  }

  async function finishProviderResult(row, dispatch, status) {
    return withTransaction(async (client) => {
      await lockAccount(client, row.uid);
      const currentState = await client.query(`SELECT r.record, r.task_id, r.task_revision,
          r.active AS reminder_active, r.intent_sequence AS current_intent, s.version AS subscription_version
        FROM timetag_push_deliveries AS d
        LEFT JOIN timetag_push_reminders AS r
          ON r.uid=d.uid AND r.installation_id=d.installation_id AND r.reminder_id=d.reminder_id
        LEFT JOIN timetag_push_installations AS s
          ON s.uid=d.uid AND s.installation_id=d.installation_id
        WHERE d.uid=$1 AND d.installation_id=$2 AND d.reminder_id=$3 AND d.occurrence_id=$4
          AND d.state='in_flight' AND d.lease_token=$5
        FOR UPDATE OF d`, [row.uid, row.installation_id, row.reminder_id, row.occurrence_id, row.lease_token]);
      const live = currentState.rows[0];
      if (!live) return false;
      const current = at();
      if (status >= 200 && status < 300) return settle(client, row, 'sent', current);
      if (status === 404 || status === 410) {
        const done = await settle(client, row, 'failed', current, { lastError: 'PUSH_DELIVERY_FAILED' });
        if (done) {
          await client.query(`UPDATE timetag_push_installations
            SET active=false, version=version+1, updated_at=$4
            WHERE uid=$1 AND installation_id=$2 AND version=$3 AND active=true`, [
            row.uid, row.installation_id, dispatch.request.subscriptionVersion, current,
          ]);
          lastError = 'PUSH_DELIVERY_FAILED';
        }
        return done;
      }
      if (status === 429) {
        // A 429 is safe to retry only while the exact delivery, reminder and
        // subscription generation are still current. A late provider result
        // must never resurrect cancelled or rotated work.
        const canonical = live.record?.schedule ? `${row.schedule_id}:${live.record.schedule.nextOccurrenceAt}` : null;
        const retryCurrent = live.reminder_active && canonical === row.occurrence_id &&
          live.current_intent === dispatch.intentSequence && live.task_id === dispatch.taskId &&
          same(live.subscription_version, dispatch.request.subscriptionVersion) &&
          await canDeliverForTask(client, row.uid, live.task_id, live.task_revision);
        const nextAttempt = Number(row.attempt) + 1;
        if (retryCurrent && nextAttempt < MAX_ATTEMPTS) {
          return settle(client, row, 'queued', current, {
            attempt: nextAttempt,
            nextAttempt: new Date(current.valueOf() + retryDelay(Number(row.attempt))),
            lastError: 'PUSH_DELIVERY_FAILED',
          });
        }
      }
      // An explicit client-error response confirms refusal. An ambiguous
      // result must keep its occurrence fenced against local or remote replay.
      const state = status >= 400 && status < 500 ? 'failed' : 'unknown';
      const done = await settle(client, row, state, current, { lastError: 'PUSH_DELIVERY_FAILED' });
      if (done) lastError = 'PUSH_DELIVERY_FAILED';
      return done;
    });
  }

  async function recordDeliveryResult(row) {
    const started = await startDispatch(row);
    if (!started) return false;
    return finishProviderResult(row, started.dispatch, await started.providerStatus);
  }

  async function heartbeat() {
    const current = at();
    await pool.query(`INSERT INTO timetag_push_worker_state(name, heartbeat_at, last_error)
      VALUES('push',$1,$2)
      ON CONFLICT(name) DO UPDATE SET heartbeat_at=EXCLUDED.heartbeat_at, last_error=EXCLUDED.last_error`, [
      current, lastError === 'PUSH_DELIVERY_FAILED' ? lastError : null,
    ]);
  }

  async function recordPollFailure() {
    await pool.query(`INSERT INTO timetag_push_worker_state(name, heartbeat_at, last_error)
      VALUES('push',NULL,$1)
      ON CONFLICT(name) DO UPDATE SET last_error=EXCLUDED.last_error`, [POLL_FAILURE]);
  }

  async function health() {
    const current = at();
    const result = await pool.query(`SELECT w.heartbeat_at, w.last_error,
        (SELECT min(due_at) FROM timetag_push_deliveries WHERE state='queued') AS oldest,
        (SELECT count(*)::int FROM timetag_push_deliveries
          WHERE state='unknown' OR (state='in_flight' AND lease_until < $1)) AS unknown_count
      FROM (SELECT 1) AS singleton
      LEFT JOIN timetag_push_worker_state AS w ON w.name='push'`, [current]);
    const row = result.rows[0];
    const heartbeatAt = row?.heartbeat_at ? new Date(row.heartbeat_at) : null;
    const oldest = row?.oldest ? new Date(row.oldest) : null;
    return {
      healthy: Boolean(row?.last_error !== POLL_FAILURE && heartbeatAt &&
        heartbeatAt.valueOf() >= current.valueOf() - HEALTHY_HEARTBEAT_MS),
      heartbeatAt: heartbeatAt?.toISOString() ?? null,
      oldestQueuedAgeMs: oldest ? Math.max(0, current.valueOf() - oldest.valueOf()) : null,
      unknownCount: Number(row?.unknown_count ?? 0),
      lastError: [POLL_FAILURE, 'PUSH_DELIVERY_FAILED'].includes(row?.last_error) ? row.last_error : null,
    };
  }

  return { claimDueDeliveries, recordDeliveryResult, heartbeat, recordPollFailure, health };
}

module.exports = { createOutbox };
