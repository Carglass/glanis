import {
  type CategoryId,
  type ClinicianId,
  type ClinicianLabel,
  canonicalBytes,
  type OrganizationId,
  type RecordContent,
  type RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  type Subject,
  signingInput,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { fromCanonicalBytes, fromSignedBytes, iso, json, toUint8Array } from "./rows";

export interface Draft {
  /** A draft's ID becomes its record's ID at sign-off. */
  readonly id: RecordId;
  readonly organizationId: OrganizationId;
  readonly subject: Subject;
  readonly authorId: ClinicianId;
  readonly category: CategoryId;
  readonly labels: readonly ClinicianLabel[];
  readonly content: RecordContent;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredRecordVersion {
  readonly version: RecordVersion;
  readonly headerSignedBytes: Uint8Array;
  readonly headerSignatures: RecordVersion["header"]["signatures"];
  readonly contentCanonicalBytes: Uint8Array;
}

const toDraft = (r: {
  id: RecordId;
  organizationId: OrganizationId;
  subject: Subject;
  authorId: ClinicianId;
  category: CategoryId;
  labels: readonly ClinicianLabel[];
  content: RecordContent;
  createdAt: Date | string;
  updatedAt: Date | string;
}): Draft => ({
  ...r,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

export const insertDraft = (d: Draft): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
      INSERT INTO drafts (id, organization_id, subject, author_id, category, labels, content, created_at, updated_at)
      VALUES (${d.id}, ${d.organizationId}, ${d.subject}, ${d.authorId}, ${d.category},
              ${json(d.labels)}::jsonb, ${json(d.content)}::jsonb,
              ${d.createdAt}::timestamptz, ${d.updatedAt}::timestamptz)
      ON CONFLICT (id) DO NOTHING RETURNING id
    `,
      (rows) => rows.length === 1,
    ),
  );

/** The immutable record keeps the id reserved after sign-off deletes the draft. */
export const wasSignedOff = (d: Draft) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
      SELECT 1 FROM record_versions
       WHERE organization_id = ${d.organizationId} AND subject = ${d.subject} AND record_id = ${d.id}
       LIMIT 1
    `,
      (rows) => rows.length > 0,
    ),
  );

export const getDraft = (
  organizationId: string,
  id: string,
  opts: { readonly lock?: boolean } = {},
): Effect.Effect<Draft | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{
      id: RecordId;
      organizationId: OrganizationId;
      subject: Subject;
      authorId: ClinicianId;
      category: CategoryId;
      labels: readonly ClinicianLabel[];
      content: RecordContent;
      createdAt: Date | string;
      updatedAt: Date | string;
    }>(
      `SELECT id, organization_id AS "organizationId", subject, author_id AS "authorId", category, labels, content,
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM drafts
        WHERE organization_id = $1 AND id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, id],
    );
    return rows[0] ? toDraft(rows[0]) : undefined;
  });

export const updateDraft = (
  d: Pick<Draft, "id" | "organizationId" | "category" | "labels" | "content" | "updatedAt">,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE drafts
         SET category = ${d.category}, labels = ${json(d.labels)}::jsonb,
             content = ${json(d.content)}::jsonb, updated_at = ${d.updatedAt}::timestamptz
       WHERE organization_id = ${d.organizationId} AND id = ${d.id}
    `),
  );

export const deleteDraft = (organizationId: string, id: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`DELETE FROM drafts WHERE organization_id = ${organizationId} AND id = ${id}`),
  );

export const listDrafts = (
  organizationId: string,
  subject: string,
): Effect.Effect<Draft[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      id: RecordId;
      organizationId: OrganizationId;
      subject: Subject;
      authorId: ClinicianId;
      category: CategoryId;
      labels: readonly ClinicianLabel[];
      content: RecordContent;
      createdAt: Date | string;
      updatedAt: Date | string;
    }>`
      SELECT id, organization_id AS "organizationId", subject, author_id AS "authorId", category, labels, content,
             created_at AS "createdAt", updated_at AS "updatedAt"
        FROM drafts
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY updated_at DESC
    `;
    return rows.map(toDraft);
  });

export const insertVersion = (v: RecordVersion): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const h = v.header.body;
    const headerSignedBytes = signingInput(h);
    const contentCanonicalBytes = canonicalBytes(v.content);
    yield* sql`
      INSERT INTO record_versions
        (organization_id, version_id, record_id, subject, category, header, content,
         header_signed_bytes, header_signatures, content_canonical_bytes, signed_off_at)
      VALUES
        (${h.organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.category},
         ${json(v.header)}::jsonb, ${json(v.content)}::jsonb,
         ${headerSignedBytes}, ${json(v.header.signatures)}::jsonb, ${contentCanonicalBytes},
         ${h.signedOffAt}::timestamptz)
    `;
  });

/** Returns record versions reconstructed from exact stored canonical BYTEA bytes (ADR-0009 §8). */
export const listVersions = (
  organizationId: string,
  subject: string,
): Effect.Effect<RecordVersion[], SqlError, SqlClient.SqlClient> =>
  Effect.map(listStoredVersions(organizationId, subject), (rows) => rows.map((r) => r.version));

/** Returns record versions with their exact stored signed & canonical bytes (ADR-0009 §8). */
export const listStoredVersions = (
  organizationId: string,
  subject: string,
): Effect.Effect<StoredRecordVersion[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      header_signed_bytes: Uint8Array;
      header_signatures: RecordVersion["header"]["signatures"];
      content_canonical_bytes: Uint8Array;
    }>`
      SELECT header_signed_bytes, header_signatures, content_canonical_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY signed_off_at DESC
    `;
    return rows.map((r) => {
      const headerSignedBytes = toUint8Array(r.header_signed_bytes);
      const contentCanonicalBytes = toUint8Array(r.content_canonical_bytes);
      return {
        version: {
          header: fromSignedBytes<RecordVersionHeader>(headerSignedBytes, r.header_signatures, "record-version"),
          content: fromCanonicalBytes<RecordContent>(contentCanonicalBytes),
        },
        headerSignedBytes,
        headerSignatures: r.header_signatures,
        contentCanonicalBytes,
      };
    });
  });
