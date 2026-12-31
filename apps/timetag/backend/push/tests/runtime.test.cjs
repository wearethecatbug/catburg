'use strict';

// The default selection uses no database or provider. The real pool recovery
// case additionally requires explicit opt-in and the disposable PG fixture.
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const test = require('node:test');

const { createPushRuntimeFromEnvironment } = require('../runtime.cjs');
const { createPushWorker } = require('../worker.cjs');
const { createFixtureSchemaName, quoteFixtureSchema, requireDisposablePostgres } = require('../../sync/tests/fixture-isolation.cjs');

const vapidEnvironment = {
  TIMETAG_AUTH_PROVIDER: 'firebase-production',
  TIMETAG_PUSH_VAPID_SUBJECT: 'mailto:ops@example.test',
  TIMETAG_PUSH_VAPID_PUBLIC_KEY: 'test-public-key',
  TIMETAG_PUSH_VAPID_PRIVATE_KEY: 'test-private-key',
};

function captureIdleDiagnostic(t) {
  const output = [];
  const stderr = t.mock.method(process.stderr, 'write', (chunk) => {
    output.push(String(chunk));
    return true;
  });
  return {
    restore: () => stderr.mock.restore(),
    assertFixed: () => assert.ok(/^(?:\[[a-z-]{1,40}\] )?PUSH_DATABASE_IDLE_ERROR$/.test(output.join('').trim()),
      'the owned pool emits one fixed redacted idle diagnostic'),
  };
}

async function withVapidValidationStub(t, work) {
  const webPush = require('web-push');
  const original = webPush.setVapidDetails;
  webPush.setVapidDetails = () => {};
  t.after(() => { webPush.setVapidDetails = original; });
  return work();
}

test('production runtime refuses missing PostgreSQL rather than silently selecting SQLite', async (t) => {
  await withVapidValidationStub(t, async () => {
    await assert.rejects(
      createPushRuntimeFromEnvironment({
        environment: vapidEnvironment,
      }),
      (error) => error?.code === 'PUSH_DATABASE_REQUIRED',
    );
  });
});

test('owned Push pool handles idle errors before migration and closes after failed startup', async (t) => {
  const pg = require('pg');
  const Pool = pg.Pool;
  const idleError = Object.assign(new Error('synthetic PRIVATE_IDLE_2D6F detail'), { code: '75SYN' });
  const migrationError = new Error('synthetic migration connection failure');
  const events = [];
  const observed = [];
  let runtimeListeners;
  pg.Pool = class extends EventEmitter {
    constructor() {
      super();
      events.push('construct');
    }

    async connect() {
      events.push('migration-connect');
      runtimeListeners = this.listenerCount('error');
      // Observe the event independently so baseline RED can reach the startup
      // rejection and cleanup assertions without an unhandled test error.
      this.once('error', (error) => observed.push(error));
      this.emit('error', idleError);
      throw migrationError;
    }

    async query() { assert.fail('a failed migration cannot reach a pool query'); }

    async end() { events.push('end'); }
  };
  t.after(() => { pg.Pool = Pool; });
  await withVapidValidationStub(t, async () => {
    const diagnostic = captureIdleDiagnostic(t);
    try {
      await assert.rejects(createPushRuntimeFromEnvironment({
        environment: { ...vapidEnvironment, TIMETAG_SYNC_DATABASE_URL: 'postgres://127.0.0.1/synthetic' },
      }), (error) => error === migrationError);
    } finally { diagnostic.restore(); }
    assert.deepEqual(events, ['construct', 'migration-connect', 'end']);
    assert.deepEqual(observed, [idleError]);
    assert.ok(runtimeListeners > 0, 'the runtime observes idle errors before the first migration connection');
    diagnostic.assertFixed();
  });
});

