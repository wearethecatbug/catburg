const crypto = require("node:crypto");
const { Pool } = require("pg");
const { cert, getApps, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const {
  AuthUnavailableError,
  normalizeDisplayName,
  normalizeEmail,
  fallbackDisplayName,
  validPassword,
} = require("./service.cjs");
const { FirebaseRequestError } = require("./firebase-dev-service.cjs");
const { migrateAuth } = require("./postgres-store.cjs");

const SESSION_TTL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8 * 1000;
const MAX_RESEND_TOKENS = 128;
const MAX_SESSION_CLEANUP = 64;

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function token() {
  return crypto.randomBytes(32).toString("base64url");
}
function validFirebasePassword(value) {
  return typeof value === "string" && value.length >= 6 && value.length <= 256;
}
function publicProfile(row) {
  return {
    displayName: row.display_name,
    ...(row.nickname === null ? {} : { nickname: row.nickname }),
    ...(row.first_name === null ? {} : { firstName: row.first_name }),
    ...(row.last_name === null ? {} : { lastName: row.last_name }),
    avatar:
      row.avatar_kind === "preset"
        ? { kind: "preset", id: row.avatar_id }
        : { kind: "initials" },
    revision: row.revision,
  };
}
function publicAccount(row) {
  return {
    id: row.uid,
    email: row.email,
    ...(row.display_name ? { name: row.display_name } : {}),
    emailVerified: row.email_verified === true,
  };
}
function httpAccount(account) {
  return {
    id: account.uid,
    email: account.email,
    ...(account.name ? { name: account.name } : {}),
    emailVerified: account.emailVerified === true,
  };
}

function productionOrigin(value) {
  let origin;
  try {
    origin = new URL(value);
  } catch {
    throw new AuthUnavailableError(
      "TIMETAG_AUTH_ORIGIN must be an absolute HTTPS origin",
    );
  }
  if (
    origin.protocol !== "https:" ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password
  )
    throw new AuthUnavailableError(
      "TIMETAG_AUTH_ORIGIN must be an absolute HTTPS origin",
    );
  return origin;
}
function configuration(environment) {
  const origin = productionOrigin(environment.TIMETAG_AUTH_ORIGIN);
  const projectId =
    typeof environment.TIMETAG_FIREBASE_PROJECT_ID === "string"
      ? environment.TIMETAG_FIREBASE_PROJECT_ID.trim()
      : "";
  const webApiKey =
    typeof environment.TIMETAG_FIREBASE_WEB_API_KEY === "string"
      ? environment.TIMETAG_FIREBASE_WEB_API_KEY.trim()
      : "";
  const databaseUrl =
    typeof environment.TIMETAG_SYNC_DATABASE_URL === "string"
      ? environment.TIMETAG_SYNC_DATABASE_URL.trim()
      : "";
  const credentials =
    typeof environment.TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON === "string"
      ? environment.TIMETAG_FIREBASE_ADMIN_CREDENTIALS_JSON.trim()
      : "";
  if (
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
    !webApiKey ||
    !databaseUrl ||
    !credentials ||
    environment.FIREBASE_AUTH_EMULATOR_HOST
  )
    throw new AuthUnavailableError(
      "Firebase production authentication is not configured",
    );
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(credentials);
  } catch {
    throw new AuthUnavailableError(
      "Firebase production authentication is not configured",
    );
  }
  if (
    !serviceAccount ||
    typeof serviceAccount !== "object" ||
    serviceAccount.project_id !== projectId ||
    typeof serviceAccount.client_email !== "string" ||
    !serviceAccount.client_email ||
    typeof serviceAccount.private_key !== "string" ||
    !serviceAccount.private_key.includes("BEGIN PRIVATE KEY")
  )
    throw new AuthUnavailableError(
      "Firebase production authentication is not configured",
    );
  return {
    origin: origin.origin,
    projectId,
    webApiKey,
    databaseUrl,
    serviceAccount,
  };
}
function adminFromConfiguration(config) {
  const appName = `timetag-production-${config.projectId}-${digest(JSON.stringify(config.serviceAccount)).slice(0, 16)}`;
  const app =
    getApps().find((candidate) => candidate.name === appName) ??
    initializeApp(
      { credential: cert(config.serviceAccount), projectId: config.projectId },
      appName,
    );
  return getAuth(app);
}
function firebaseErrorCode(body) {
  return (
    String(body?.error?.message ?? "").split(" ")[0] ||
    "FIREBASE_REQUEST_FAILED"
  );
}
function isRateLimited(code) {
  return [
    "TOO_MANY_ATTEMPTS_TRY_LATER",
    "TOO_MANY_REQUESTS",
    "QUOTA_EXCEEDED",
  ].includes(code);
}
function isInvalidCredential(code) {
  return [
    "EMAIL_NOT_FOUND",
    "INVALID_PASSWORD",
    "INVALID_LOGIN_CREDENTIALS",
    "INVALID_ID_TOKEN",
    "TOKEN_EXPIRED",
    "USER_DISABLED",
    "USER_NOT_FOUND",
  ].includes(code);
}
function isInvalidIdTokenError(error) {
  // Firebase Admin 13.10.0 can determine these credential states locally or
  // through its checkRevoked lookup. Other verifier failures are operational.
  return [
    "auth/argument-error",
    "auth/invalid-id-token",
    "auth/id-token-expired",
    "auth/id-token-revoked",
    "auth/user-disabled",
    "auth/user-not-found",
  ].includes(error?.code);
}

