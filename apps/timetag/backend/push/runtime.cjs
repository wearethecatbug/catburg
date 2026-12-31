'use strict';

const { createPushService, createPostgresPushService } = require('./service.cjs');

class PushRuntimeConfigurationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function nonEmptyEnvironmentValue(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value);
}

function vapidFromEnvironment(environment) {
  const vapid = {
    subject: environment.TIMETAG_PUSH_VAPID_SUBJECT,
    publicKey: environment.TIMETAG_PUSH_VAPID_PUBLIC_KEY,
    privateKey: environment.TIMETAG_PUSH_VAPID_PRIVATE_KEY,
  };
  if (!Object.values(vapid).every(nonEmptyEnvironmentValue)) {
    throw new PushRuntimeConfigurationError('PUSH_VAPID_CONFIGURATION_INVALID');
  }
  try {
    // Let the provider library validate the actual VAPID formats before a
    // service becomes available. This configures no network activity.
    require('web-push').setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  } catch {
    throw new PushRuntimeConfigurationError('PUSH_VAPID_CONFIGURATION_INVALID');
  }
  return vapid;
}

function postgresUrlFromEnvironment(environment) {
  const value = environment.TIMETAG_SYNC_DATABASE_URL;
  if (value === undefined || value === '') return null;
  if (!nonEmptyEnvironmentValue(value)) throw new PushRuntimeConfigurationError('PUSH_DATABASE_CONFIGURATION_INVALID');
  try {
    const url = new URL(value);
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('unsupported scheme');
  } catch {
    throw new PushRuntimeConfigurationError('PUSH_DATABASE_CONFIGURATION_INVALID');
  }
  return value;
}

function operationalErrorCode(error) {
  if (error instanceof PushRuntimeConfigurationError) return error.code;
  return 'PUSH_RUNTIME_UNAVAILABLE';
}

/**
 * Creates one process-owned push runtime. PostgreSQL pools created here are
 * closed here; injected pools remain wholly caller-owned at the service seam.
 */
async function createPushRuntimeFromEnvironment({ environment = process.env } = {}) {
  const vapid = vapidFromEnvironment(environment);
  const databaseUrl = postgresUrlFromEnvironment(environment);
  if (environment.TIMETAG_AUTH_PROVIDER === 'firebase-production' && !databaseUrl) {
    throw new PushRuntimeConfigurationError('PUSH_DATABASE_REQUIRED');
  }

  if (!databaseUrl) {
    const service = createPushService({ dataDir: environment.TIMETAG_PUSH_DATA_DIR, vapid });
    return {
      service,
      async close() { await service.close(); },
      database: 'sqlite',
    };
  }

  let pool;
  try {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: databaseUrl });
    pool.on('error', () => {
      process.stderr.write('[timetag-push-runtime] PUSH_DATABASE_IDLE_ERROR\n');
    });
    const service = createPostgresPushService({ pool, vapid });
    await service.migrate();
    return {
      service,
      async close() { await pool.end(); },
      database: 'postgres',
    };
  } catch (error) {
    await pool?.end().catch(() => {});
    throw error;
  }
}

module.exports = {
  PushRuntimeConfigurationError,
  createPushRuntimeFromEnvironment,
  operationalErrorCode,
};