test('owned Push runtime replaces a lost PostgreSQL idle connection and closes', {
  skip: process.env.TIMETAG_PUSH_TEST_RUNTIME_POSTGRES !== '1' && 'requires explicit owned Push runtime PostgreSQL opt-in',
  timeout: 20_000,
}, async (t) => {
  const config = requireDisposablePostgres();
  const pg = require('pg');
  const { Pool } = pg;
  const schema = createFixtureSchemaName();
  const quoted = quoteFixtureSchema(schema);
  const admin = new Pool(config);
  const databaseUrl = new URL(`postgresql://${config.host}:${config.port}/${config.database}`);
  databaseUrl.username = config.user;
  databaseUrl.password = config.password;
  databaseUrl.searchParams.set('options', `-c search_path=${schema}`);
  databaseUrl.searchParams.set('application_name', schema);
  const connected = [];
  const acquired = [];
  let runtime, runtimePool, created = false, closed = false;
  try {
    const version = await admin.query('SHOW server_version_num');
    assert.equal(Math.floor(Number(version.rows[0].server_version_num) / 10000), 16, 'fixture must be PostgreSQL 16');
    await admin.query(`CREATE SCHEMA ${quoted}`);
    created = true;
    pg.Pool = class extends Pool {
      constructor(options) {
        super(options);
        runtimePool = this;
        this.on('connect', (client) => connected.push(client.processID));
        this.on('acquire', (client) => acquired.push(client.processID));
      }
    };
    t.after(() => { pg.Pool = Pool; });
    runtime = await withVapidValidationStub(t, () => createPushRuntimeFromEnvironment({
      environment: { ...vapidEnvironment, TIMETAG_SYNC_DATABASE_URL: databaseUrl.toString() },
    }));
    assert.equal(runtime.database, 'postgres');
    const querySubscription = () => runtime.service.getSubscription('synthetic-account', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const missing = { state: 'missing', subscriptionVersion: null, expiresAt: null };
    assert.deepEqual(await querySubscription(), missing);

    await admin.query(`ALTER TABLE ${quoted}.timetag_push_installations RENAME TO fixture_hidden_installations`);
    try {
      await assert.rejects(querySubscription(), (error) => error?.code === '42P01', 'a real failed request query still rejects');
    } finally {
      await admin.query(`ALTER TABLE ${quoted}.fixture_hidden_installations RENAME TO timetag_push_installations`);
    }
    assert.deepEqual(await querySubscription(), missing);
    const pid = acquired.at(-1);
    assert.ok(Number.isSafeInteger(pid) && connected.includes(pid));
    assert.equal(runtimePool.idleCount, 1);
    const diagnostic = captureIdleDiagnostic(t);
    try {
      // Correlate the real idle pool event with the exact client. The one-shot
      // observation also lets a missing production listener reach behavioral RED.
      const [fault, terminated] = await Promise.all([
        once(runtimePool, 'error', { signal: AbortSignal.timeout(5_000) }),
        admin.query(`SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
          WHERE pid=$1 AND application_name=$2 AND datname=$3 AND usename=$4 AND state='idle'`,
        [pid, schema, config.database, config.user]),
      ]);
      assert.deepEqual(terminated.rows, [{ terminated: true }], 'only the correlated idle fixture backend is terminated');
      assert.equal(fault[1].processID, pid);
      assert.ok(fault[0] instanceof Error);
    } finally { diagnostic.restore(); }

    assert.deepEqual(await querySubscription(), missing, 'the runtime completes a real query after the idle loss');
    const replacementPid = acquired.at(-1);
    assert.ok(Number.isSafeInteger(replacementPid) && replacementPid !== pid && connected.includes(replacementPid),
      'the successful request acquired a distinct connected backend');
    await runtime.close();
    closed = true;
    assert.equal(runtimePool.totalCount, 0, 'the runtime closes its replacement connection before returning');
    await assert.rejects(querySubscription(), /pool after calling end/);
    diagnostic.assertFixed();
  } finally {
    try { if (runtime && !closed) await runtime.close(); }
    finally {
      try { if (created) await admin.query(`DROP SCHEMA ${quoted} CASCADE`); }
      finally { await admin.end(); }
    }
  }
});

test('worker supervisor writes only the operational code when heartbeat fails', async (t) => {
  const output = [];
  let heartbeats = 0;
  const worker = createPushWorker({
    service: {
      async claimDueDeliveries() { return []; },
      async heartbeat() {
        heartbeats += 1;
        throw new Error('heartbeat failed');
      },
    },
    clock: () => Date.parse('2026-12-26T12:00:00.000Z'),
  });

  const stderr = t.mock.method(process.stderr, 'write', (chunk) => {
    output.push(String(chunk));
    return true;
  });
  let result;
  try {
    result = await worker.start();
  } finally {
    try {
      await worker.stop();
    } finally {
      stderr.mock.restore();
    }
  }
  assert.equal(heartbeats, 1, 'the supervised poll actually reached the failing heartbeat');
  assert.equal(result.failed, true);
  assert.equal(output.join('').trim(), '[timetag-push-worker] PUSH_RUNTIME_UNAVAILABLE');
});

test('stopping a worker waits for its active controlled sender and claims no later row', async () => {
  let release;
  const senderReleased = new Promise((resolve) => { release = resolve; });
  let entered;
  const senderEntered = new Promise((resolve) => { entered = resolve; });
  let claims = 0;
  let completed = 0;
  const row = { occurrence_id: 'first' };
  const worker = createPushWorker({
    service: {
      async heartbeat() {},
      async claimDueDeliveries() { claims += 1; return claims === 1 ? [row] : []; },
      async recordDeliveryResult(value) {
        assert.equal(value, row);
        entered();
        await senderReleased;
        completed += 1;
      },
    },
  });

  const running = worker.start();
  await senderEntered;
  const stopping = worker.stop();
  assert.equal(claims, 1, 'stop prevents the next claim while a sender is active');
  release();
  await stopping;
  const result = await running;
  assert.equal(completed, 1);
  assert.equal(result.claimed, 1);
  assert.equal(claims, 1, 'the completed sender did not begin another dispatch after stop');
});
