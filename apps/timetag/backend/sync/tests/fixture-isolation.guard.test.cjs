"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createDeterministicClock,
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
} = require("./fixture-isolation.cjs");

const safeEnvironment = Object.freeze({
  TIMETAG_SYNC_TEST_POSTGRES: "1",
  PGHOST: "127.0.0.1",
  PGPORT: "45873",
  PGUSER: "timetag_fixture",
  PGDATABASE: "timetag_disposable",
  PGPASSWORD: "fixture-only-password",
});

test("sync integration fixture fails closed without explicit disposable PostgreSQL opt-in", () => {
  assert.throws(() => requireDisposablePostgres({ ...safeEnvironment, TIMETAG_SYNC_TEST_POSTGRES: undefined }), {
    code: "SYNC_FIXTURE_REFUSED",
  });
  assert.throws(() => requireDisposablePostgres({ ...safeEnvironment, PGHOST: "localhost" }), {
    code: "SYNC_FIXTURE_REFUSED",
  });
  assert.throws(() => requireDisposablePostgres({ ...safeEnvironment, PGDATABASE: "postgres" }), {
    code: "SYNC_FIXTURE_REFUSED",
  });
});

test("sync integration fixture rejects URLs, inherited service lookup, and omitted connection fields", () => {
  for (const candidate of [
    { ...safeEnvironment, DATABASE_URL: "postgres://not-allowed" },
    { ...safeEnvironment, PGSERVICE: "developer-default" },
    { ...safeEnvironment, PGPORT: undefined },
    { ...safeEnvironment, PGPASSWORD: "" },
  ]) {
    assert.throws(() => requireDisposablePostgres(candidate), { code: "SYNC_FIXTURE_REFUSED" });
  }
  assert.deepEqual(requireDisposablePostgres(safeEnvironment), {
    host: "127.0.0.1", port: 45873, user: "timetag_fixture", database: "timetag_disposable", password: "fixture-only-password",
  });
});

test("sync fixture cleanup can name only an owned randomized schema", () => {
  const owned = createFixtureSchemaName(() => Buffer.from("0123456789abcdef01234567", "hex"));
  assert.equal(owned, "timetag_sync_fixture_0123456789abcdef01234567");
  assert.equal(quoteFixtureSchema(owned), `"${owned}"`);
  assert.throws(() => quoteFixtureSchema("public"), { code: "SYNC_FIXTURE_REFUSED" });
});

test("sync fixture clock is deterministic and rejects reverse time", () => {
  const clock = createDeterministicClock();
  assert.equal(clock.now().toISOString(), "2026-12-26T12:00:00.000Z");
  assert.equal(clock.advance(30 * 24 * 60 * 60 * 1000).toISOString(), "2027-01-25T12:00:00.000Z");
  assert.throws(() => clock.advance(-1), TypeError);
});
