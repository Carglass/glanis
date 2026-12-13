import {
  type AccessRequest,
  type DiscoveryManifest,
  type Grant,
  type GrantId,
  type KeyId,
  type OrganizationId,
  type PublicKey,
  type Revocation,
  type Signed,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { fromSignedBytes, iso, isoOrNull, json, toUint8Array } from "./rows";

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

export const getManifest = (
  organizationId: string,
  subject: string,
): Effect.Effect<Signed<DiscoveryManifest> | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ signedBytes: Uint8Array; signatures: Signed<DiscoveryManifest>["signatures"] }>`
      SELECT manifest_signed_bytes AS "signedBytes", manifest_signatures AS signatures FROM discovery_manifests
       WHERE organization_id = ${organizationId} AND subject = ${subject}
    `;
    const row = rows[0];
    return row ? fromSignedBytes<DiscoveryManifest>(row.signedBytes, row.signatures, "discovery-manifest") : undefined;
  });

export interface StoredRequest {
  readonly request: Signed<AccessRequest>;
  readonly requestSignedBytes: Uint8Array;
  readonly requestSignatures: Signed<AccessRequest>["signatures"];
  readonly status: RequestStatus;
  readonly decidedAt: string | null;
}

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

// Signed objects are rebuilt from their stored signed bytes; the jsonb columns are query projections only.
const toRequest = (r: {
  requestSignedBytes: Uint8Array;
  requestSignatures: Signed<AccessRequest>["signatures"];
  status: RequestStatus;
  decidedAt: Date | string | null;
}): StoredRequest => ({
  request: fromSignedBytes<AccessRequest>(r.requestSignedBytes, r.requestSignatures, "access-request"),
  requestSignedBytes: toUint8Array(r.requestSignedBytes),
  requestSignatures: r.requestSignatures,
  status: r.status,
  decidedAt: isoOrNull(r.decidedAt),
});

export const getRequest = (
  organizationId: string,
  id: string,
  opts: { readonly lock?: boolean } = {},
): Effect.Effect<StoredRequest | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{
      requestSignedBytes: Uint8Array;
      requestSignatures: Signed<AccessRequest>["signatures"];
      status: RequestStatus;
      decidedAt: Date | string | null;
    }>(
      `SELECT request_signed_bytes AS "requestSignedBytes", request_signatures AS "requestSignatures",
              status, decided_at AS "decidedAt"
         FROM access_requests
        WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, id],
    );
    return rows[0] ? toRequest(rows[0]) : undefined;
  });

export const listRequests = (
  organizationId: string,
  subject: string,
): Effect.Effect<StoredRequest[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      requestSignedBytes: Uint8Array;
      requestSignatures: Signed<AccessRequest>["signatures"];
      status: RequestStatus;
      decidedAt: Date | string | null;
    }>`
      SELECT request_signed_bytes AS "requestSignedBytes", request_signatures AS "requestSignatures",
             status, decided_at AS "decidedAt"
        FROM access_requests
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY created_at DESC
    `;
    return rows.map(toRequest);
  });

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
  readonly grantSignedBytes: Uint8Array;
  readonly grantSignatures: Signed<Grant>["signatures"];
  readonly status: GrantStatus;
  readonly appliedAt: string;
  readonly endedAt: string | null;
  readonly revocation: Signed<Revocation> | null;
  readonly revocationSignedBytes: Uint8Array | null;
  readonly revocationSignatures: Signed<Revocation>["signatures"] | null;
  /** The patient key and link generation this grant was verified & accepted under. */
  readonly acceptedSignerKey: PublicKey;
  readonly acceptedSignerKeyId: KeyId;
  readonly acceptedLinkGeneration: number;
}

const toGrant = (r: {
  grantSignedBytes: Uint8Array;
  grantSignatures: Signed<Grant>["signatures"];
  status: GrantStatus;
  appliedAt: Date | string;
  endedAt: Date | string | null;
  revocationSignedBytes: Uint8Array | null;
  revocationSignatures: Signed<Revocation>["signatures"] | null;
  acceptedSignerKey: PublicKey;
  acceptedSignerKeyId: KeyId;
  acceptedLinkGeneration: number;
}): StoredGrant => ({
  grant: fromSignedBytes<Grant>(r.grantSignedBytes, r.grantSignatures, "grant"),
  grantSignedBytes: toUint8Array(r.grantSignedBytes),
  grantSignatures: r.grantSignatures,
  status: r.status,
  appliedAt: iso(r.appliedAt),
  endedAt: isoOrNull(r.endedAt),
  revocation:
    r.revocationSignedBytes && r.revocationSignatures
      ? fromSignedBytes<Revocation>(r.revocationSignedBytes, r.revocationSignatures, "revocation")
      : null,
  revocationSignedBytes: r.revocationSignedBytes ? toUint8Array(r.revocationSignedBytes) : null,
  revocationSignatures: r.revocationSignatures,
  acceptedSignerKey: r.acceptedSignerKey,
  acceptedSignerKeyId: r.acceptedSignerKeyId,
  acceptedLinkGeneration: Number(r.acceptedLinkGeneration),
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
    const expiresAtMs = new Date(Date.parse(g.body.expiresAt)).toISOString();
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
    const rows = yield* sql.unsafe<{
      grantSignedBytes: Uint8Array;
      grantSignatures: Signed<Grant>["signatures"];
      status: GrantStatus;
      appliedAt: Date | string;
      endedAt: Date | string | null;
      revocationSignedBytes: Uint8Array | null;
      revocationSignatures: Signed<Revocation>["signatures"] | null;
      acceptedSignerKey: PublicKey;
      acceptedSignerKeyId: KeyId;
      acceptedLinkGeneration: number;
    }>(
      `SELECT grant_signed_bytes AS "grantSignedBytes", grant_signatures AS "grantSignatures",
              status, applied_at AS "appliedAt", ended_at AS "endedAt",
              revocation_signed_bytes AS "revocationSignedBytes", revocation_signatures AS "revocationSignatures",
              accepted_signer_key AS "acceptedSignerKey", accepted_signer_key_id AS "acceptedSignerKeyId",
              accepted_link_generation AS "acceptedLinkGeneration"
         FROM grants
        WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, id],
    );
    return rows[0] ? toGrant(rows[0]) : undefined;
  });

