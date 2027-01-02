import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { type Query, query } from "./query";
import { DbTimestamp, isoOrNull, rowsOf } from "./rows";

type Q<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

/** A signed result or imaging version not yet in the patient's feed. */
export interface UnreleasedVersion {
  readonly versionId: string;
  readonly recordId: string;
  readonly subject: string;
  /** When it goes out by itself, or `null` while a physician holds it. */
  readonly releaseAt: string | null;
  /** The laboratory order the result is for, or the report it interprets is for. */
  readonly orderId: string | null;
  /** The record of the report it interprets. */
  readonly interpretsRecord: string | null;
}

export const insertUnreleased = (organizationId: string, holds: readonly UnreleasedVersion[]): Q<void> =>
  Effect.gen(function* () {
    if (holds.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const values = holds.map(
      (h) => sql`(${organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.releaseAt}::timestamptz,
                 ${h.orderId}, ${h.interpretsRecord})`,
    );
    yield* sql`
      INSERT INTO unreleased_versions (organization_id, version_id, record_id, subject, release_at, order_id, interprets_record)
      VALUES ${sql.csv(values)}`;
  });

const listUnreleasedRows = rowsOf({
  versionId: Schema.String,
  recordId: Schema.String,
  subject: Schema.String,
  releaseAt: Schema.NullOr(DbTimestamp),
  orderId: Schema.NullOr(Schema.String),
  interpretsRecord: Schema.NullOr(Schema.String),
});

/**
 * Unreleased versions, in release order: one record's, or a patient's (optionally only those due by `dueBy`). Callers
 * hold the organization transaction, which serializes every change to them.
 */
export const listUnreleased = (
  organizationId: string,
  where: { readonly subject: string; readonly dueBy?: string } | { readonly recordId: string },
): Query<UnreleasedVersion[]> =>
  query(
    (sql) =>
      sql`
        SELECT h.version_id AS "versionId", h.record_id AS "recordId", h.subject, h.release_at AS "releaseAt",
               h.order_id AS "orderId", h.interprets_record AS "interpretsRecord"
          FROM unreleased_versions h
         WHERE h.organization_id = ${organizationId}
           ${"recordId" in where ? sql`AND h.record_id = ${where.recordId}` : sql`AND h.subject = ${where.subject}`}
           ${"dueBy" in where && where.dueBy !== undefined ? sql`AND h.release_at <= ${where.dueBy}::timestamptz` : sql``}
         ORDER BY h.release_at, h.seq
      `,
    (rows) => listUnreleasedRows(rows).map((r): UnreleasedVersion => ({ ...r, releaseAt: isoOrNull(r.releaseAt) })),
  );

/**
 * Drops unreleased versions for good (a retracted version must never reach the patient). `through` drops a
 * version and every earlier unreleased version of its record, so a later release never revives a version
 * the clinic has since retracted or superseded with one in error.
 */
export const deleteUnreleased = (
  organizationId: string,
  where: { readonly versionIds: readonly string[] } | { readonly recordId: string } | { readonly through: string },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      "recordId" in where
        ? sql`DELETE FROM unreleased_versions WHERE organization_id = ${organizationId} AND record_id = ${where.recordId}`
        : "through" in where
          ? sql`DELETE FROM unreleased_versions h USING unreleased_versions r
                 WHERE r.organization_id = ${organizationId} AND r.version_id = ${where.through}
                   AND h.organization_id = r.organization_id AND h.record_id = r.record_id AND h.seq <= r.seq`
          : sql`DELETE FROM unreleased_versions
                 WHERE organization_id = ${organizationId} AND version_id = ANY(${[...where.versionIds]}::text[])`,
    ),
  );
