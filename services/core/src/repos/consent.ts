import {
  type AccessRequest,
  type DiscoveryManifest,
  type Grant,
  GrantId,
  type KeyId,
  type OrganizationId,
  type PublicKey,
  type Revocation,
  type Signed,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import { DbSignatures, fromSignedBytes, iso, isoOrNull, json, rowsOf } from "./rows";

export type RequestStatus = "pending" | "declined" | "granted";
export type GrantStatus = "active" | "revoked" | "expired" | "replaced";

/** Stores a manifest unless a newer one is already applied; returns whether it was applied. */
export const upsertManifest = (m: Signed<DiscoveryManifest>): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const signedBytes = signingInput(m.body);
    const rows = yield* sql`
      INSERT INTO discovery_manifests
        (organization_id, subject, manifest_signed_bytes, manifest_signatures, issued_at)
      VALUES
        (${m.body.organizationId}, ${m.body.patientRef},
         ${signedBytes}, ${json(m.signatures)}::jsonb, ${m.body.issuedAt}::timestamptz)
      ON CONFLICT (organization_id, subject) DO UPDATE
        SET manifest_signed_bytes = EXCLUDED.manifest_signed_bytes,
            manifest_signatures = EXCLUDED.manifest_signatures,
            issued_at = EXCLUDED.issued_at
       WHERE discovery_manifests.issued_at < EXCLUDED.issued_at
      RETURNING 1
    `;
    return rows.length > 0;
  });

const getManifestRows = rowsOf({ signedBytes: Schema.Uint8Array, signatures: DbSignatures });

export const getManifest = (organizationId: string, subject: string): Query<Signed<DiscoveryManifest> | undefined> =>
  query(
    (sql) => sql`
      SELECT manifest_signed_bytes AS "signedBytes", manifest_signatures AS signatures FROM discovery_manifests
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `,
    (rows) => {
      const row = getManifestRows(rows)[0];
      return row
        ? fromSignedBytes<DiscoveryManifest>(row.signedBytes, row.signatures, "discovery-manifest")
        : undefined;
    },
  );

export interface StoredRequest {
  readonly request: Signed<AccessRequest>;
  readonly status: RequestStatus;
  readonly decidedAt: string | null;
}

interface RequestRow {
  signedBytes: Uint8Array;
  signatures: Signed<AccessRequest>["signatures"];
  status: RequestStatus;
  decidedAt: Date | string | null;
}

const REQUEST_COLUMNS = `request_signed_bytes AS "signedBytes", request_signatures AS signatures,
  status, decided_at AS "decidedAt"`;

export const insertRequest = (r: Signed<AccessRequest>): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const signedBytes = signingInput(r.body);
    yield* sql`
      INSERT INTO access_requests
        (id, organization_id, subject, request_signed_bytes, request_signatures, status, created_at)
      VALUES
        (${r.body.id}, ${r.body.organizationId}, ${r.body.patientRef},
         ${signedBytes}, ${json(r.signatures)}::jsonb, 'pending', ${r.body.createdAt}::timestamptz)
    `;
  });

const toRequest = (r: RequestRow): StoredRequest => ({
  request: fromSignedBytes<AccessRequest>(r.signedBytes, r.signatures, "access-request"),
  status: r.status,
  decidedAt: isoOrNull(r.decidedAt),
});

/** One access request, locked `FOR UPDATE`. */
export const getRequest = (
  organizationId: string,
  id: string,
): Effect.Effect<StoredRequest | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM access_requests WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
      [organizationId, id],
    );
    return rows[0] ? toRequest(rows[0]) : undefined;
  });

export const listRequests = (organizationId: string, subject: string): Query<StoredRequest[]> =>
  query(
    (sql) =>
      sql.unsafe<RequestRow>(
        `SELECT ${REQUEST_COLUMNS} FROM access_requests
          WHERE organization_id = $1 AND subject = $2 ORDER BY created_at DESC`,
        [organizationId, subject],
      ),
    (rows) => rows.map(toRequest),
  );