export const listGrants = (
  organizationId: string,
  subject: string,
): Effect.Effect<StoredGrant[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      grantSignedBytes: Uint8Array;
      grantSignatures: Signed<Grant>["signatures"];
      status: GrantStatus;
      appliedAt: Date | string;
      endedAt: Date | string | null;
      revocationSignedBytes: Uint8Array | null;
      revocationSignatures: Signed<Revocation>["signatures"] | null;
      acceptedSignerKey: PublicKey;
      acceptedSignerKeyId: KeyId;
      acceptedLinkGeneration: number;
    }>`
      SELECT grant_signed_bytes AS "grantSignedBytes", grant_signatures AS "grantSignatures",
             status, applied_at AS "appliedAt", ended_at AS "endedAt",
             revocation_signed_bytes AS "revocationSignedBytes", revocation_signatures AS "revocationSignatures",
             accepted_signer_key AS "acceptedSignerKey", accepted_signer_key_id AS "acceptedSignerKeyId",
             accepted_link_generation AS "acceptedLinkGeneration"
        FROM grants
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY applied_at DESC
    `;
    return rows.map(toGrant);
  });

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

/** Active grants for one organization whose expiry time has passed (called inside `orgRead`). */
export const dueForExpiryForOrg = (
  organizationId: OrganizationId,
  now: string,
): Effect.Effect<GrantId[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const nowMs = new Date(Date.parse(now)).toISOString();
    const rows = yield* sql<{ id: GrantId }>`
      SELECT id FROM grants
       WHERE organization_id = ${organizationId} AND status = 'active' AND expires_at <= ${nowMs}::timestamptz
       ORDER BY expires_at
    `;
    return rows.map((r) => r.id);
  });

/** Active grants for one patient whose expiry time has passed (backed by `grants_active_subject_expiry`). */
export const dueForExpiryForPatient = (
  organizationId: OrganizationId,
  subject: string,
  now: string,
): Effect.Effect<GrantId[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const nowMs = new Date(Date.parse(now)).toISOString();
    const rows = yield* sql<{ id: GrantId }>`
      SELECT id FROM grants
       WHERE organization_id = ${organizationId} AND subject = ${subject}
         AND status = 'active' AND expires_at <= ${nowMs}::timestamptz
       ORDER BY expires_at
    `;
    return rows.map((r) => r.id);
  });
