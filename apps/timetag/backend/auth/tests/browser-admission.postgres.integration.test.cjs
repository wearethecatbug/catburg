"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { quoteFixtureSchema, requireDisposablePostgres } = require("../../sync/tests/fixture-isolation.cjs");
const { createSyncPostgresFixture } = require("../../sync/tests/postgres-fixture.cjs");
const { AdmissionUnavailableError, createBrowserAdmission } = require("../admission.cjs");
const { ADMISSION_SCOPE_TABLE, createPostgresAdmissionStore, createPostgresPublicationStore, openAdmissionStores, provisionBrowserAdmissionFromEnvironment } = require("../admission-store.cjs");
const { requireVerifiedAccount } = require("../http.cjs");
const { createFirebaseProductionAuthService } = require("../firebase-production-service.cjs");
const { createPostgresPushServiceForTest } = require("../../push/service.cjs");
const {
  accountExitHistories, createLocalDepartedBindingProvider, departedBindingHistories, exerciseDepartedBinding, exerciseOfflineAccountRecovery,
  credentialLookupEnvironment, credentialLookupPublicationTable, credentialLookupRootTable, exerciseCredentialLookupProvisioning,
  browserLedger, coldHistories, credentials, defaultWithdrawalHistories, exerciseConsumptionAcknowledgementLoss, exerciseDuplicateAcknowledgementLoss,
  exerciseDefaultBeginReplay, exerciseDefaultDeparture, exerciseDefaultEffectRecovery, exerciseDefaultOutage, exerciseDefaultProvisioning,
  exerciseDefaultWithdrawal, exerciseDefaultWriteRetirement,
  exerciseLostPublications, exerciseOutage, exerciseReservationTransitions, exerciseSelectedPublication,
  exerciseSelectedBinding, exerciseTerminalOutage, histories, publicationHistories, selectedBindingHistories, selectedCredentials, subscriptionHistories,
} = require("./browser-admission.contract.test.cjs");

const projectId = "timetag-admission-fixture";
const sessionTtlMs = 60 * 60 * 1000;

function createFixtureFirebase(pool, now, { auth, fetchImpl }) {
  return createFirebaseProductionAuthService({
    pool,
    now,
    environment: {
      TIMETAG_AUTH_PROVIDER: "firebase-production",
      TIMETAG_AUTH_ORIGIN: "https://timetag.example.test",
      TIMETAG_SYNC_DATABASE_URL: "postgres://unused-with-injected-pool",
      TIMETAG_FIREBASE_PROJECT_ID: projectId,
      TIMETAG_FIREBASE_WEB_API_KEY: "unused-synthetic-web-key",
      TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON: JSON.stringify({
        project_id: projectId,
        client_email: "admission-fixture@example.test",
        private_key: "SYNTHETIC BEGIN PRIVATE KEY FOR INJECTED AUTH ONLY",
      }),
    },
    auth,
    fetchImpl,
  });
}

