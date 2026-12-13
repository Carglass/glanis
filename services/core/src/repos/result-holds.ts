import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

type Q<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

/** A signed result version not yet in the patient's feed. */
export interface ResultHold {
  readonly versionId: string;
  readonly recordId: string;
  readonly subject: string;
  readonly releaseAt: string;
}

const iso = (v: Date | string) => new Date(v).toISOString();

export const insertResultHolds = (organizationId: string, holds: readonly ResultHold[]): Q<void> =>
  Effect.gen(function* () {
    if (holds.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const values = holds.map(
      (h) => sql`(${organizationId}, ${h.versionId}, ${h.recordId}, ${h.subject}, ${h.releaseAt}::timestamptz)`,
    );
    yield* sql`
      INSERT INTO result_holds (organization_id, version_id, record_id, subject, release_at)
      VALUES ${sql.csv(values)}`;
  });

/**
 * Holds, in release order: one record's, or a patient's (optionally only those due by `dueBy`, or still
 * pending at `pendingAt`). Callers hold the organization transaction, which serializes every hold change.
 */
export const listResultHolds = (
  organizationId: string,
  where:
    | { readonly subject: string; readonly dueBy?: string; readonly pendingAt?: string }
    | { readonly recordId: string },
): Q<ResultHold[]> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ versionId: string; recordId: string; subject: string; releaseAt: Date | string }>`
        SELECT h.version_id AS "versionId", h.record_id AS "recordId", h.subject, h.release_at AS "releaseAt"
          FROM result_holds h
         WHERE h.organization_id = ${organizationId}
           ${"recordId" in where ? sql`AND h.record_id = ${where.recordId}` : sql`AND h.subject = ${where.subject}`}
           ${"dueBy" in where && where.dueBy !== undefined ? sql`AND h.release_at <= ${where.dueBy}::timestamptz` : sql``}
           ${"pendingAt" in where && where.pendingAt !== undefined ? sql`AND h.release_at > ${where.pendingAt}::timestamptz` : sql``}
         ORDER BY h.release_at, h.seq
      `,
      (rows) => rows.map((r): ResultHold => ({ ...r, releaseAt: iso(r.releaseAt) })),
    ),
  );

/**
 * Ends holds without releasing them (a retracted version must never reach the patient). `through` ends a
 * version's hold and every earlier held version of its record, so a later release never revives a version
 * the clinic has since retracted or superseded with one in error.
 */
export const deleteResultHolds = (
  organizationId: string,
  where: { readonly versionIds: readonly string[] } | { readonly recordId: string } | { readonly through: string },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      "recordId" in where
        ? sql`DELETE FROM result_holds WHERE organization_id = ${organizationId} AND record_id = ${where.recordId}`
        : "through" in where
          ? sql`DELETE FROM result_holds h USING result_holds r
                 WHERE r.organization_id = ${organizationId} AND r.version_id = ${where.through}
                   AND h.organization_id = r.organization_id AND h.record_id = r.record_id AND h.seq <= r.seq`
          : sql`DELETE FROM result_holds
                 WHERE organization_id = ${organizationId} AND version_id = ANY(${[...where.versionIds]}::text[])`,
    ),
  );
