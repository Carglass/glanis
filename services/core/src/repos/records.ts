import {
  type CategoryId,
  type ClinicianId,
  type ClinicianLabel,
  canonicalBytes,
  type OrganizationId,
  parseSignedBytesBody,
  type RecordContent,
  type RecordId,
  type RecordVersion,
  type RecordVersionHeader,
  type Subject,
  signingInput,
  type VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import { chunks, fromCanonicalBytes, fromSignedBytes, iso, json, toUint8Array } from "./rows";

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

export const listDrafts = (organizationId: string, subject: string): Query<Draft[]> =>
  query(
    (sql) => sql<{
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
    `,
    (rows) => rows.map(toDraft),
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
  versions: readonly {
    readonly version: RecordVersion;
    readonly headerSignedBytes?: Uint8Array;
    readonly contentCanonicalBytes?: Uint8Array;
  }[],
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (versions.length === 0) return;
    if (versions.length === 1) {
      yield* insertVersion((versions[0] as (typeof versions)[number]).version);
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const values = versions.map(({ version, headerSignedBytes, contentCanonicalBytes }) => {
      const h = version.header.body;
      return sql`(
        ${h.organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.category},
        ${headerSignedBytes ?? signingInput(h)}, ${json(version.header.signatures)}::jsonb,
        ${contentCanonicalBytes ?? canonicalBytes(version.content)}, ${h.signedOffAt}::timestamptz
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

/** Returns record versions reconstructed from exact stored canonical BYTEA bytes, leaving their signatures in the database. */
export const listVersions = (organizationId: string, subject: string): Query<UnsignedRecordVersion[]> =>
  query(
    (sql) => sql<{ header_signed_bytes: Uint8Array; content_canonical_bytes: Uint8Array }>`
      SELECT header_signed_bytes, content_canonical_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       ORDER BY signed_off_at DESC
    `,
    (rows) =>
      rows.map((r) => ({
        header: {
          body: parseSignedBytesBody<RecordVersionHeader>(toUint8Array(r.header_signed_bytes), "record-version"),
        },
        content: fromCanonicalBytes<RecordContent>(r.content_canonical_bytes),
      })),
  );

/** Headers of the named versions of one patient. Unknown versions and another patient's are absent. */
export const listVersionHeaders = (
  organizationId: string,
  subject: string,
  versionIds: readonly VersionId[],
): Query<Pick<UnsignedRecordVersion, "header">[]> =>
  query(
    (sql) => sql<{ header_signed_bytes: Uint8Array }>`
      SELECT header_signed_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND subject = ${subject} AND version_id = ANY(${versionIds}::text[])
    `,
    (rows) =>
      rows.map((r) => ({
        header: {
          body: parseSignedBytesBody<RecordVersionHeader>(toUint8Array(r.header_signed_bytes), "record-version"),
        },
      })),
  );

/** Returns record versions with their exact stored signed & canonical bytes. */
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

/** Every stored version of one record, reconstructed from exact stored bytes. */
export const listRecordVersions = (
  organizationId: string,
  recordId: string,
): Effect.Effect<RecordVersion[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      header_signed_bytes: Uint8Array;
      header_signatures: RecordVersion["header"]["signatures"];
      content_canonical_bytes: Uint8Array;
    }>`
      SELECT header_signed_bytes, header_signatures, content_canonical_bytes
        FROM record_versions
       WHERE organization_id = ${organizationId} AND record_id = ${recordId}
       ORDER BY signed_off_at, version_id
    `;
    return rows.map((r) => ({
      header: fromSignedBytes<RecordVersionHeader>(r.header_signed_bytes, r.header_signatures, "record-version"),
      content: fromCanonicalBytes<RecordContent>(r.content_canonical_bytes),
    }));
  });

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
