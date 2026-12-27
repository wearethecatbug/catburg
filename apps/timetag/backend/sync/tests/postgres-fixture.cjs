"use strict";

const {
  createDeterministicClock,
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
} = require("./fixture-isolation.cjs");

async function createSyncPostgresFixture(t, { at = "2026-12-26T12:00:00.000Z" } = {}) {
  const config = requireDisposablePostgres();
  const { Pool } = require("pg");
  const schema = createFixtureSchemaName();
  const quotedSchema = quoteFixtureSchema(schema);
  const admin = new Pool(config);
  const clock = createDeterministicClock(at);
  let pool;
  let schemaCreated = false;
  try {
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    schemaCreated = true;
    pool = new Pool({ ...config, options: `-c search_path=${schema}` });
    // The test owns only this schema; migrations must never default to public.
    const { createSyncService } = require("../service.cjs");
    const service = createSyncService({ pool, now: () => clock.now().getTime() });
    await service.migrate();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
      await admin.end();
    });
    return { clock, pool, schema, service };
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    if (schemaCreated) await admin.query(`DROP SCHEMA ${quotedSchema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
    throw error;
  }
}

module.exports = { createSyncPostgresFixture };