function createSyntheticProvider(pool, now) {
  const uid = "admission-fixture-account";
  const idToken = "synthetic-admission-id-token";
  const authTime = Math.floor(now() / 1000);
  const identity = { uid, email: credentials.email, emailVerified: true };
  return createFixtureFirebase(pool, now, {
    auth: {
      async verifyIdToken(token, checkRevoked) {
        assert.equal(token, idToken);
        assert.equal(checkRevoked, true);
        return {
          ...identity, sub: uid, aud: projectId, iss: `https://securetoken.google.com/${projectId}`,
          exp: authTime + 3600, auth_time: authTime,
        };
      },
      async getUser(requestedUid) {
        assert.equal(requestedUid, uid);
        return identity;
      },
    },
    async fetchImpl(url, init) {
      assert.equal(new URL(url).pathname, "/v1/accounts:signInWithPassword");
      assert.equal(init.method, "POST");
      const { email, password } = JSON.parse(init.body);
      assert.equal(email, credentials.email);
      if (password !== credentials.password) {
        return new Response(JSON.stringify({ error: { message: "INVALID_LOGIN_CREDENTIALS" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ idToken, localId: uid }));
    },
  });
}

function createPublicationProvider(pool, now, { held }) {
  const retired = { uid: "fixture:retired", email: credentials.email, emailVerified: true };
  const selected = { uid: "fixture:selected", email: selectedCredentials.email, emailVerified: held };
  const users = [retired, selected];
  const signups = [];
  const verificationRequests = [];
  const idTokenFor = (user) => `synthetic-id-token-${user.uid}`;
  const authTime = Math.floor(now() / 1000);
  const service = createFixtureFirebase(pool, now, {
    auth: {
      async verifyIdToken(token, checkRevoked) {
        assert.equal(checkRevoked, true);
        const user = users.find((entry) => idTokenFor(entry) === token);
        assert.ok(user, "token verification uses an isolated fixture identity");
        return {
          ...user, sub: user.uid, aud: projectId, iss: `https://securetoken.google.com/${projectId}`,
          exp: Math.floor((now() + sessionTtlMs) / 1000), auth_time: authTime,
        };
      },
      async getUser(uid) {
        const user = users.find((entry) => entry.uid === uid);
        assert.ok(user, "account lookup uses an isolated fixture identity");
        return user;
      },
    },
    async fetchImpl(url, init) {
      assert.equal(init.method, "POST");
      const action = new URL(url).pathname;
      const payload = JSON.parse(init.body);
      if (action === "/v1/accounts:sendOobCode") {
        assert.equal(payload.requestType, "VERIFY_EMAIL");
        assert.equal(payload.idToken, idTokenFor(selected));
        verificationRequests.push(payload);
        return Response.json({ email: selected.email });
      }
      assert.ok(["/v1/accounts:signUp", "/v1/accounts:signInWithPassword"].includes(action), "unexpected provider operation");
      const user = users.find(({ email }) => email === payload.email);
      assert.ok(user, "credential dispatch uses an isolated fixture identity");
      if (action === "/v1/accounts:signUp") {
        assert.equal(payload.password, credentials.password);
        assert.equal(held, false);
        assert.equal(user, selected);
        const duplicate = signups.includes(payload.email);
        signups.push(payload.email);
        if (duplicate) return Response.json({ error: { message: "EMAIL_EXISTS" } }, { status: 400 });
      } else if (payload.password !== credentials.password) {
        return Response.json({ error: { message: "INVALID_LOGIN_CREDENTIALS" } }, { status: 400 });
      }
      return Response.json({ idToken: idTokenFor(user), localId: user.uid });
    },
  });
  return {
    service, retiredId: retired.uid, selectedId: selected.uid,
    confirmEmail: held ? undefined : () => { selected.emailVerified = true; },
    managedCounts: () => ({ signups: signups.length, verifications: verificationRequests.length }),
    async verifyAccount(dispatch, { mixed, retiredOnly }, selectedId, retiredId) {
      const expected = { requestType: "VERIFY_EMAIL", idToken: idTokenFor(selected) };
      assert.deepEqual(signups, [selected.email], "the admitted cookie-issuing registration calls the provider once");
      assert.deepEqual(verificationRequests, [expected], "registration requests its original verification");
      const resend = (cookie, expectedAccountId) => dispatch("/verification/request", { cookie, body: { expectedAccountId } });
      for (const response of [await resend(mixed, retiredId), await resend(retiredOnly, selectedId)]) {
        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: "unauthenticated" });
        assert.equal(response.headers.get("set-cookie"), null);
      }
      assert.deepEqual(verificationRequests, [expected], "neither rejected request reaches verification delivery");
      const accepted = await resend(mixed, selectedId);
      assert.equal(accepted.status, 202);
      assert.deepEqual(await accepted.json(), { state: "accepted" });
      assert.deepEqual(verificationRequests, [expected, expected], "managed resend uses only the selected provider session");
    },
  };
}

