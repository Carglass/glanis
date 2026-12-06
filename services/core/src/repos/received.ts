import {
  type CategoryId,
  type CryptoShape,
  type DeliveryBundle,
  hashCanonical,
  type LabelAssertion,
  type OrganizationId,
  type PatientRestriction,
  type RecordId,
  type Signed,
  type Subject,
  type VersionId,
} from "@glanis/domain";
import type { Queryable } from "../db/database";
import { iso, isoOrNull, json } from "./rows";

export interface ReceivedVersion {
  organizationId: OrganizationId;
  versionId: VersionId;
  recordId: RecordId;
  subject: Subject;
  sourceOrgId: OrganizationId;
  category: CategoryId;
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

/** Stores verified attachments; returns how many were new. */
export async function insertAttachments(
  crypto: CryptoShape,
  tx: Queryable,
  organizationId: string,
  subject: string,
  attachments: { labelAssertions: Signed<LabelAssertion>[]; restrictions: Signed<PatientRestriction>[] },
  at: string,
): Promise<number> {
  let added = 0;
  const rows = [
    ...attachments.labelAssertions.map((a) => ({ kind: "label-assertion", recordId: a.body.recordId, object: a })),
    ...attachments.restrictions.map((r) => ({ kind: "patient-restriction", recordId: r.body.recordId, object: r })),
  ];
  for (const row of rows) {
    const inserted = await tx.query(
      `INSERT INTO received_attachments (organization_id, subject, record_id, kind, object, body_hash, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING 1`,
      [organizationId, subject, row.recordId, row.kind, json(row.object), hashCanonical(crypto, row.object.body), at],
    );
    added += inserted.length;
  }
  return added;
}

export async function listAttachments(q: Queryable, organizationId: string, subject: string) {
  const rows = await q.query<{ kind: string; object: unknown }>(
    "SELECT kind, object FROM received_attachments WHERE organization_id = $1 AND subject = $2",
    [organizationId, subject],
  );
  return {
    labelAssertions: rows.filter((r) => r.kind === "label-assertion").map((r) => r.object as Signed<LabelAssertion>),
    restrictions: rows
      .filter((r) => r.kind === "patient-restriction")
      .map((r) => r.object as Signed<PatientRestriction>),
  };
}
