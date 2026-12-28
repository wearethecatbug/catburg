"use strict";

const crypto = require("node:crypto");

const REQUIRED_ENVIRONMENT = Object.freeze({
  TIMETAG_SYNC_TEST_POSTGRES: "1",
  PGHOST: "127.0.0.1",
  PGUSER: "timetag_fixture",
  PGDATABASE: "timetag_disposable",
});

const FORBIDDEN_ENVIRONMENT = Object.freeze([
  "DATABASE_URL",
  "PGURL",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGPASSFILE",
  "PGHOSTADDR",
]);

function fixtureError(message) {
  const error = new Error(`TimeTag sync PostgreSQL fixture refused: ${message}`);
  error.code = "SYNC_FIXTURE_REFUSED";
  return error;
}

function requireDisposablePostgres(environment = process.env) {
  for (const [name, expected] of Object.entries(REQUIRED_ENVIRONMENT)) {
    if (environment[name] !== expected) {
      throw fixtureError(`${name} must be exactly ${JSON.stringify(expected)}`);
    }
  }
  if (!/^[1-9][0-9]{1,4}$/.test(environment.PGPORT || "")) {
    throw fixtureError("PGPORT must be an explicit numeric loopback fixture port");
  }
  if (!environment.PGPASSWORD) {
    throw fixtureError("PGPASSWORD must be nonempty");
  }
  for (const name of FORBIDDEN_ENVIRONMENT) {
    if (environment[name]) throw fixtureError(`${name} is prohibited`);
  }
  return Object.freeze({
    host: environment.PGHOST,
    port: Number(environment.PGPORT),
    user: environment.PGUSER,
    database: environment.PGDATABASE,
    password: environment.PGPASSWORD,
  });
}

function createFixtureSchemaName(randomBytes = crypto.randomBytes) {
  const suffix = randomBytes(12).toString("hex");
  if (!/^[a-f0-9]{24}$/.test(suffix)) throw fixtureError("fixture random source returned an unsafe schema suffix");
  return `timetag_sync_fixture_${suffix}`;
}

function quoteFixtureSchema(schema) {
  if (!/^timetag_sync_fixture_[a-f0-9]{24}$/.test(schema)) {
    throw fixtureError("cleanup target is not an owned fixture schema");
  }
  return `"${schema}"`;
}

function createDeterministicClock(iso = "2026-12-26T12:00:00.000Z") {
  const initial = new Date(iso);
  if (Number.isNaN(initial.getTime())) throw new TypeError("clock requires canonical UTC input");
  let milliseconds = initial.getTime();
  return Object.freeze({
    now: () => new Date(milliseconds),
    advance: (amount) => {
      if (!Number.isSafeInteger(amount) || amount < 0) throw new TypeError("clock advance requires nonnegative milliseconds");
      milliseconds += amount;
      return new Date(milliseconds);
    },
  });
}

module.exports = {
  createDeterministicClock,
  createFixtureSchemaName,
  quoteFixtureSchema,
  requireDisposablePostgres,
};
