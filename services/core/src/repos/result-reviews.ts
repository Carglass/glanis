import { ResultReviewReason } from "@glanis/api-contract";
import { ClinicianId, Digest, RecordId, Subject, VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { query } from "./query";
import { DbTimestamp, iso, isoOrNull, rowsOf } from "./rows";

const reviewRows = rowsOf({
  id: Schema.String,
  recordId: RecordId,
  versionId: VersionId,
  subject: Subject,
  orderId: Schema.String,
  reason: ResultReviewReason,
  openedAt: DbTimestamp,
  dueAt: Schema.NullOr(DbTimestamp),
  reviewedBy: Schema.NullOr(ClinicianId),
  reviewedAt: Schema.NullOr(DbTimestamp),
  requestHash: Schema.NullOr(Digest),
  current: Schema.Boolean,
});
const toReview = (r: ReturnType<typeof reviewRows>[number]) => ({
  ...r,
  openedAt: iso(r.openedAt),
  dueAt: isoOrNull(r.dueAt),
  reviewedAt: isoOrNull(r.reviewedAt),
});
/** `current`: no later review replaced it, and the version it is about was not retracted. */
export type ResultReviewRow = ReturnType<typeof toReview>;

const CURRENT = `(
  NOT EXISTS (SELECT 1 FROM result_reviews n
               WHERE n.organization_id = r.organization_id AND n.record_id = r.record_id AND n.seq > r.seq)
  AND NOT EXISTS (SELECT 1 FROM record_status_assertions a
                   WHERE a.organization_id = r.organization_id AND a.record_id = r.record_id
                     AND (a.status = 'retracted-wrong-patient' OR a.version_id = r.version_id)))`;

const select = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe(
        `SELECT r.id, r.record_id AS "recordId", r.version_id AS "versionId", r.subject, r.order_id AS "orderId",
                r.reason, r.opened_at AS "openedAt", r.due_at AS "dueAt", r.reviewed_by AS "reviewedBy",
                r.reviewed_at AS "reviewedAt", r.request_hash AS "requestHash", ${CURRENT} AS current
           FROM result_reviews r WHERE r.organization_id = $1 AND ${where}`,
        params,
      ),
    (rows) => reviewRows(rows).map(toReview),
  );

/** Every review of a patient's results, oldest first. */
export const listResultReviews = (organizationId: string, subject: string) =>
  select("r.subject = $2 ORDER BY r.seq", [organizationId, subject]);

/** The clinic's open reviews: what is due soonest, then the oldest. */
export const listOpenReviews = (organizationId: string) =>
  select(`r.reviewed_by IS NULL AND ${CURRENT} ORDER BY r.due_at NULLS LAST, r.seq`, [organizationId]);

export const listOpenOrderReviews = (organizationId: string, orderId: string) =>
  select(`r.order_id = $2 AND r.reviewed_by IS NULL AND ${CURRENT} ORDER BY r.seq`, [organizationId, orderId]);

export const getResultReview = (organizationId: string, id: string) =>
  Effect.map(select("r.id = $2", [organizationId, id]), (rows) => rows[0]);

export const getLatestReview = (organizationId: string, recordId: string) =>
  Effect.map(select("r.record_id = $2 ORDER BY r.seq DESC LIMIT 1", [organizationId, recordId]), (rows) => rows[0]);

export const insertResultReview = (
  organizationId: string,
  r: Omit<ResultReviewRow, "reviewedBy" | "reviewedAt" | "requestHash" | "current">,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO result_reviews
        (organization_id, id, record_id, version_id, subject, order_id, reason, opened_at, due_at)
      VALUES (${organizationId}, ${r.id}, ${r.recordId}, ${r.versionId}, ${r.subject}, ${r.orderId}, ${r.reason},
              ${r.openedAt}::timestamptz, ${r.dueAt}::timestamptz)`),
  );

export const closeResultReview = (organizationId: string, id: string, by: string, at: string, requestHash: Digest) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE result_reviews SET reviewed_by = ${by}, reviewed_at = ${at}::timestamptz, request_hash = ${requestHash}
       WHERE organization_id = ${organizationId} AND id = ${id} AND reviewed_by IS NULL`),
  );
