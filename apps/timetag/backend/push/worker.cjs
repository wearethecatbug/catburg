const { createPushService } = require('./service.cjs');

function createPushWorker({ service, clock = () => Date.now(), intervalMs = 15_000 }) {
  let timer;
  let running = false;
  async function runOnce() {
    if (running) return { claimed: 0, now: new Date(clock()).toISOString() };
    running = true;
    try {
      service.heartbeat();
      const rows = service.claimDueDeliveries();
      for (const row of rows) await service.recordDeliveryResult(row);
      return { claimed: rows.length, now: new Date(clock()).toISOString() };
    } finally { running = false; }
  }
  function start() { if (!timer) { runOnce().catch(() => {}); timer = setInterval(() => { runOnce().catch(() => {}); }, intervalMs); } }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }
  return { start, runOnce, stop };
}
function createPushWorkerFromEnvironment() { return createPushWorker({ service: createPushService({ dataDir: process.env.TIMETAG_PUSH_DATA_DIR, vapid: { subject: process.env.TIMETAG_PUSH_VAPID_SUBJECT, publicKey: process.env.TIMETAG_PUSH_VAPID_PUBLIC_KEY, privateKey: process.env.TIMETAG_PUSH_VAPID_PRIVATE_KEY } }) }); }
if (require.main === module) createPushWorkerFromEnvironment().start();
module.exports = { createPushWorker, createPushWorkerFromEnvironment };
