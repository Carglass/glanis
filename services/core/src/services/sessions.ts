import type { Unauthorized } from "@glanis/api-contract";
import { Crypto, newId } from "@glanis/domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { unauthorized } from "../errors";
import { appendAudit } from "../repos/audit";
import { listOrganizations } from "../repos/organizations";
import {
  type ClinicianAccount,
  deleteEndedSessions,
  deleteExpiredLoginStates,
  insertSession,
  revokeSession,
  type SessionMethod,
  type SessionRow,
  sessionByTokenHash,
  touchSession,
} from "../repos/sessions";
import { hashSecret, randomToken } from "../tokens";
import { type ClinicianPrincipal, nowMillis, orgTransaction, setOrgContext } from "./context";

/** Session lifetimes (ADR-0008 §5). The web app's idle lock is shorter than the idle timeout. */
export interface SessionPolicy {
  /** Absolute lifetime of a session. */
  readonly ttlMs: number;
  /** A session with no request for this long has ended. */
  readonly idleMs: number;
}

export const DEFAULT_SESSION_POLICY: SessionPolicy = { ttlMs: 12 * 60 * 60 * 1000, idleMs: 30 * 60 * 1000 };

/** Activity is recorded at most this often, so a busy session is not a write per request. */
const TOUCH_INTERVAL_MS = 60 * 1000;

/** The cookie session behind the current request, if the clinician signed in with one. */
export interface SessionInfo {
  readonly sessionId: string;
  readonly method: SessionMethod;
  readonly expiresAt: string;
  readonly idleTimeoutSeconds: number;
}

export const CurrentClinicianSession = Context.Reference<SessionInfo | undefined>("glanis/CurrentClinicianSession", {
  defaultValue: () => undefined,
});

const iso = (ms: number) => new Date(ms).toISOString();

/** Runs `effect` in a short write transaction under the organization's RLS context. */
const inOrg = <A, E, R>(organizationId: string, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(Effect.flatMap(setOrgContext(organizationId), () => effect)),
  );

/**
 * Opens a session for a clinician and returns its token, which only ever travels in the
 * `HttpOnly` cookie. The database keeps its SHA-384 hash (ADR-0009 §1).
 */
export const createSession = (
  account: ClinicianAccount,
  method: SessionMethod,
  policy: SessionPolicy,
): Effect.Effect<{ readonly token: string; readonly info: SessionInfo }, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto;
    const token = randomToken(crypto);
    const now = yield* nowMillis;
    const id = newId();
    const expiresAt = iso(now + policy.ttlMs);
    yield* orgTransaction(
      account.organizationId,
      Effect.gen(function* () {
        yield* insertSession({
          id,
          tokenHash: hashSecret(crypto, token),
          organizationId: account.organizationId,
          clinicianId: account.id,
          method,
          createdAt: iso(now),
          expiresAt,
        });
        yield* appendAudit(account.organizationId, {
          type: "clinician-signed-in",
          at: iso(now),
          actor: { kind: "clinician", id: account.id },
          subject: null,
          details: { method },
        });
      }),
    );
    return {
      token,
      info: { sessionId: id, method, expiresAt, idleTimeoutSeconds: Math.round(policy.idleMs / 1000) },
    };
  });

/** The SHA-384 hash a session token is stored and looked up by. */
const sessionTokenHash = (token: string): Effect.Effect<string, never, Crypto> =>
  Effect.map(Crypto, (crypto) => hashSecret(crypto, token));

const liveSession = (
  token: string,
  policy: SessionPolicy,
): Effect.Effect<{ row: SessionRow; now: number } | undefined, SqlError, SqlClient.SqlClient | Crypto> =>
  token
    ? Effect.flatMap(sessionTokenHash(token), (hash) => liveSessionByHash(hash, policy))
    : Effect.succeed(undefined);

const liveSessionByHash = (
  tokenHash: string,
  policy: SessionPolicy,
): Effect.Effect<{ row: SessionRow; now: number } | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    const row = yield* sessionByTokenHash(tokenHash, iso(now));
    if (!row) return undefined;
    if (Date.parse(row.lastSeenAt) + policy.idleMs <= now) return undefined;
    return { row, now };
  });

/**
 * Resolves a session cookie to its clinician and records the activity. With `boundSessionId` (the
 * session the calling page holds), a cookie naming another session is refused before any activity
 * is recorded on it.
 */
export const authenticateSession = (
  token: string,
  policy: SessionPolicy,
  boundSessionId?: string,
): Effect.Effect<
  { readonly principal: ClinicianPrincipal; readonly info: SessionInfo },
  Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    const live = yield* liveSession(token, policy);
    if (!live) return yield* unauthorized("Session expired or signed out");
    const { row, now } = live;
    if (boundSessionId !== undefined && boundSessionId !== row.sessionId) {
      return yield* unauthorized("The browser's session changed");
    }
    // Writes are throttled, but always well within the idle window, so activity keeps it open.
    if (Date.parse(row.lastSeenAt) + Math.min(TOUCH_INTERVAL_MS, policy.idleMs / 2) <= now) {
      yield* inOrg(row.organizationId, touchSession(row.sessionId, iso(now)));
    }
    return {
      principal: {
        kind: "clinician",
        clinicianId: row.clinicianId,
        organizationId: row.organizationId,
        displayName: row.displayName,
        role: row.role,
      },
      info: {
        sessionId: row.sessionId,
        method: row.method,
        expiresAt: row.expiresAt,
        idleTimeoutSeconds: Math.round(policy.idleMs / 1000),
      },
    };
  });

/**
 * Revokes the session a cookie names, unless it is already revoked or past its absolute lifetime.
 * Unknown tokens are ignored. With `onlySessionId`, a session with another id is left alone.
 */
export const revokeSessionToken = (
  token: string,
  onlySessionId?: string,
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient | Crypto> =>
  token
    ? Effect.flatMap(sessionTokenHash(token), (hash) => revokeSessionHash(hash, onlySessionId))
    : Effect.succeed(false);

/** Revokes the session with this token hash, as `revokeSessionToken` does. */
export const revokeSessionHash = (
  tokenHash: string,
  onlySessionId?: string,
): Effect.Effect<boolean, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    // No idle check here: a session that just went idle is still marked revoked, so an activity
    // write already under way for it cannot bring it back.
    const now = yield* nowMillis;
    const row = yield* sessionByTokenHash(tokenHash, iso(now));
    if (!row) return false;
    if (onlySessionId !== undefined && row.sessionId !== onlySessionId) return false;
    return yield* orgTransaction(
      row.organizationId,
      Effect.gen(function* () {
        const revoked = yield* revokeSession(row.sessionId, iso(now));
        if (revoked)
          yield* appendAudit(row.organizationId, {
            type: "clinician-session-revoked",
            at: iso(now),
            actor: { kind: "clinician", id: row.clinicianId },
            subject: null,
            details: { method: row.method },
          });
        return revoked;
      }),
    );
  });

/**
 * Deletes OIDC login states that expired unused, and sessions that ended more than a day ago, one
 * organization at a time under its RLS context (ADR-0008 §8).
 */
export const sweepAuthState: Effect.Effect<void, SqlError, SqlClient.SqlClient> = Effect.gen(function* () {
  const now = yield* nowMillis;
  yield* deleteExpiredLoginStates(iso(now));
  const before = iso(now - 24 * 60 * 60 * 1000);
  for (const org of (yield* listOrganizations).filter((o) => o.hosted)) {
    yield* inOrg(org.id, deleteEndedSessions(org.id, before));
  }
});
