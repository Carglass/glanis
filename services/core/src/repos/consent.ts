import type { AccessRequest, DiscoveryManifest, Grant, Revocation, Signed } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { iso, isoOrNull, json } from "./rows";

export type RequestStatus = "pending" | "declined" | "granted";
export type GrantStatus = "active" | "revoked" | "expired" | "replaced";

/** Stores a manifest unless a newer one is already applied; returns whether it was applied. */
export async function upsertManifest(tx: Queryable, m: Signed<DiscoveryManifest>): Promise<boolean> {
  const rows = await tx.query(
    `INSERT INTO discovery_manifests (organization_id, subject, manifest, issued_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, subject) DO UPDATE SET manifest = EXCLUDED.manifest, issued_at = EXCLUDED.issued_at
       WHERE discovery_manifests.issued_at < EXCLUDED.issued_at
     RETURNING 1`,
    [m.body.organizationId, m.body.patientRef, json(m), m.body.issuedAt],
  );
  return rows.length > 0;
}

export async function getManifest(
  q: Queryable,
  organizationId: string,
  subject: string,
): Promise<Signed<DiscoveryManifest> | undefined> {
  const [row] = await q.query<{ manifest: Signed<DiscoveryManifest> }>(
    "SELECT manifest FROM discovery_manifests WHERE organization_id = $1 AND subject = $2",
    [organizationId, subject],
  );
  return row?.manifest;
}

export interface StoredRequest {
  request: Signed<AccessRequest>;
  status: RequestStatus;
  decidedAt: string | null;
}

export async function insertRequest(tx: Queryable, r: Signed<AccessRequest>): Promise<void> {
  await tx.query(
    `INSERT INTO access_requests (id, organization_id, subject, request, status, created_at)
     VALUES ($1, $2, $3, $4, 'pending', $5)`,
    [r.body.id, r.body.organizationId, r.body.patientRef, json(r), r.body.createdAt],
  );
}

export async function getRequest(
  q: Queryable,
  organizationId: string,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<StoredRequest | undefined> {
  const [row] = await q.query<StoredRequest>(
    `SELECT request, status, decided_at AS "decidedAt" FROM access_requests WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
    [organizationId, id],
  );
  return row && { ...row, decidedAt: isoOrNull(row.decidedAt) };
}

export async function listRequests(q: Queryable, organizationId: string, subject: string): Promise<StoredRequest[]> {
  const rows = await q.query<StoredRequest>(
    `SELECT request, status, decided_at AS "decidedAt" FROM access_requests
      WHERE organization_id = $1 AND subject = $2 ORDER BY created_at DESC`,
    [organizationId, subject],
  );
  return rows.map((r) => ({ ...r, decidedAt: isoOrNull(r.decidedAt) }));
}

export async function setRequestStatus(
  tx: Queryable,
  organizationId: string,
  id: string,
  status: RequestStatus,
  at: string,
): Promise<void> {
  await tx.query("UPDATE access_requests SET status = $3, decided_at = $4 WHERE organization_id = $1 AND id = $2", [
    organizationId,
    id,
    status,
    at,
  ]);
}

export interface StoredGrant {
  grant: Signed<Grant>;
  status: GrantStatus;
  appliedAt: string;
  endedAt: string | null;
  revocation: Signed<Revocation> | null;
}

const grantCols = `grant_object AS "grant", status, applied_at AS "appliedAt", ended_at AS "endedAt", revocation`;
const toGrant = (r: StoredGrant): StoredGrant => ({ ...r, appliedAt: iso(r.appliedAt), endedAt: isoOrNull(r.endedAt) });

export async function insertGrant(tx: Queryable, g: Signed<Grant>, appliedAt: string): Promise<void> {
  await tx.query(
    `INSERT INTO grants (id, organization_id, subject, grant_object, status, expires_at, applied_at)
     VALUES ($1, $2, $3, $4, 'active', $5, $6)`,
    [g.body.id, g.body.grantee.organizationId, g.body.patientRef, json(g), g.body.expiresAt, appliedAt],
  );
}

export async function getGrant(
  q: Queryable,
  organizationId: string,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<StoredGrant | undefined> {
  const [row] = await q.query<StoredGrant>(
    `SELECT ${grantCols} FROM grants WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
    [organizationId, id],
  );
  return row && toGrant(row);
}

export async function grantIdExists(q: Queryable, id: string): Promise<boolean> {
  return (await q.query("SELECT 1 FROM grants WHERE id = $1", [id])).length > 0;
}

export async function listGrants(q: Queryable, organizationId: string, subject: string): Promise<StoredGrant[]> {
  const rows = await q.query<StoredGrant>(
    `SELECT ${grantCols} FROM grants WHERE organization_id = $1 AND subject = $2 ORDER BY applied_at DESC`,
    [organizationId, subject],
  );
  return rows.map(toGrant);
}

export async function endGrant(
  tx: Queryable,
  organizationId: string,
  id: string,
  status: Exclude<GrantStatus, "active">,
  at: string,
  revocation?: Signed<Revocation>,
): Promise<void> {
  await tx.query(
    "UPDATE grants SET status = $3, ended_at = $4, revocation = $5 WHERE organization_id = $1 AND id = $2",
    [organizationId, id, status, at, revocation ? json(revocation) : null],
  );
}

/** Active grants whose expiry time has passed, for the sweeper. */
export async function dueForExpiry(q: Queryable, now: string): Promise<{ organizationId: string; id: string }[]> {
  return q.query<{ organizationId: string; id: string }>(
    `SELECT organization_id AS "organizationId", id FROM grants WHERE status = 'active' AND expires_at <= $1
     ORDER BY expires_at`,
    [now],
  );
}
