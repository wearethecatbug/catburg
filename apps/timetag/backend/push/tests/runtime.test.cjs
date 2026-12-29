'use strict';

// Runtime/worker oracle: no provider, database, VAPID key, or listener is
// created. The VAPID module is temporarily stubbed only to reach the public
// configuration boundary below.
const assert = require('node:assert/strict');
const test = require('node:test');

const { createPushRuntimeFromEnvironment, operationalErrorCode } = require('../runtime.cjs');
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

test('worker supervisor exposes only the operational code when its service fails', async () => {
  const reports = [];
  const worker = createPushWorker({
    service: { async heartbeat() { throw new Error('postgres://user:secret@example.test/private'); } },
    clock: () => Date.parse('2026-12-26T12:00:00.000Z'),
    onError: async (error) => { reports.push(operationalErrorCode(error)); },
  });

  const result = await worker.start();
  await worker.stop();
  assert.deepEqual(reports, ['PUSH_RUNTIME_UNAVAILABLE']);
  assert.equal(result.failed, true);
  assert.equal(JSON.stringify(reports).includes('secret'), false);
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
