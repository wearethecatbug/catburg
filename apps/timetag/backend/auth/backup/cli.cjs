"use strict";

const path = require("node:path");
const { Pool } = require("pg");
const { createBackupService } = require("./index.cjs");

const DAY_WINDOW_MS = 23 * 60 * 60 * 1000;
const RETRIES_MS = Object.freeze([5 * 60 * 1000, 10 * 60 * 1000, 15 * 60 * 1000]);
const OUTAGE_RETRY_MS = 15 * 60 * 1000;
const CONNECTION_TIMEOUT_MS = 2 * 1000;

function configuredService() {
  const databaseUrl = process.env.TIMETAG_SYNC_DATABASE_URL;
  const directory = process.env.TIMETAG_BACKUP_DIRECTORY;
  const encodedKey = process.env.TIMETAG_BACKUP_KEY_BASE64;
  if (!databaseUrl || !directory || !encodedKey) throw new Error("TIMETAG_SYNC_DATABASE_URL, TIMETAG_BACKUP_DIRECTORY and TIMETAG_BACKUP_KEY_BASE64 are required");
  const key = Buffer.from(encodedKey, "base64");
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: CONNECTION_TIMEOUT_MS });
  return { pool, service: createBackupService({ pool, directory: path.resolve(directory), key }) };
}

function redactedError(error) {
  return error && error.code === "TIMETAG_BACKUP_REFUSED" ? "BACKUP_REFUSED" : "BACKUP_FAILED";
}

async function runOnce({ service, report = () => {}, recovery = false } = {}) {
  if (!service || typeof service.runScheduled !== "function") throw new TypeError("service.runScheduled is required");
  if (typeof report !== "function") throw new TypeError("report is required");
  const receipt = await service.runScheduled();
  if (receipt.retentionWarnings > 0) report({ kind: "retention_warning", code: "BACKUP_ARTIFACT_SKIPPED", count: receipt.retentionWarnings });
  if (receipt.cleanupWarnings > 0) report({ kind: "retention_warning", code: "BACKUP_ARTIFACT_CLEANUP_FAILED", count: receipt.cleanupWarnings });
  report({ kind: "success", ...receipt, ...(recovery ? { recovery: true } : {}) });
  return receipt;
}

async function runScheduler({ service, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), report = () => {}, keepRunning = () => true } = {}) {
  if (!service || typeof service.runScheduled !== "function") throw new TypeError("service.runScheduled is required");
  if (typeof now !== "function" || typeof sleep !== "function" || typeof report !== "function" || typeof keepRunning !== "function") throw new TypeError("scheduler hooks must be functions");
  async function attempt(recovery) {
    try {
      await runOnce({ service, report, recovery });
      return true;
    } catch (error) {
      report({ kind: "failure", code: redactedError(error) });
      return false;
    }
  }

  while (keepRunning()) {
    const started = now();
    if (!Number.isSafeInteger(started)) throw new TypeError("scheduler clock must return epoch milliseconds");
    let success = false;
    for (const delay of [0, ...RETRIES_MS]) {
      if (delay) await sleep(delay);
      if (!keepRunning()) return;
      if (await attempt(false)) { success = true; break; }
    }
    if (!success) {
      report({ kind: "stale", code: "BACKUP_STALE" });
      while (keepRunning()) {
        await sleep(OUTAGE_RETRY_MS);
        if (!keepRunning()) return;
        if (await attempt(true)) { success = true; break; }
      }
    }
    if (success && keepRunning()) await sleep(DAY_WINDOW_MS);
  }
}

async function main() {
  const command = process.argv[2] || "run";
  if (!["run", "daemon"].includes(command)) throw new Error("usage: node backend/auth/backup/cli.cjs [run|daemon]");
  const { pool, service } = configuredService();
  const report = (event) => process[event.kind === "success" ? "stdout" : "stderr"].write(`${JSON.stringify(event)}\n`);
  try {
    if (process.platform === "win32") report({ kind: "durability_warning", code: "BACKUP_WINDOWS_DIRECTORY_SYNC_UNAVAILABLE" });
    if (command === "run") await runOnce({ service, report });
    else await runScheduler({ service, report });
  }
  finally { if (command === "run") await pool.end(); }
}

if (require.main === module) main().catch((error) => { process.stderr.write(`TimeTag backup refused: ${redactedError(error)}\n`); process.exitCode = 1; });

module.exports = { runOnce, runScheduler, redactedError, RETRIES_MS, OUTAGE_RETRY_MS, DAY_WINDOW_MS };