function interceptAdmissionCommit(pool) {
  let onCommit;
  return {
    pool: {
      query: pool.query.bind(pool),
      async connect() {
        const client = await pool.connect();
        return {
          release: client.release.bind(client),
          async query(...args) {
            const result = await client.query(...args);
            if (result.command === "COMMIT" && onCommit) {
              const loseAcknowledgement = onCommit;
              onCommit = undefined;
              loseAcknowledgement();
              throw Object.assign(new Error("fixture lost the admission COMMIT acknowledgement"), { code: "08006" });
            }
            return result;
          },
        };
      },
    },
    async loseNextAdmissionCommit(duringLoss) {
      assert.equal(onCommit, undefined, "no other acknowledgement loss is armed");
      let committed = false;
      onCommit = () => { committed = true; };
      try {
        const response = await duringLoss();
        assert.ok(committed, "the request must lose acknowledgement after PostgreSQL reports COMMIT");
        return response;
      } finally {
        onCommit = undefined;
      }
    },
  };
}

function wrapTransactions(pool, query) {
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      return { query: (...args) => query(client, ...args), release: client.release.bind(client) };
    },
  };
}

function postgresSubscriptionFixture({ pool, schema, now, service, openPool, openBrowserStores }) {
  const quotedSchema = quoteFixtureSchema(schema);
  const retireLabel = `${schema}_retirement`;
  const push = (target) => createPostgresPushServiceForTest({
    pool: target, clock: now, sendPush: () => assert.fail("subscription tests must never send Push"),
  });
  return {
    subscriptionVerifier: requireVerifiedAccount,
    async readPushState() {
      const [installations, receipts] = await Promise.all([
        pool.query(`SELECT * FROM ${quotedSchema}.timetag_push_installations ORDER BY uid, installation_id`),
        pool.query(`SELECT * FROM ${quotedSchema}.timetag_push_receipts ORDER BY uid, idem_key`),
      ]);
      return { installations: installations.rows, receipts: receipts.rows };
    },
    async interruptAliasTable(duringOutage) {
      const table = "timetag_browser_admission_aliases";
      const offlineTable = `${table}_offline`;
      await pool.query(`ALTER TABLE ${quotedSchema}.${table} RENAME TO ${offlineTable}`);
      try { await duringOutage(); }
      finally { await pool.query(`ALTER TABLE ${quotedSchema}.${offlineTable} RENAME TO ${table}`); }
    },
    async replaceAuthority(duringReplacement) {
      const authorityTable = `${quotedSchema}.timetag_browser_admission_authorities`;
      const { rows: [{ authority_hash: previous }] } = await pool.query(`SELECT authority_hash FROM ${authorityTable} WHERE origin = $1`, [service.origin]);
      const update = (hash) => pool.query(`UPDATE ${authorityTable} SET authority_hash = $1 WHERE origin = $2`, [hash, service.origin]);
      assert.equal((await update("f".repeat(64))).rowCount, 1);
      try { await duringReplacement(); }
      finally { assert.equal((await update(previous)).rowCount, 1); }
    },
    openRetirementStores() {
      const retiringPool = openPool({ application_name: retireLabel });
      const observed = wrapTransactions(retiringPool, async (client, statement, ...args) => {
        const result = await client.query(statement, ...args);
        // Give the independent observer time to witness the real lock wait.
        if (/^SET LOCAL lock_timeout\b/i.test(statement)) {
          await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '6s'");
        }
        return result;
      });
      return openBrowserStores(observed, schema);
    },
    reopenPushService: () => push(openPool()),
    async writeBeforeRetirement({ fixture, mutate, operation, permit, retire, before }) {
      const reached = Promise.withResolvers();
      const release = Promise.withResolvers();
      const writer = wrapTransactions(openPool(), async (client, statement, ...args) => {
        if (statement === "COMMIT") {
          const { rows: [witness] } = await client.query(`SELECT pg_backend_pid() AS pid,
            (SELECT count(*)::int FROM ${quotedSchema}.timetag_push_installations) AS installations,
            (SELECT count(*)::int FROM ${quotedSchema}.timetag_push_receipts) AS receipts`);
          assert.equal(witness.installations, 1);
          assert.equal(witness.receipts, 1);
          reached.resolve(witness.pid);
          await release.promise;
        }
        return client.query(statement, ...args);
      });
      const mutation = mutate(operation, permit, { handler: push(writer) });
      let retirement;
      try {
        const writerPid = await Promise.race([reached.promise, mutation.then((response) => {
          assert.fail(`the subscription returned ${response.status} before reaching its commit barrier`);
        })]);
        assert.deepEqual(await fixture.readPushState(), before, "a separate PostgreSQL connection sees no uncommitted effects");
        let retirementDone = false;
        retirement = retire();
        const markRetirementDone = () => { retirementDone = true; };
        retirement.then(markRetirementDone, markRetirementDone);
        const deadline = performance.now() + 4000;
        for (;;) {
          const { rows } = await pool.query(`SELECT pid FROM pg_stat_activity
            WHERE application_name = $1 AND wait_event_type = 'Lock' AND $2::int = ANY(pg_blocking_pids(pid))`,
          [retireLabel, writerPid]);
          if (rows.length) {
            assert.equal(rows.length, 1);
            assert.notEqual(rows[0].pid, writerPid);
            break;
          }
          assert.equal(retirementDone, false, "retirement finished before it contended with the writer");
          assert.ok(performance.now() < deadline, "the observer did not see retirement blocked on the writer");
        }
        release.resolve();
        const response = await mutation;
        await retirement;
        return response;
      } finally {
        release.resolve();
        await Promise.allSettled([mutation, retirement]);
      }
    },
  };
}