export const setRequestStatus = (
  organizationId: string,
  id: string,
  status: RequestStatus,
  at: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE access_requests SET status = ${status}, decided_at = ${at}::timestamptz
       WHERE organization_id = ${organizationId} AND id = ${id}
    `),
  );

export interface StoredGrant {
  readonly grant: Signed<Grant>;
  readonly status: GrantStatus;
  readonly appliedAt: string;
  readonly endedAt: string | null;
  readonly revocation: Signed<Revocation> | null;
}

interface GrantRow {
  signedBytes: Uint8Array;
  signatures: Signed<Grant>["signatures"];
  status: GrantStatus;
  appliedAt: Date | string;
  endedAt: Date | string | null;
  revocationSignedBytes: Uint8Array | null;
  revocationSignatures: Signed<Revocation>["signatures"] | null;
}

const GRANT_COLUMNS = `grant_signed_bytes AS "signedBytes", grant_signatures AS signatures,
  status, applied_at AS "appliedAt", ended_at AS "endedAt",
  revocation_signed_bytes AS "revocationSignedBytes", revocation_signatures AS "revocationSignatures"`;

const toGrant = (r: GrantRow): StoredGrant => ({
  grant: fromSignedBytes<Grant>(r.signedBytes, r.signatures, "grant"),
  status: r.status,
  appliedAt: iso(r.appliedAt),
  endedAt: isoOrNull(r.endedAt),
  revocation:
    r.revocationSignedBytes && r.revocationSignatures
      ? fromSignedBytes<Revocation>(r.revocationSignedBytes, r.revocationSignatures, "revocation")
      : null,
});

export const insertGrant = (
  g: Signed<Grant>,
  appliedAt: string,
  accepted: { readonly signerKey: PublicKey; readonly signerKeyId: KeyId; readonly linkGeneration: number },
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const signedBytes = signingInput(g.body);
    // Normalize the indexed expiry column to the domain's millisecond precision (Date.parse)
    // while keeping grant_signed_bytes untouched.
    const expiresAtMs = iso(g.body.expiresAt);
    yield* sql`
      INSERT INTO grants
        (id, organization_id, subject, grant_signed_bytes, grant_signatures,
         status, expires_at, applied_at, accepted_signer_key, accepted_signer_key_id, accepted_link_generation)
      VALUES
        (${g.body.id}, ${g.body.grantee.organizationId}, ${g.body.patientRef},
         ${signedBytes}, ${json(g.signatures)}::jsonb,
         'active', ${expiresAtMs}::timestamptz, ${appliedAt}::timestamptz,
         ${accepted.signerKey}, ${accepted.signerKeyId}, ${accepted.linkGeneration})
    `;
  });

export const getGrant = (
  organizationId: string,
  id: string,
  opts: { readonly lock?: boolean } = {},
): Effect.Effect<StoredGrant | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<GrantRow>(
      `SELECT ${GRANT_COLUMNS} FROM grants WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, id],
    );
    return rows[0] ? toGrant(rows[0]) : undefined;
  });

export const listGrants = (organizationId: string, subject: string): Query<StoredGrant[]> =>
  query(
    (sql) =>
      sql.unsafe<GrantRow>(
        `SELECT ${GRANT_COLUMNS} FROM grants WHERE organization_id = $1 AND subject = $2 ORDER BY applied_at DESC`,
        [organizationId, subject],
      ),
    (rows) => rows.map(toGrant),
  );

export const endGrant = (
  organizationId: string,
  id: string,
  status: Exclude<GrantStatus, "active">,
  at: string,
  revocation?: Signed<Revocation>,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const revBytes = revocation ? signingInput(revocation.body) : null;
    const revSigs = revocation ? json(revocation.signatures) : null;
    yield* sql`
      UPDATE grants
         SET status = ${status},
             ended_at = ${at}::timestamptz,
             revocation_signed_bytes = ${revBytes},
             revocation_signatures = ${revSigs}::jsonb
       WHERE organization_id = ${organizationId} AND id = ${id}
    `;
  });

const dueForExpiryRows = rowsOf({ id: GrantId });

/** Active grants whose expiry time has passed: one organization's, or one patient's. */
export const dueForExpiry = (organizationId: OrganizationId, now: string, subject?: string): Query<GrantId[]> =>
  query(
    (sql) => sql`
      SELECT id FROM grants
       WHERE organization_id = ${organizationId} AND status = 'active' AND expires_at <= ${now}::timestamptz
         ${subject === undefined ? sql`` : sql`AND subject = ${subject}`}
       ORDER BY expires_at
    `,
    (rows) => dueForExpiryRows(rows).map((r) => r.id),
  );
