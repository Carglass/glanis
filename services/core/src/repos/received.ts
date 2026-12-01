import type { DeliveryBundle } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { iso, isoOrNull, json } from "./rows";

export interface ReceivedVersion {
  organizationId: string;
  versionId: string;
  recordId: string;
  subject: string;
  sourceOrgId: string;
  category: string;
  bundle: DeliveryBundle;
  state: "active" | "sealed";
  firstAccessedAt: string | null;
  receivedAt: string;
}

const cols = `organization_id AS "organizationId", version_id AS "versionId", record_id AS "recordId", subject,
  source_org_id AS "sourceOrgId", category, bundle, state, first_accessed_at AS "firstAccessedAt",
  received_at AS "receivedAt"`;
const toReceived = (r: ReceivedVersion): ReceivedVersion => ({
  ...r,
  firstAccessedAt: isoOrNull(r.firstAccessedAt),
  receivedAt: iso(r.receivedAt),
});

export async function insertReceived(
  tx: Queryable,
  organizationId: string,
  subject: string,
  bundle: DeliveryBundle,
  at: string,
): Promise<void> {
  const h = bundle.version.header.body;
  await tx.query(
    `INSERT INTO received_versions
       (organization_id, version_id, record_id, subject, source_org_id, category, bundle, state, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)`,
    [organizationId, h.versionId, h.recordId, subject, h.organizationId, h.category, json(bundle), at],
  );
}

export async function getReceived(
  q: Queryable,
  organizationId: string,
  versionId: string,
  opts: { lock?: boolean } = {},
): Promise<ReceivedVersion | undefined> {
  const [row] = await q.query<ReceivedVersion>(
    `SELECT ${cols} FROM received_versions WHERE organization_id = $1 AND version_id = $2${opts.lock ? " FOR UPDATE" : ""}`,
    [organizationId, versionId],
  );
  return row && toReceived(row);
}

export async function listReceived(q: Queryable, organizationId: string, subject: string): Promise<ReceivedVersion[]> {
  const rows = await q.query<ReceivedVersion>(
    `SELECT ${cols} FROM received_versions WHERE organization_id = $1 AND subject = $2 ORDER BY received_at DESC`,
    [organizationId, subject],
  );
  return rows.map(toReceived);
}

export async function markAccessed(tx: Queryable, organizationId: string, versionId: string, at: string) {
  await tx.query(
    `UPDATE received_versions SET first_accessed_at = $3
      WHERE organization_id = $1 AND version_id = $2 AND first_accessed_at IS NULL`,
    [organizationId, versionId, at],
  );
}

export async function setReceivedState(
  tx: Queryable,
  organizationId: string,
  versionId: string,
  state: "active" | "sealed",
) {
  await tx.query("UPDATE received_versions SET state = $3 WHERE organization_id = $1 AND version_id = $2", [
    organizationId,
    versionId,
    state,
  ]);
}

export async function deleteReceived(tx: Queryable, organizationId: string, versionId: string) {
  await tx.query("DELETE FROM received_versions WHERE organization_id = $1 AND version_id = $2", [
    organizationId,
    versionId,
  ]);
}

export async function insertDisclosure(
  tx: Queryable,
  organizationId: string,
  grantId: string,
  versionId: string,
  at: string,
) {
  await tx.query(
    `INSERT INTO disclosures (organization_id, grant_id, version_id, disclosed_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`,
    [organizationId, grantId, versionId, at],
  );
}

export async function disclosureStats(
  q: Queryable,
  organizationId: string,
  subject: string,
): Promise<Map<string, { count: number; last: string | null }>> {
  const rows = await q.query<{ grant_id: string; n: number; last: Date | null }>(
    `SELECT d.grant_id, count(*)::int AS n, max(d.disclosed_at) AS last
       FROM disclosures d JOIN grants g ON g.organization_id = d.organization_id AND g.id = d.grant_id
      WHERE d.organization_id = $1 AND g.subject = $2 GROUP BY d.grant_id`,
    [organizationId, subject],
  );
  return new Map(rows.map((r) => [r.grant_id, { count: Number(r.n), last: isoOrNull(r.last) }]));
}

/** Replaces the stored attachments of a held version (verified labels and restrictions). */
export async function updateReceivedBundle(
  tx: Queryable,
  organizationId: string,
  versionId: string,
  bundle: DeliveryBundle,
): Promise<void> {
  await tx.query("UPDATE received_versions SET bundle = $3 WHERE organization_id = $1 AND version_id = $2", [
    organizationId,
    versionId,
    json(bundle),
  ]);
}