async function postgresHistory(t, history, exercisePublication) {
  const config = requireDisposablePostgres();
  const { Pool } = require("pg");
  const { pool, schema, clock, service: syncService } = await createSyncPostgresFixture(t);
  const quotedSchema = quoteFixtureSchema(schema);
  assert.equal(ADMISSION_SCOPE_TABLE, "timetag_admission_proof_scopes");
  const now = () => clock.now().getTime();
  const provider = history.cookieMaxAge === 86_400
    ? await createLocalDepartedBindingProvider(t, "http://127.0.0.1:3169", now)
    : exercisePublication ? createPublicationProvider(pool, now, history) : { service: createSyntheticProvider(pool, now) };
  const { service } = provider;
  const scopedPool = (options) => new Pool({ ...config, ...options, options: `-c search_path=${schema}` });
  const admissionPool = history.loseCommitAcknowledgement ? scopedPool() : undefined;
  const commitFault = admissionPool && interceptAdmissionCommit(admissionPool);
  const store = createPostgresAdmissionStore({ pool: commitFault?.pool ?? pool });
  let recoveryPool;
  let publicationPool;
  let recoveryPublicationPool;
  const extraBrowserPools = [];
  const openPool = (options) => {
    const browserPool = scopedPool(options);
    extraBrowserPools.push(browserPool);
    return browserPool;
  };
  const browserFixture = (observerPool, fixtureSchema, browserStore, browserPublication) => ({
    store: browserStore,
    publicationStore: browserPublication,
    readLedger: () => browserLedger(async (table, column) => {
      const { rows } = await observerPool.query(
        `SELECT ${column} FROM ${quoteFixtureSchema(fixtureSchema)}.${table} WHERE origin = $1`,
        [service.origin],
      );
      return rows;
    }),
  });
  async function openBrowserStores(browserPool, fixtureSchema) {
    const browserStore = createPostgresAdmissionStore({ pool: browserPool });
    const browserPublication = createPostgresPublicationStore({ pool: browserPool });
    await browserStore.initialize();
    await browserPublication.initialize();
    return browserFixture(browserPool, fixtureSchema, browserStore, browserPublication);
  }
  try {
    await service.migrate?.();
    await store.initialize();
    const fixture = {
      service, store, clock, loseNextAdmissionCommit: commitFault?.loseNextAdmissionCommit,
      async interrupt(duringOutage) {
        const offlineTable = `${ADMISSION_SCOPE_TABLE}_offline`;
        await pool.query(`ALTER TABLE ${quotedSchema}.${ADMISSION_SCOPE_TABLE} RENAME TO ${offlineTable}`);
        try { await duringOutage(); }
        finally { await pool.query(`ALTER TABLE ${quotedSchema}.${offlineTable} RENAME TO ${ADMISSION_SCOPE_TABLE}`); }
      },
      async recover() {
        recoveryPool = scopedPool();
        const restored = createPostgresAdmissionStore({ pool: recoveryPool });
        await restored.initialize();
        return restored;
      },
    };
    if (!exercisePublication) {
      await exerciseOutage(t, fixture, history);
      return;
    }
    publicationPool = scopedPool();
    const publicationStore = createPostgresPublicationStore({ pool: publicationPool });
    await publicationStore.initialize();
    const pushService = createPostgresPushServiceForTest({
      pool, clock: now, sendPush: () => assert.fail("publication tests must never send Push"),
    });
    await pushService.migrate();
    if (history.subscriptionAdmission) await pushService.heartbeat();
    await exercisePublication(t, {
      ...fixture, ...provider, publicationStore, syncService, pushService, sessionTtlMs,
      ...(history.subscriptionAdmission ? postgresSubscriptionFixture({ pool, schema, now, service, openPool, openBrowserStores }) : {}),
      browserStores: browserFixture(pool, schema, store, publicationStore),
      async reopenBrowserStores() {
        const browserPool = scopedPool();
        extraBrowserPools.push(browserPool);
        return openBrowserStores(browserPool, schema);
      },
      async replaceBrowserStores() {
        const replacement = await createSyncPostgresFixture(t);
        return openBrowserStores(replacement.pool, replacement.schema);
      },
      async reconnectPublication() {
        const admission = await fixture.recover();
        recoveryPublicationPool = scopedPool();
        const publication = createPostgresPublicationStore({ pool: recoveryPublicationPool });
        await publication.initialize();
        return { admission, publication };
      },
    }, history);
  } finally {
    service.close();
    for (const browserPool of extraBrowserPools) await browserPool.end();
    await recoveryPublicationPool?.end();
    await publicationPool?.end();
    await recoveryPool?.end();
    await admissionPool?.end();
  }
}

