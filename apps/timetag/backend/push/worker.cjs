const { createPushService } = require('./service.cjs');

function createPushWorker({ service, clock = () => Date.now(), intervalMs = 15_000 }) {
  let timer;
  let running = false;
  async function runOnce() {
    if (running) return { claimed: 0, now: new Date(clock()).toISOString() };
    running = true;
    try {
      service.heartbeat();
      let claimed = 0;
      // Lease one row immediately before dispatch. A sequential sender cannot
      // let a batch of later rows expire while earlier provider calls run.
      while (true) {
        const [row] = service.claimDueDeliveries(1);
        if (!row) break;
        claimed += 1;
        await service.recordDeliveryResult(row);
        service.heartbeat();
      }
      return { claimed, now: new Date(clock()).toISOString() };
    } finally { running = false; }
  }
  function start() { if (!timer) { runOnce().catch(() => {}); timer = setInterval(() => { runOnce().catch(() => {}); }, intervalMs); } }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }
  return { start, runOnce, stop };
}
function createPushWorkerFromEnvironment() { return createPushWorker({ service: createPushService({ dataDir: process.env.TIMETAG_PUSH_DATA_DIR, vapid: { subject: process.env.TIMETAG_PUSH_VAPID_SUBJECT, publicKey: process.env.TIMETAG_PUSH_VAPID_PUBLIC_KEY, privateKey: process.env.TIMETAG_PUSH_VAPID_PRIVATE_KEY } }) }); }
if (require.main === module) createPushWorkerFromEnvironment().start();
module.exports = { createPushWorker, createPushWorkerFromEnvironment };
