import type { ClinicianId, OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import { iso } from "./rows";

export type SessionMethod = "oidc" | "dev";

/** A clinician account resolved before its organization is known. */
export interface ClinicianAccount {
  readonly id: ClinicianId;
  readonly organizationId: OrganizationId;
  readonly displayName: string;
  readonly role: string;
}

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

interface AccountRow {
  id: ClinicianId;
  organization_id: OrganizationId;
  display_name: string;
  role: string;
}
const toAccount = (r: AccountRow): ClinicianAccount => ({
  id: r.id,
  organizationId: r.organization_id,
  displayName: r.display_name,
  role: r.role,
});

/** A live session by its token hash, through the SECURITY DEFINER lookup. Expired or revoked: none. */
export const sessionByTokenHash = (
  tokenHash: string,
  now: string,
): Effect.Effect<SessionRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      session_id: string;
      organization_id: OrganizationId;
      clinician_id: ClinicianId;
      display_name: string;
      role: string;
      method: SessionMethod;
      created_at: Date | string;
      last_seen_at: Date | string;
      expires_at: Date | string;
    }>`SELECT * FROM glanis_lookup_clinician_session(${tokenHash}, ${now}::timestamptz)`;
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
): Effect.Effect<ClinicianAccount | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<AccountRow>`SELECT id, organization_id, display_name, role FROM glanis_lookup_clinician_oidc(${issuer}, ${subject})`,
      (rows) => (rows[0] ? toAccount(rows[0]) : undefined),
    ),
  );

/** A seeded development account by id. Accounts provisioned for real use are never returned. */
export const devClinicianById = (
  clinicianId: string,
): Effect.Effect<ClinicianAccount | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<AccountRow>`SELECT id, organization_id, display_name, role FROM glanis_lookup_dev_clinician(${clinicianId})`,
      (rows) => (rows[0] ? toAccount(rows[0]) : undefined),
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

/** Locks an unrevoked session FOR SHARE until the transaction ends. The caller checks both times. */
export const lockSession = (
  organizationId: string,
  clinicianId: string,
  id: string,
): Query<{ readonly expiresAt: string; readonly lastSeenAt: string } | undefined> =>
  query(
    (sql) => sql<{ expires_at: Date | string; last_seen_at: Date | string }>`
      SELECT expires_at, last_seen_at FROM clinician_sessions
       WHERE organization_id = ${organizationId} AND clinician_id = ${clinicianId} AND id = ${id}
         AND revoked_at IS NULL
       FOR SHARE`,
    ([r]) => r && { expiresAt: iso(r.expires_at), lastSeenAt: iso(r.last_seen_at) },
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

export const insertLoginState = (s: {
  readonly refHash: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly previousSessionHash: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
}): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO oidc_login_states (ref_hash, state, nonce, code_verifier, previous_session_hash, created_at, expires_at)
      VALUES (${s.refHash}, ${s.state}, ${s.nonce}, ${s.codeVerifier}, ${s.previousSessionHash},
              ${s.createdAt}::timestamptz, ${s.expiresAt}::timestamptz)
    `),
  );

/** Removes and returns a login state: each one is used at most once, whatever the outcome. */
export const consumeLoginState = (
  refHash: string,
): Effect.Effect<LoginState | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{
        state: string;
        nonce: string;
        code_verifier: string;
        previous_session_hash: string | null;
        created_at: Date | string;
        expires_at: Date | string;
      }>`DELETE FROM oidc_login_states WHERE ref_hash = ${refHash} RETURNING state, nonce, code_verifier, previous_session_hash, created_at, expires_at`,
      (rows) => {
        const r = rows[0];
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

/** Links an OIDC identity to a clinician account (operator provisioning and tests). Requires org context. */
export const setClinicianOidcIdentity = (
  clinicianId: string,
  issuer: string,
  subject: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`UPDATE clinicians SET oidc_issuer = ${issuer}, oidc_subject = ${subject} WHERE id = ${clinicianId}`,
    ),
  );