const options = { skip: process.env.TIMETAG_SYNC_TEST_POSTGRES !== "1" && "requires explicit disposable PostgreSQL fixture environment" };

function postgresPlanNodes(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(postgresPlanNodes)];
}

async function postgresCredentialLookup(t, legacy) {
  const { pool, schema } = await createSyncPostgresFixture(t);
  const { host, port, database } = requireDisposablePostgres();
  // The injected pool carries the guarded test connection and explicit search path.
  const environment = {
    ...credentialLookupEnvironment,
    TIMETAG_SYNC_DATABASE_URL: `postgresql://${host}:${port}/${database}`,
  };
  const indexes = async () => {
    const { rows } = await pool.query(
      `SELECT format('%I.%I', n.nspname, i.relname) AS name FROM pg_index x
        JOIN pg_class t ON t.oid = x.indrelid
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = $2 AND NOT x.indisprimary ORDER BY name`,
      [schema, credentialLookupPublicationTable]);
    return rows.map(({ name }) => name);
  };
  await exerciseCredentialLookupProvisioning(legacy, {
    provision: () => provisionBrowserAdmissionFromEnvironment({ environment, pool }),
    async seed(history) {
      await pool.query(`WITH seed AS (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(origin text, scope_hash text, scope_key text, publication text)
        ), roots AS (
          INSERT INTO ${credentialLookupRootTable} (origin, scope_hash, scope_key)
          SELECT origin, scope_hash, scope_key FROM seed
        )
        INSERT INTO ${credentialLookupPublicationTable} (origin, scope_hash, publication)
        SELECT origin, scope_hash, publication FROM seed`, [JSON.stringify(history)]);
    },
    async removeIndexes() {
      for (const name of await indexes()) await pool.query(`DROP INDEX ${name}`);
    },
    indexes,
    async snapshot(targets) {
      const { rows: [{ count }] } = await pool.query(`SELECT count(*) AS count FROM ${credentialLookupPublicationTable}`);
      const { rows: publications } = await pool.query(`SELECT scope_key, publication FROM ${credentialLookupPublicationTable}
        JOIN ${credentialLookupRootTable} USING (origin, scope_hash) WHERE origin = $1 AND scope_hash = ANY($2)
        ORDER BY scope_hash`, [targets[0].origin, targets.map(({ scope_hash }) => scope_hash)]);
      return { count, publications };
    },
    analyze: () => pool.query(`ANALYZE ${credentialLookupPublicationTable}; ANALYZE ${credentialLookupRootTable}`),
    async lookup(origin, credentials, mode, observeToken) {
      const queries = [];
      const stores = createPostgresPublicationStore({
        pool: { query(sql, params) {
          if (observeToken && params.includes(observeToken)) queries.push({ sql, params });
          return pool.query(sql, params);
        } },
      });
      const result = await stores.readBrowserScope({ origin }, { candidates: [], hasCredential: true, credentials }, mode);
      if (!observeToken) return { result };

      assert.ok(queries.length, "observed the bound credential on the actual PostgreSQL lookup");
      const accesses = [];
      const executionMs = [];
      for (const { sql, params } of queries) {
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
        const [explain] = rows[0]["QUERY PLAN"];
        accesses.push(...postgresPlanNodes(explain.Plan).filter((node) => node["Relation Name"] === credentialLookupPublicationTable));
        executionMs.push(explain["Execution Time"]);
      }
      const indexed = accesses.length > 0 && accesses.every((access) => {
        const condition = postgresPlanNodes(access).find((node) => node["Index Cond"]?.includes(observeToken))?.["Index Cond"];
        return condition?.includes(origin);
      });
      const plan = {
        accesses: accesses.map((node) => ({
          node: node["Node Type"],
          rows: node["Actual Rows"],
          rowsRemoved: node["Rows Removed by Filter"],
        })),
        executionMs,
      };
      return { result, indexed, plan };
    },
  });
}

