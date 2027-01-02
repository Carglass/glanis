import {
  CategoryId,
  ClinicianId,
  ClinicianLabel,
  canonicalBytes,
  OrganizationId,
  parseSignedBytesBody,
  RecordContent,
  RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  Subject,
  signingInput,
  type VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import {
  chunks,
  DbSignatures,
  DbTimestamp,
  fromCanonicalBytes,
  fromSignedBytes,
  iso,
  json,
  rowsOf,
  toUint8Array,
} from "./rows";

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

/** A stored version read without its signatures (about 6 KB each). Anything that verifies or forwards it needs a signed read. */
export interface UnsignedRecordVersion {
  readonly header: Pick<RecordVersion["header"], "body">;
  readonly content: RecordContent;
}

const draftRows = rowsOf({
  id: RecordId,
  organizationId: OrganizationId,
  subject: Subject,
  authorId: ClinicianId,
  category: CategoryId,
  labels: Schema.Array(ClinicianLabel),
  content: Schema.toType(RecordContent),
  createdAt: DbTimestamp,
  updatedAt: DbTimestamp,
});

const toDraft = (r: ReturnType<typeof draftRows>[number]): Draft => ({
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

/** One draft, locked `FOR UPDATE`. */
export const getDraft = (
  organizationId: string,
  id: string,
): Effect.Effect<Draft | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = draftRows(
      yield* sql`
      SELECT id, organization_id AS "organizationId", subject, author_id AS "authorId", category, labels, content,
             created_at AS "createdAt", updated_at AS "updatedAt"
        FROM drafts
       WHERE organization_id = ${organizationId} AND id = ${id}
       FOR UPDATE`,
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

export const listDrafts = (organizationId: string, subject: string): Query<Draft[]> =>
  query(
    (sql) => sql`
      SELECT id, organization_id AS "organizationId", subject, author_id AS "authorId", category, labels, content,
             created_at AS "createdAt", updated_at AS "updatedAt"
        FROM drafts
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY updated_at DESC
    `,
    (rows) => draftRows(rows).map(toDraft),
  );

export const insertVersion = (v: RecordVersion): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const h = v.header.body;
    const headerSignedBytes = signingInput(h);
    const contentCanonicalBytes = canonicalBytes(v.content);
    yield* sql`
      INSERT INTO record_versions
        (organization_id, version_id, record_id, subject, category,
         header_signed_bytes, header_signatures, content_canonical_bytes, signed_off_at)
      VALUES
        (${h.organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.category},
         ${headerSignedBytes}, ${json(v.header.signatures)}::jsonb, ${contentCanonicalBytes},
         ${h.signedOffAt}::timestamptz)
    `;
  });

/** Inserts a batch of record versions in a single multi-row `INSERT`. */
export const insertVersionsBatch = (
  versions: readonly RecordVersion[],
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const values = versions.map((version) => {
      const h = version.header.body;
      return sql`(
        ${h.organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.category},
        ${signingInput(h)}, ${json(version.header.signatures)}::jsonb,
        ${canonicalBytes(version.content)}, ${h.signedOffAt}::timestamptz
      )`;
    });
    for (const batch of chunks(values)) {
      yield* sql`
        INSERT INTO record_versions
          (organization_id, version_id, record_id, subject, category,
           header_signed_bytes, header_signatures, content_canonical_bytes, signed_off_at)
        VALUES ${sql.csv(batch)}
      `;
    }
  });

const listVersionsRows = rowsOf({ header_signed_bytes: Schema.Uint8Array, content_canonical_bytes: Schema.Uint8Array });

/** Returns record versions reconstructed from exact stored canonical BYTEA bytes, leaving their signatures in the database. */
export const listVersions = (organizationId: string, subject: string): Query<UnsignedRecordVersion[]> =>
  query(
    (sql) => sql`
      SELECT header_signed_bytes, content_canonical_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY signed_off_at DESC
    `,
    (rows) =>
      listVersionsRows(rows).map((r) => ({
        header: {
          body: parseSignedBytesBody<RecordVersionHeader>(toUint8Array(r.header_signed_bytes), "record-version"),
        },
        content: fromCanonicalBytes<RecordContent>(r.content_canonical_bytes),
      })),
  );

const listVersionHeadersRows = rowsOf({ header_signed_bytes: Schema.Uint8Array });

/** Headers of the named versions of one patient. Unknown versions and another patient's are absent. */
export const listVersionHeaders = (
  organizationId: string,
  subject: string,
  versionIds: readonly VersionId[],
): Query<Pick<UnsignedRecordVersion, "header">[]> =>
  query(
    (sql) => sql`
      SELECT header_signed_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject} AND version_id = ANY(${versionIds}::text[])
    `,
    (rows) =>
      listVersionHeadersRows(rows).map((r) => ({
        header: {
          body: parseSignedBytesBody<RecordVersionHeader>(toUint8Array(r.header_signed_bytes), "record-version"),
        },
      })),
  );

const listRecordVersionsRows = rowsOf({
  header_signed_bytes: Schema.Uint8Array,
  header_signatures: DbSignatures,
  content_canonical_bytes: Schema.Uint8Array,
});

/** Every stored version of one record, reconstructed from exact stored bytes. */
export const listRecordVersions = (
  organizationId: string,
  recordId: string,
): Effect.Effect<RecordVersion[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = listRecordVersionsRows(
      yield* sql`
      SELECT header_signed_bytes, header_signatures, content_canonical_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND record_id = ${recordId}
       ORDER BY signed_off_at, version_id
    `,
    );
    return rows.map((r) => ({
      header: fromSignedBytes<RecordVersionHeader>(r.header_signed_bytes, r.header_signatures, "record-version"),
      content: fromCanonicalBytes<RecordContent>(r.content_canonical_bytes),
    }));
  });

/**
 * When to sign a version at `at`: always later than the version it replaces, so that whoever misses a version in between
 * can still order the others.
 */
export const signingTime = (at: string, previous: UnsignedRecordVersion | null | undefined) => {
  const last = previous ? Date.parse(previous.header.body.signedOffAt) : 0;
  return last < Date.parse(at) ? at : new Date(last + 1).toISOString();
};

/**
 * The head of each record's version chain: the version no other version names as its previous one.
 * Corrections and encounter updates always extend the current head, so each record has one.
 */
export const chainHeads = <V extends UnsignedRecordVersion>(versions: readonly V[]): V[] => {
  const superseded = new Set<string>();
  for (const v of versions) {
    const prev = v.header.body.previousVersionId;
    if (prev !== null) superseded.add(`${v.header.body.recordId}\u0000${prev}`);
  }
  return versions.filter((v) => !superseded.has(`${v.header.body.recordId}\u0000${v.header.body.versionId}`));
};