/**
 * Public test seam. auth implements Firebase Admin's verifyIdToken(idToken,true)
 * and getUser(uid); pool and fetchImpl are disposable test dependencies only.
 */
function createFirebaseProductionAuthService({
  environment = process.env,
  pool,
  now = () => Date.now(),
  fetchImpl = fetch,
  auth,
} = {}) {
  const config = configuration(environment);
  const database = pool ?? new Pool({ connectionString: config.databaseUrl });
  const admin = auth ?? adminFromConfiguration(config);
  const resendTokens = new Map(); // Unverified only, process memory only; never persisted.
  let migrated = false;

  async function migrate() {
    if (migrated) return;
    await migrateAuth(database);
    migrated = true;
  }
  async function request(path, payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(
        `https://identitytoolkit.googleapis.com/v1/${path}?key=${encodeURIComponent(config.webApiKey)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: "error",
        },
      );
      let value;
      try {
        value = await response.json();
      } catch {
        value = null;
      }
      if (!response.ok)
        throw new FirebaseRequestError(firebaseErrorCode(value));
      return value;
    } catch (error) {
      if (error instanceof FirebaseRequestError) throw error;
      throw new AuthUnavailableError("Firebase Authentication is unavailable");
    } finally {
      clearTimeout(timeout);
    }
  }
  async function claimsFor(idToken, expectedUid) {
    let claims;
    try {
      claims = await admin.verifyIdToken(idToken, true);
    } catch (error) {
      if (isInvalidIdTokenError(error))
        throw new FirebaseRequestError("INVALID_ID_TOKEN");
      throw new AuthUnavailableError("Firebase Authentication is unavailable");
    }
    const seconds = Math.floor(now() / 1000);
    if (
      !claims ||
      typeof claims.uid !== "string" ||
      !claims.uid ||
      claims.uid !== claims.sub ||
      typeof expectedUid !== "string" ||
      !expectedUid ||
      claims.uid !== expectedUid ||
      claims.aud !== config.projectId ||
      claims.iss !== `https://securetoken.google.com/${config.projectId}` ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= seconds ||
      !Number.isFinite(claims.auth_time) ||
      claims.auth_time > seconds + 60 ||
      typeof claims.email !== "string"
    )
      throw new FirebaseRequestError("INVALID_ID_TOKEN");
    return claims;
  }
  function retainResendToken(sessionHash, idToken, expiresAt) {
    const at = now();
    for (const [hash, entry] of resendTokens) {
      if (entry.expiresAt <= at) resendTokens.delete(hash);
    }
    while (resendTokens.size >= MAX_RESEND_TOKENS)
      resendTokens.delete(resendTokens.keys().next().value);
    resendTokens.set(sessionHash, { idToken, expiresAt });
  }
  async function userFor(uid, authTime) {
    let user;
    try {
      user = await admin.getUser(uid);
    } catch (error) {
      // A definitive Admin absence means this Firebase subject can no longer
      // authorize its persisted opaque session.  Transport and other unknown
      // Admin failures remain unavailable so a transient outage cannot revoke
      // otherwise valid sessions.
      if (error?.code === "auth/user-not-found")
        throw new FirebaseRequestError("USER_NOT_FOUND");
      throw new AuthUnavailableError("Firebase Authentication is unavailable");
    }
    if (
      !user ||
      user.uid !== uid ||
      user.disabled ||
      typeof user.email !== "string"
    )
      throw new FirebaseRequestError("USER_DISABLED");
    const rawValidSince = user.tokensValidAfterTime;
    const validSince = rawValidSince ? Date.parse(rawValidSince) : NaN;
    // Firebase revocation is second-granular; equality is valid for new signups.
    if (rawValidSince && !Number.isFinite(validSince))
      throw new AuthUnavailableError("Firebase Authentication is unavailable");
    if (Number.isFinite(validSince) && authTime * 1000 < validSince)
      throw new FirebaseRequestError("TOKEN_EXPIRED");
    return user;
  }
  async function upsertIdentity(client, claims, user) {
    const email = normalizeEmail(user.email ?? claims.email);
    if (!email) throw new FirebaseRequestError("INVALID_ID_TOKEN");
    const displayName = normalizeDisplayName(user.displayName) ?? undefined;
    const at = new Date(now());
    await client.query(
      `INSERT INTO timetag_auth_identities(uid,email,email_verified,display_name,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)
      ON CONFLICT(uid) DO UPDATE SET email=EXCLUDED.email,email_verified=EXCLUDED.email_verified,display_name=EXCLUDED.display_name,updated_at=EXCLUDED.updated_at`,
      [claims.uid, email, user.emailVerified === true, displayName ?? null, at],
    );
    return {
      uid: claims.uid,
      email,
      emailVerified: user.emailVerified === true,
      ...(displayName ? { name: displayName } : {}),
    };
  }
  async function issue(idToken, expectedUid) {
    await migrate();
    const claims = await claimsFor(idToken, expectedUid);
    const user = await userFor(claims.uid, claims.auth_time);
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      // Login is the bounded retention owner for sessions that can no longer
      // authorize. The two partial indexes avoid a full-table cleanup scan
      // while row locking lets concurrent logins make independent progress.
      const at = new Date(now());
      await client.query(
        `WITH expired AS (
           SELECT id FROM timetag_auth_sessions
           WHERE revoked_at IS NULL AND expires_at <= $1
           ORDER BY expires_at
           LIMIT $2 FOR UPDATE SKIP LOCKED
         ), revoked AS (
           SELECT id FROM timetag_auth_sessions
           WHERE revoked_at IS NOT NULL
           ORDER BY revoked_at
           LIMIT GREATEST($2 - (SELECT count(*) FROM expired), 0)
           FOR UPDATE SKIP LOCKED
         ), stale AS (
           SELECT id FROM expired UNION ALL SELECT id FROM revoked
         )
         DELETE FROM timetag_auth_sessions s USING stale
         WHERE s.id = stale.id`,
        [at, MAX_SESSION_CLEANUP],
      );
      const account = await upsertIdentity(client, claims, user);
      const value = token();
      const expires = new Date(
        Math.min(claims.exp * 1000, now() + SESSION_TTL_MS),
      );
      await client.query(
        "INSERT INTO timetag_auth_sessions(id,token_hash,uid,firebase_auth_time,expires_at,created_at) VALUES($1,$2,$3,to_timestamp($4),$5,$6)",
        [
          crypto.randomUUID(),
          digest(value),
          account.uid,
          claims.auth_time,
          expires,
          at,
        ],
      );
      await client.query("COMMIT");
      if (!account.emailVerified)
        retainResendToken(digest(value), idToken, expires.getTime());
      return { token: value, account };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async function checkedSession(value) {
    if (typeof value !== "string" || value.length < 32 || value.length > 128)
      return { account: null };
    await migrate();
    const tokenHash = digest(value);
    const at = new Date(now());
    const query = "SELECT s.token_hash,s.uid,s.firebase_auth_time,s.expires_at,s.revoked_at,i.email FROM timetag_auth_sessions s JOIN timetag_auth_identities i ON i.uid=s.uid WHERE s.token_hash=$1";
    const row = (await database.query(query, [tokenHash])).rows[0];
    if (
      !row ||
      row.revoked_at ||
      new Date(row.expires_at).getTime() <= now()
    ) {
      if (row && !row.revoked_at)
        await database.query(
          "UPDATE timetag_auth_sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL",
          [tokenHash, at],
        );
      return { account: null };
    }
    let user;
    try {
      user = await userFor(
        row.uid,
        Math.floor(new Date(row.firebase_auth_time).getTime() / 1000),
      );
    } catch (error) {
      if (error instanceof FirebaseRequestError) {
        await database.query(
          "UPDATE timetag_auth_sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL",
          [tokenHash, at],
        );
        return { account: null };
      }
      throw error;
    }
    const client = await database.connect();
    try {
      // The remote Admin call occurs before checking out this transaction. Re-read
      // and lock the exact session before authorizing a successful response.
      await client.query("BEGIN");
      const current = (
        await client.query(
          "SELECT s.token_hash,s.uid,s.firebase_auth_time,s.expires_at,i.email FROM timetag_auth_sessions s JOIN timetag_auth_identities i ON i.uid=s.uid WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > $2 FOR UPDATE OF s,i",
          [tokenHash, at],
        )
      ).rows[0];
      if (!current) {
        await client.query("COMMIT");
        return { account: null };
      }
      const account = await upsertIdentity(
        client,
        { uid: current.uid, email: current.email },
        user,
      );
      await client.query(
        "UPDATE timetag_auth_sessions SET last_checked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL",
        [tokenHash, at],
      );
      await client.query("COMMIT");
      return { account, sessionHash: current.token_hash };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async function current(value) {
    const result = await checkedSession(value);
    if (!result.account)
      return {
        account: null,
        capabilities: {
          passwordReset: true,
          sessionProof: "firebase-production-v1",
          sync: false,
        },
      };
    const profile = await readOrCreateProfile(result.account, result.sessionHash);
    if (!profile)
      return {
        account: null,
        capabilities: {
          passwordReset: true,
          sessionProof: "firebase-production-v1",
          sync: false,
        },
      };
    return {
      account: httpAccount(result.account),
      profile,
      capabilities: {
        passwordReset: true,
        sessionProof: "firebase-production-v1",
        sync: result.account.emailVerified === true,
      },
    };
  }
  async function readOrCreateProfile(account, sessionHash) {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const uid = account.uid ?? account.id;
      const active = (
        await client.query(
          "SELECT 1 FROM timetag_auth_sessions WHERE token_hash=$1 AND uid=$2 AND revoked_at IS NULL AND expires_at > $3 FOR UPDATE",
          [sessionHash, uid, new Date(now())],
        )
      ).rowCount === 1;
      if (!active) {
        await client.query("COMMIT");
        return null;
      }
      let row = (
        await client.query(
          "SELECT * FROM timetag_auth_profiles WHERE uid=$1",
          [uid],
        )
      ).rows[0];
      if (!row) {
        await client.query(
          "INSERT INTO timetag_auth_profiles(uid,display_name,avatar_kind,revision,updated_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(uid) DO NOTHING",
          [
            uid,
            fallbackDisplayName(account.name) ??
              fallbackDisplayName(account.email),
            "initials",
            token(),
            new Date(now()),
          ],
        );
        row = (
          await client.query(
            "SELECT * FROM timetag_auth_profiles WHERE uid=$1",
            [uid],
          )
        ).rows[0];
      }
      await client.query("COMMIT");
      return publicProfile(row);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async function register({ email, password, name }) {
    const normalized = normalizeEmail(email);
    const displayName = normalizeDisplayName(name);
    if (!normalized || !validPassword(password) || displayName === undefined)
      return { state: "invalid-request" };
    try {
      const result = await request("accounts:signUp", {
        email: normalized,
        password,
        displayName,
        returnSecureToken: true,
      });
      const session = await issue(result?.idToken, result?.localId);
      try {
        await request("accounts:sendOobCode", {
          requestType: "VERIFY_EMAIL",
          idToken: result.idToken,
        });
        return { state: "verification-requested", token: session.token };
      } catch (error) {
        if (
          error instanceof FirebaseRequestError ||
          error instanceof AuthUnavailableError
        )
          return { state: "verification-unavailable", token: session.token };
        throw error;
      }
    } catch (error) {
      if (
        error instanceof FirebaseRequestError &&
        error.code === "EMAIL_EXISTS"
      )
        return { state: "duplicate" };
      throw error;
    }
  }
  async function login({ email, password }) {
    const normalized = normalizeEmail(email);
    if (!normalized || !validFirebasePassword(password))
      return { state: "invalid-credentials" };
    try {
      const result = await request("accounts:signInWithPassword", {
        email: normalized,
        password,
        returnSecureToken: true,
      });
      const session = await issue(result?.idToken, result?.localId);
      return { state: "authenticated", token: session.token };
    } catch (error) {
      if (
        error instanceof FirebaseRequestError &&
        isInvalidCredential(error.code)
      )
        return { state: "invalid-credentials" };
      throw error;
    }
  }
  async function requestVerification(value, expectedAccountId) {
    const session = await checkedSession(value);
    if (!session.account || session.account.uid !== expectedAccountId)
      return { state: "unauthenticated" };
    if (session.account.emailVerified)
      return { state: "verification-request-accepted" };
    const cached = resendTokens.get(session.sessionHash);
    if (!cached || cached.expiresAt <= now()) {
      resendTokens.delete(session.sessionHash);
      return { state: "verification-unavailable" };
    }
    try {
      await request("accounts:sendOobCode", {
        requestType: "VERIFY_EMAIL",
        idToken: cached.idToken,
      });
      return { state: "verification-requested" };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isRateLimited(error.code))
        return { state: "quota" };
      if (error instanceof FirebaseRequestError)
        return { state: "verification-unavailable" };
      throw error;
    }
  }
  async function requestPasswordReset({ email }) {
    const normalized = normalizeEmail(email);
    if (!normalized) return { state: "invalid-request" };
    try {
      await request("accounts:sendOobCode", {
        requestType: "PASSWORD_RESET",
        email: normalized,
      });
      return { state: "accepted" };
    } catch (error) {
      if (error instanceof FirebaseRequestError && isRateLimited(error.code))
        return { state: "quota" };
      if (error instanceof FirebaseRequestError) return { state: "accepted" };
      throw error;
    }
  }
  async function updateProfile(value, expectedUid, expectedRevision, profile) {
    const session = await checkedSession(value);
    if (!session.account) return { state: "unauthenticated" };
    if (session.account.uid !== expectedUid)
      return { state: "precondition-failed" };
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      // Lock and re-read after the slow Admin call: a concurrent logout cannot
      // turn a profile CAS into a write made by a revoked session.
      const at = new Date(now());
      const active =
        (
          await client.query(
            "SELECT 1 FROM timetag_auth_sessions WHERE token_hash=$1 AND uid=$2 AND revoked_at IS NULL AND expires_at > $3 FOR UPDATE",
            [digest(value), expectedUid, at],
          )
        ).rowCount === 1;
      if (!active) {
        await client.query("COMMIT");
        return { state: "unauthenticated" };
      }
      const changed = await client.query(
        `UPDATE timetag_auth_profiles SET display_name=$1,nickname=$2,first_name=$3,last_name=$4,avatar_kind=COALESCE($5,avatar_kind),avatar_id=CASE WHEN $5 IS NULL THEN avatar_id WHEN $5='preset' THEN $6 ELSE NULL END,revision=$7,updated_at=$8 WHERE uid=$9 AND revision=$10`,
        [
          profile.displayName,
          profile.nickname ?? null,
          profile.firstName ?? null,
          profile.lastName ?? null,
          profile.avatar?.kind ?? null,
          profile.avatar?.kind === "preset" ? profile.avatar.id : null,
          token(),
          at,
          expectedUid,
          expectedRevision,
        ],
      );
      if (!changed.rowCount) {
        const current = (
          await client.query(
            "SELECT * FROM timetag_auth_profiles WHERE uid=$1",
            [expectedUid],
          )
        ).rows[0];
        await client.query("COMMIT");
        return { state: "conflict", profile: publicProfile(current) };
      }
      const next = (
        await client.query("SELECT * FROM timetag_auth_profiles WHERE uid=$1", [
          expectedUid,
        ])
      ).rows[0];
      await client.query("COMMIT");
      return {
        state: "updated",
        account: httpAccount(session.account),
        profile: publicProfile(next),
      };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async function logout(value, expectedUid) {
    const session = await checkedSession(value);
    if (!session.account) return { state: "unauthenticated" };
    if (typeof expectedUid !== "string" || !expectedUid || session.account.uid !== expectedUid)
      return { state: "precondition-failed" };
    const changed = await database.query(
      "UPDATE timetag_auth_sessions SET revoked_at=$2 WHERE token_hash=$1 AND uid=$3 AND revoked_at IS NULL AND expires_at > $2",
      [digest(value), new Date(now()), expectedUid],
    );
    resendTokens.delete(digest(value));
    return changed.rowCount === 1
      ? { state: "logged-out" }
      : { state: "unauthenticated" };
  }
  return {
    provider: "firebase-production",
    origin: config.origin,
    sessionCookieName: "timetag_firebase_production_session",
    migrate,
    register,
    login,
    current,
    updateProfile,
    logout,
    requestVerification,
    requestPasswordReset,
    close: () => {
      resendTokens.clear();
      if (!pool) return database.end();
    },
  };
}
function createFirebaseProductionAuthServiceFromEnvironment(
  environment = process.env,
) {
  return createFirebaseProductionAuthService({ environment });
}
module.exports = {
  createFirebaseProductionAuthService,
  createFirebaseProductionAuthServiceFromEnvironment,
};