for (const legacy of [false, true]) {
  test(`PostgreSQL indexed credential lookup after ${legacy ? "existing schema upgrade" : "fresh provisioning"}`,
    options, (t) => postgresCredentialLookup(t, legacy));
}
for (const history of histories) {
  test(`PostgreSQL ${history.name}`, options, (t) => postgresHistory(t, history));
}
for (const history of publicationHistories) {
  test(`PostgreSQL ${history.name}`, options, (t) => postgresHistory(t, history, exerciseSelectedPublication));
}
test("PostgreSQL live Account owner and definitive no-cookie release", options, (t) =>
  postgresHistory(t, { held: false }, exerciseReservationTransitions));
test("PostgreSQL terminal Account outage during Login", options, (t) =>
  postgresHistory(t, { held: false, terminalAction: "login" }, exerciseTerminalOutage));
test("PostgreSQL terminal Account outage during duplicate Register", options, (t) =>
  postgresHistory(t, { held: false, terminalAction: "register" }, exerciseTerminalOutage));
test("PostgreSQL lost admission COMMIT acknowledgement before provider start", options, (t) =>
  postgresHistory(t, { held: false, loseCommitAcknowledgement: true }, exerciseConsumptionAcknowledgementLoss));
test("PostgreSQL lost admission COMMIT acknowledgement on a duplicate of a live owner", options, (t) =>
  postgresHistory(t, { held: false, loseCommitAcknowledgement: true }, exerciseDuplicateAcknowledgementLoss));
test("PostgreSQL bounded publication, expiry, reconnect, and same-UID logout", options, (t) =>
  postgresHistory(t, { held: false }, exerciseLostPublications));
for (const { name, exercise } of coldHistories) {
  test(`PostgreSQL ${name}`, options, (t) => postgresHistory(t, { held: false }, exercise));
}
for (const { name, exercise, ...history } of subscriptionHistories) {
  test(`PostgreSQL subscription admission ${name}`, options, (t) =>
    postgresHistory(t, { ...history, held: history.held ?? false, subscriptionAdmission: true }, exercise));
}
for (const { name, ...history } of selectedBindingHistories) {
  test(`PostgreSQL selected binding ${name}`, options, (t) =>
    postgresHistory(t, { ...history, held: false, subscriptionAdmission: true }, exerciseSelectedBinding));
}
for (const { name, ...history } of departedBindingHistories) {
  test(`PostgreSQL ${name}`, options, (t) =>
    postgresHistory(t, { ...history, held: true, subscriptionAdmission: true }, exerciseDepartedBinding));
}

