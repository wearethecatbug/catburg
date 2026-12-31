const { createPushRuntimeFromEnvironment, operationalErrorCode } = require('./runtime.cjs');

function defaultSupervisor(error) {
  process.stderr.write(`[timetag-push-worker] ${operationalErrorCode(error)}\n`);
}

function createPushWorker({ service, clock = () => Date.now(), intervalMs = 15_000, onError = defaultSupervisor }) {
  let timer;
  let running = false;
  let stopping = false;
  let activeRun = Promise.resolve();
  async function runOnce() {
    if (running) return { claimed: 0, now: new Date(clock()).toISOString() };
    running = true;
    try {
      let claimed = 0;
      // Lease one row immediately before dispatch. A sequential sender cannot
      // let a batch of later rows expire while earlier provider calls run.
      while (!stopping) {
        const [row] = await service.claimDueDeliveries(1);
        if (!row) {
          await service.heartbeat();
          break;
        }
        claimed += 1;
        await service.recordDeliveryResult(row);
        await service.heartbeat();
      }
      return { claimed, now: new Date(clock()).toISOString() };
    } catch (error) {
      // A database outage can also prevent recording the failure. Preserve
      // the last successful heartbeat so it ages out, and report the poll error.
      try { await service.recordPollFailure?.(); }
      catch { /* The supervisor reports the original error. */ }
      throw error;
    } finally { running = false; }
  }
  function supervise() {
    if (running) return activeRun;
    activeRun = runOnce().catch(async (error) => {
      try { await onError(error); }
      catch { defaultSupervisor(error); }
      return { claimed: 0, failed: true, now: new Date(clock()).toISOString() };
    });
    return activeRun;
  }
  function start() {
    if (!timer && !stopping) {
      timer = setInterval(() => { void supervise(); }, intervalMs);
      return supervise();
    }
    return activeRun;
  }
  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    await activeRun;
  }
  return { start, runOnce, stop };
}
async function createPushWorkerFromEnvironment() {
  const runtime = await createPushRuntimeFromEnvironment();
  const worker = createPushWorker({ service: runtime.service });
  // The runtime is intentionally private operational state: callers retain
  // the prior worker-shaped result while this launcher owns its pool lifetime.
  Object.defineProperty(worker, 'runtime', { value: runtime });
  return worker;
}
async function startFromEnvironment() {
  const worker = await createPushWorkerFromEnvironment();
  const { runtime } = worker;
  let stopping = false;
  const shutdown = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    try { await worker.stop(); await runtime.close(); }
    catch (error) { defaultSupervisor(error); exitCode = 1; }
    process.exitCode = exitCode;
  };
  const onSignal = () => { void shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  await worker.start();
  return { worker, runtime, shutdown };
}
if (require.main === module) startFromEnvironment().catch((error) => { defaultSupervisor(error); process.exitCode = 1; });
module.exports = { createPushWorker, createPushWorkerFromEnvironment, startFromEnvironment };
