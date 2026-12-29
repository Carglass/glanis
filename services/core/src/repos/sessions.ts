import { ClinicianId, OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Clinician, clinicianRows, toClinician } from "./organizations";
import { type Query, query } from "./query";
import { DbTimestamp, iso, rowsOf } from "./rows";

export type SessionMethod = "oidc" | "dev";

export interface SessionRow {
  readonly sessionId: string;
  readonly organizationId: OrganizationId;
  readonly clinicianId: ClinicianId;
  readonly displayName: string;
  readonly role: string;
  readonly method: SessionMethod;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
}

export interface LoginState {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly previousSessionHash: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
}

const sessionByTokenHashRows = rowsOf({
  session_id: Schema.String,
  organization_id: OrganizationId,
  clinician_id: ClinicianId,
  display_name: Schema.String,
  role: Schema.String,
  method: Schema.Literals(["oidc", "dev"]),
  created_at: DbTimestamp,
  last_seen_at: DbTimestamp,
  expires_at: DbTimestamp,
});

/** A live session by its token hash, through the SECURITY DEFINER lookup. Expired or revoked: none. */
export const sessionByTokenHash = (
  tokenHash: string,
  now: string,
): Effect.Effect<SessionRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = sessionByTokenHashRows(
      yield* sql`SELECT * FROM glanis_lookup_clinician_session(${tokenHash}, ${now}::timestamptz)`,
    );
    const r = rows[0];
    return r
      ? {
          sessionId: r.session_id,
          organizationId: r.organization_id,
          clinicianId: r.clinician_id,
          displayName: r.display_name,
          role: r.role,
          method: r.method,
          createdAt: iso(r.created_at),
          lastSeenAt: iso(r.last_seen_at),
          expiresAt: iso(r.expires_at),
        }
      : undefined;
  });

/** The active clinician account an OIDC identity maps to, if any. */
export const clinicianByOidcIdentity = (
  issuer: string,
  subject: string,
): Effect.Effect<Clinician | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, organization_id, display_name, role FROM glanis_lookup_clinician_oidc(${issuer}, ${subject})`,
      (rows) => clinicianRows(rows).map(toClinician)[0],
    ),
  );

/** A seeded development account by id. Accounts provisioned for real use are never returned. */
export const devClinicianById = (
  clinicianId: string,
): Effect.Effect<Clinician | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, organization_id, display_name, role FROM glanis_lookup_dev_clinician(${clinicianId})`,
      (rows) => clinicianRows(rows).map(toClinician)[0],
    ),
  );

/** Inserts a session. Requires the organization's RLS context. */
export const insertSession = (s: {
  readonly id: string;
  readonly tokenHash: string;
  readonly organizationId: string;
  readonly clinicianId: string;
  readonly method: SessionMethod;
  readonly createdAt: string;
  readonly expiresAt: string;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO clinician_sessions (id, token_hash, organization_id, clinician_id, method, created_at, last_seen_at, expires_at)
      VALUES (${s.id}, ${s.tokenHash}, ${s.organizationId}, ${s.clinicianId}, ${s.method},
              ${s.createdAt}::timestamptz, ${s.createdAt}::timestamptz, ${s.expiresAt}::timestamptz)
    `),
  );

const lockSessionRows = rowsOf({ expires_at: DbTimestamp, last_seen_at: DbTimestamp });

/** Locks an unrevoked session FOR SHARE until the transaction ends. The caller checks both times. */
export const lockSession = (
  organizationId: string,
  clinicianId: string,
  id: string,
): Query<{ readonly expiresAt: string; readonly lastSeenAt: string } | undefined> =>
  query(
    (sql) => sql`
      SELECT expires_at, last_seen_at FROM clinician_sessions
       WHERE organization_id = ${organizationId} AND clinician_id = ${clinicianId} AND id = ${id}
         AND revoked_at IS NULL
       FOR SHARE`,
    (rows) => lockSessionRows(rows).map((r) => ({ expiresAt: iso(r.expires_at), lastSeenAt: iso(r.last_seen_at) }))[0],
  );

export const touchSession = (sessionId: string, at: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE clinician_sessions SET last_seen_at = ${at}::timestamptz
       WHERE id = ${sessionId} AND revoked_at IS NULL AND last_seen_at < ${at}::timestamptz
    `),
  );

/** Revokes a session. Requires the organization's RLS context. */
export const revokeSession = (sessionId: string, at: string): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
      UPDATE clinician_sessions SET revoked_at = ${at}::timestamptz WHERE id = ${sessionId} AND revoked_at IS NULL
      RETURNING id
    `,
      (rows) => rows.length === 1,
    ),
  );

/** Deletes sessions that ended before `before`. Requires the organization's RLS context. */
export const deleteEndedSessions = (
  organizationId: string,
  before: string,
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        DELETE FROM clinician_sessions
         WHERE organization_id = ${organizationId}
           AND (expires_at < ${before}::timestamptz OR revoked_at < ${before}::timestamptz)
        RETURNING 1`,
      (rows) => rows.length,
    ),
  );

export const insertLoginState = (
  s: LoginState & { readonly refHash: string },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO oidc_login_states (ref_hash, state, nonce, code_verifier, previous_session_hash, created_at, expires_at)
      VALUES (${s.refHash}, ${s.state}, ${s.nonce}, ${s.codeVerifier}, ${s.previousSessionHash},
              ${s.createdAt}::timestamptz, ${s.expiresAt}::timestamptz)
    `),
  );

const consumeLoginStateRows = rowsOf({
  state: Schema.String,
  nonce: Schema.String,
  code_verifier: Schema.String,
  previous_session_hash: Schema.NullOr(Schema.String),
  created_at: DbTimestamp,
  expires_at: DbTimestamp,
});

/** Removes and returns a login state: each one is used at most once, whatever the outcome. */
export const consumeLoginState = (
  refHash: string,
): Effect.Effect<LoginState | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`DELETE FROM oidc_login_states WHERE ref_hash = ${refHash} RETURNING state, nonce, code_verifier, previous_session_hash, created_at, expires_at`,
      (rows) => {
        const r = consumeLoginStateRows(rows)[0];
        return r
          ? {
              state: r.state,
              nonce: r.nonce,
              codeVerifier: r.code_verifier,
              previousSessionHash: r.previous_session_hash,
              createdAt: iso(r.created_at),
              expiresAt: iso(r.expires_at),
            }
          : undefined;
      },
    ),
  );

export const deleteExpiredLoginStates = (now: string): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`DELETE FROM oidc_login_states WHERE expires_at < ${now}::timestamptz RETURNING 1`,
      (rows) => rows.length,
    ),
  );