async function awaitFixtureObservation(observe, message) {
  const deadline = performance.now() + 4_000;
  do {
    const result = await observe();
    if (result) return result;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(message);
}

test("PostgreSQL owned Auth admission pool reports idle connection loss and reconnects", options, async (t) => {
  const config = requireDisposablePostgres();
  const { pool, schema } = await createSyncPostgresFixture(t);
  const label = `${schema}_auth_idle`;
  const url = new URL(`postgresql://${config.host}:${config.port}/${config.database}`);
  url.username = config.user;
  url.password = config.password;
  url.searchParams.set("options", `-c search_path=${schema}`);
  url.searchParams.set("application_name", label);
  const identity = { origin: "https://timetag.example.test", authority: Buffer.alloc(32, 17).toString("base64url") };
  const environment = {
    TIMETAG_SYNC_DATABASE_URL: url.toString(),
    TIMETAG_PUSH_ADMISSION_MODE: "required",
    TIMETAG_AUTH_ORIGIN: identity.origin,
    TIMETAG_PUSH_ADMISSION_AUTHORITY: identity.authority,
  };
  const logs = [];
  for (const method of ["error", "warn"]) t.mock.method(console, method, (...args) => logs.push(args));
  const owned = openAdmissionStores(environment);
  const browserAdmission = createBrowserAdmission({ ...owned, authority: identity.authority });
  const bootstrap = () => browserAdmission.bootstrap(identity.origin, new Map(), "timetag_auth_session");
  const connections = `FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND application_name = $1`;
  const observeIdle = async () => {
    const { rows } = await pool.query(`SELECT pid, state ${connections}`, [label]);
    assert.equal(rows.length, 1, "the owned Auth pool has one observed connection");
    return rows[0].state === "idle" && rows[0].pid;
  };
  let replacement;
  try {
    await assert.rejects(bootstrap, AdmissionUnavailableError);
    await provisionBrowserAdmissionFromEnvironment({ environment, pool });
    assert.equal((await bootstrap()).status, 202);
    assert.equal(logs.length, 0, "the rejected startup query is separate from the idle event diagnostic");
    const pid = await awaitFixtureObservation(observeIdle, "the successful Auth query must release its connection to idle");
    const { rows } = await pool.query(`SELECT pg_terminate_backend(pid) AS terminated ${connections}
      AND pid = $2 AND state = 'idle' AND pid <> pg_backend_pid()`, [label, pid]);
    assert.deepEqual(rows, [{ terminated: true }], "terminate only the observed idle connection owned by this Auth runtime");
    await awaitFixtureObservation(() => logs.length, "the real idle fault must produce an operational diagnostic");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].length, 1, "the diagnostic has no raw error or client attachment");
    const [diagnostic] = logs[0];
    assert.ok(typeof diagnostic === "string" && /^[a-zA-Z][a-zA-Z0-9_.:-]{3,90}$/.test(diagnostic) &&
      !/57P01|terminat|fixture|postgresql|127\.0\.0\.1/i.test(diagnostic),
      "the diagnostic contains only a redacted operational code");
    assert.equal((await bootstrap()).status, 202);
    replacement = await awaitFixtureObservation(observeIdle, "the next Auth query must succeed on a replacement connection");
    assert.notEqual(replacement, pid);
  } finally {
    await owned.close();
  }
  await awaitFixtureObservation(async () => (await pool.query(`SELECT pid ${connections}`, [label])).rowCount === 0,
    "Auth close must remove its replacement connection while the injected observer stays usable");
});

function observePostgresWithdrawalReceipt(key, { onMissing, beforeInsert }) {
  const { Client } = require("pg");
  const query = Client.prototype.query;
  Client.prototype.query = function (...args) {
    const [sql, values] = args;
    if (typeof sql !== "string" || values?.[1] !== key) return query.apply(this, args);
    if (beforeInsert && /^\s*INSERT INTO timetag_push_receipts\b/i.test(sql)) beforeInsert();
    const result = query.apply(this, args);
    if (!onMissing || !/^\s*SELECT\b[\s\S]+\bFROM\s+timetag_push_receipts\b/i.test(sql)) return result;
    return result.then((rows) => {
      if (rows.rowCount === 0) onMissing();
      return rows;
    });
  };
  return () => { Client.prototype.query = query; };
}

