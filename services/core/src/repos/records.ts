import type {
  CategoryId,
  ClinicianId,
  ClinicianLabel,
  OrganizationId,
  RecordContent,
  RecordId,
  RecordVersion,
  Subject,
} from "@glanis/domain";
import type { Queryable } from "../db/database";
import { iso, json } from "./rows";

export interface Draft {
  /** A draft's ID becomes its record's ID at sign-off. */
  id: RecordId;
  organizationId: OrganizationId;
  subject: Subject;
  authorId: ClinicianId;
  category: CategoryId;
  labels: readonly ClinicianLabel[];
  content: RecordContent;
  createdAt: string;
  updatedAt: string;
}

const draftCols = `id, organization_id AS "organizationId", subject, author_id AS "authorId", category, labels, content,
  created_at AS "createdAt", updated_at AS "updatedAt"`;
const toDraft = (r: Draft): Draft => ({ ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) });

export async function insertDraft(tx: Queryable, d: Draft): Promise<void> {
  await tx.query(
    `INSERT INTO drafts (id, organization_id, subject, author_id, category, labels, content, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      d.id,
      d.organizationId,
      d.subject,
      d.authorId,
      d.category,
      json(d.labels),
      json(d.content),
      d.createdAt,
      d.updatedAt,
    ],
  );
}

export async function getDraft(
  q: Queryable,
  organizationId: string,
  id: string,
  opts: { lock?: boolean } = {},
): Promise<Draft | undefined> {
  const [row] = await q.query<Draft>(
    `SELECT ${draftCols} FROM drafts WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
    [organizationId, id],
  );
  return row && toDraft(row);
}

export async function updateDraft(
  tx: Queryable,
  d: Pick<Draft, "id" | "organizationId" | "category" | "labels" | "content" | "updatedAt">,
): Promise<void> {
  await tx.query(
    "UPDATE drafts SET category = $3, labels = $4, content = $5, updated_at = $6 WHERE organization_id = $1 AND id = $2",
    [d.organizationId, d.id, d.category, json(d.labels), json(d.content), d.updatedAt],
  );
}

export async function deleteDraft(tx: Queryable, organizationId: string, id: string): Promise<void> {
  await tx.query("DELETE FROM drafts WHERE organization_id = $1 AND id = $2", [organizationId, id]);
}

export async function listDrafts(q: Queryable, organizationId: string, subject: string): Promise<Draft[]> {
  const rows = await q.query<Draft>(
    `SELECT ${draftCols} FROM drafts WHERE organization_id = $1 AND subject = $2 ORDER BY updated_at DESC`,
    [organizationId, subject],
  );
  return rows.map(toDraft);
}

export async function insertVersion(tx: Queryable, v: RecordVersion): Promise<void> {
  const h = v.header.body;
  await tx.query(
    `INSERT INTO record_versions (organization_id, version_id, record_id, subject, category, header, content, signed_off_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [h.organizationId, h.versionId, h.recordId, h.subject, h.category, json(v.header), json(v.content), h.signedOffAt],
  );
}

export async function listVersions(q: Queryable, organizationId: string, subject: string): Promise<RecordVersion[]> {
  const rows = await q.query<RecordVersion>(
    `SELECT header, content FROM record_versions WHERE organization_id = $1 AND subject = $2 ORDER BY signed_off_at DESC`,
    [organizationId, subject],
  );
  return rows.map((r) => ({ header: r.header, content: r.content }));
}
