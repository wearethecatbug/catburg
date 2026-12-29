'use strict';

// Runtime/worker oracle: no provider, database, VAPID key, or listener is
// created. The VAPID module is temporarily stubbed only to reach the public
// configuration boundary below.
const assert = require('node:assert/strict');
const test = require('node:test');

const { createPushRuntimeFromEnvironment } = require('../runtime.cjs');
const { createPushWorker } = require('../worker.cjs');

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
        environment: {
          TIMETAG_AUTH_PROVIDER: 'firebase-production',
          TIMETAG_PUSH_VAPID_SUBJECT: 'mailto:ops@example.test',
          TIMETAG_PUSH_VAPID_PUBLIC_KEY: 'test-public-key',
          TIMETAG_PUSH_VAPID_PRIVATE_KEY: 'test-private-key',
        },
      }),
      (error) => error?.code === 'PUSH_DATABASE_REQUIRED',
    );
  });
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