async function withPostgresDefaultHandlers(t, exercise) {
  const config = requireDisposablePostgres();
  const { pool, schema } = await createSyncPostgresFixture(t);
  const quotedSchema = quoteFixtureSchema(schema);
  const url = new URL(`postgresql://${config.host}:${config.port}/${config.database}`);
  url.username = config.user;
  url.password = config.password;
  url.searchParams.set("options", `-c search_path=${schema}`);
  url.searchParams.set("application_name", schema);
  const admissionTables = () => pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename LIKE 'timetag%admission%' ORDER BY tablename",
    [schema],
  );
  await t.test("real Account and Push defaults with disposable schema", async (fixtureTest) => {
    await exercise(fixtureTest, {
      pool,
      databaseUrl: url.toString(),
      async expectUnprovisioned() {
        assert.equal((await admissionTables()).rowCount, 0, "request startup must never create the admission schema");
      },
      async afterProvision() {
        assert.ok((await admissionTables()).rows.some(({ tablename }) => tablename === "timetag_browser_admission_authorities"),
          "separate provisioning created the expected authority table and left the caller's pool usable");
        assert.equal((await pool.query("SELECT current_schema() AS schema")).rows[0].schema, schema);
      },
      async heartbeat(now) {
        await pool.query(`INSERT INTO ${quotedSchema}.timetag_push_worker_state (name, heartbeat_at) VALUES ('push', $1)`, [now]);
      },
      async readPushState() {
        const [installations, receipts] = await Promise.all([
          pool.query(`SELECT * FROM ${quotedSchema}.timetag_push_installations ORDER BY uid, installation_id`),
          pool.query(`SELECT * FROM ${quotedSchema}.timetag_push_receipts ORDER BY uid, idem_key`),
        ]);
        return { installations: installations.rows, receipts: receipts.rows };
      },
      observeWithdrawalReceipt: observePostgresWithdrawalReceipt,
      async interruptAdmission(action) {
        const offline = `${ADMISSION_SCOPE_TABLE}_offline`;
        await pool.query(`ALTER TABLE ${quotedSchema}.${ADMISSION_SCOPE_TABLE} RENAME TO ${offline}`);
        try { await action(); }
        finally { await pool.query(`ALTER TABLE ${quotedSchema}.${offline} RENAME TO ${ADMISSION_SCOPE_TABLE}`); }
      },
    });
  });
}

for (const history of accountExitHistories) {
  test(`PostgreSQL ${history.name}`, { ...options, timeout: 30_000 }, (t) =>
    withPostgresDefaultHandlers(t, (fixture, stores) => exerciseOfflineAccountRecovery(fixture, stores, history)));
}

test("PostgreSQL default admission requires separate provisioning and exact selected generation", options, (t) =>
  withPostgresDefaultHandlers(t, exerciseDefaultProvisioning));
test("PostgreSQL default admission protects native effects through pause and reconciliation", options, (t) =>
  withPostgresDefaultHandlers(t, exerciseDefaultEffectRecovery));
test("PostgreSQL default admission identifies the same nonce after a repeated effect begin", options, (t) =>
  withPostgresDefaultHandlers(t, exerciseDefaultBeginReplay));
test("PostgreSQL default admission fences withdrawal PUT and preserves exact DELETE receipt", options, (t) =>
  withPostgresDefaultHandlers(t, exerciseDefaultWithdrawal));
for (const { name, exercise } of defaultWithdrawalHistories) {
  test(`PostgreSQL default admission ${name}`, options, (t) => withPostgresDefaultHandlers(t, exercise));
}
test("PostgreSQL default admission rejects an in-flight receipt replay after exact logout", options, (t) =>
  withPostgresDefaultHandlers(t, exerciseDefaultWriteRetirement));
for (const disposition of ["compensated", "superseded"]) {
  test(`PostgreSQL default admission correlates ${disposition} departure after exact logout`, options, (t) =>
    withPostgresDefaultHandlers(t, (fixture, stores) => exerciseDefaultDeparture(fixture, stores, disposition)));
}
for (const held of [false, true]) {
  test(`PostgreSQL default admission preserves exact logout during ${held ? "H1" : "H0"}`, options, (t) =>
    withPostgresDefaultHandlers(t, (fixture, stores) => exerciseDefaultOutage(fixture, held, stores)));
}
