import {
  LabOrderCancellationStatus,
  LabOrderDeliveryStatus,
  LabOrderDiagnosis,
  LabOrderFlag,
  LabOrderOutcome,
  LabOrderStatus,
} from "@glanis/api-contract";
import { ClinicianId, ClinicianLabel, Coding, OrganizationId, Subject, VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { LabOrderMessage } from "../services/lab-gateway";
import { query } from "./query";
import { DbTimestamp, iso, isoOrNull, json, rowsOf } from "./rows";

const orderRows = rowsOf({
  organizationId: OrganizationId,
  id: Schema.String,
  encounterId: Schema.String,
  subject: Subject,
  title: Schema.String,
  code: Coding,
  instructions: Schema.String,
  diagnoses: Schema.Array(LabOrderDiagnosis),
  labels: Schema.Array(ClinicianLabel),
  ownerId: ClinicianId,
  expectedBy: Schema.String,
  status: LabOrderStatus,
  draftedBy: ClinicianId,
  draftedAt: DbTimestamp,
  authorizedBy: Schema.NullOr(ClinicianId),
  authorizedAt: Schema.NullOr(DbTimestamp),
  message: Schema.NullOr(LabOrderMessage),
  cancelledBy: Schema.NullOr(ClinicianId),
  cancelledAt: Schema.NullOr(DbTimestamp),
  cancelReason: Schema.NullOr(Schema.String),
  destination: Schema.NullOr(Schema.String),
  deliveryStatus: Schema.NullOr(LabOrderDeliveryStatus),
  deliveryAttempts: Schema.Int,
  deliveryAt: Schema.NullOr(DbTimestamp),
  deliveryError: Schema.NullOr(Schema.String),
  cancellationStatus: Schema.NullOr(LabOrderCancellationStatus),
  cancellationAttempts: Schema.Int,
  cancellationAt: Schema.NullOr(DbTimestamp),
  cancellationError: Schema.NullOr(Schema.String),
  flag: Schema.NullOr(LabOrderFlag),
  flaggedAt: Schema.NullOr(DbTimestamp),
  requisitionIssuedAt: Schema.NullOr(DbTimestamp),
  reconciledBy: Schema.NullOr(ClinicianId),
  reconciledAt: Schema.NullOr(DbTimestamp),
  reconciliationOutcome: Schema.NullOr(LabOrderOutcome),
  reconciliationNote: Schema.NullOr(Schema.String),
  versionId: Schema.NullOr(VersionId),
});

const toOrder = (r: ReturnType<typeof orderRows>[number]) => ({
  ...r,
  draftedAt: iso(r.draftedAt),
  authorizedAt: isoOrNull(r.authorizedAt),
  cancelledAt: isoOrNull(r.cancelledAt),
  deliveryAt: isoOrNull(r.deliveryAt),
  cancellationAt: isoOrNull(r.cancellationAt),
  flaggedAt: isoOrNull(r.flaggedAt),
  requisitionIssuedAt: isoOrNull(r.requisitionIssuedAt),
  reconciledAt: isoOrNull(r.reconciledAt),
});
export type LabOrderRow = ReturnType<typeof toOrder>;

const select = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe(
        `SELECT organization_id AS "organizationId", id, encounter_id AS "encounterId", subject, title, code,
                instructions, diagnoses, labels, owner_id AS "ownerId", expected_by::text AS "expectedBy", status,
                drafted_by AS "draftedBy", drafted_at AS "draftedAt", authorized_by AS "authorizedBy",
                authorized_at AS "authorizedAt", message, cancelled_by AS "cancelledBy",
                cancelled_at AS "cancelledAt", cancel_reason AS "cancelReason", destination,
                delivery_status AS "deliveryStatus", delivery_attempts AS "deliveryAttempts",
                delivery_at AS "deliveryAt", delivery_error AS "deliveryError",
                cancellation_status AS "cancellationStatus", cancellation_attempts AS "cancellationAttempts",
                cancellation_at AS "cancellationAt", cancellation_error AS "cancellationError",
                flag, flagged_at AS "flaggedAt", requisition_issued_at AS "requisitionIssuedAt",
                reconciled_by AS "reconciledBy", reconciled_at AS "reconciledAt",
                reconciliation_outcome AS "reconciliationOutcome", reconciliation_note AS "reconciliationNote",
                version_id AS "versionId"
           FROM lab_orders WHERE organization_id = $1 AND ${where}`,
        params,
      ),
    (rows) => orderRows(rows).map(toOrder),
  );

/** Writers hold the organization transaction, which orders them, so the row needs no lock of its own. */
export const getLabOrder = (organizationId: string, id: string) =>
  Effect.map(select("id = $2", [organizationId, id]), (rows) => rows[0]);

export const listVisitLabOrders = (organizationId: string, encounterId: string) =>
  select("encounter_id = $2 ORDER BY drafted_at, id", [organizationId, encounterId]);

/**
 * Awaiting a result, flagged for a decision, or cancelled without the laboratory's acknowledgement. A flag on a
 * cancelled order needs no decision if no laboratory can have the order.
 */
export const listOutstandingLabOrders = (organizationId: string) =>
  select(
    `(status = 'placed' OR cancellation_status = 'pending'
      OR (flag IS NOT NULL AND reconciled_at IS NULL AND (status <> 'cancelled' OR delivery_status IS NOT NULL OR requisition_issued_at IS NOT NULL)))
     ORDER BY expected_by, drafted_at, id`,
    [organizationId],
  );

export const insertLabOrder = (o: LabOrderRow) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO lab_orders
        (organization_id, id, encounter_id, subject, title, code, instructions, diagnoses, labels, owner_id,
         expected_by, status, drafted_by, drafted_at)
      VALUES (${o.organizationId}, ${o.id}, ${o.encounterId}, ${o.subject}, ${o.title}, ${json(o.code)}::jsonb,
              ${o.instructions}, ${json(o.diagnoses)}::jsonb, ${json(o.labels)}::jsonb, ${o.ownerId},
              ${o.expectedBy}::date, ${o.status}, ${o.draftedBy}, ${o.draftedAt}::timestamptz)`),
  );

/** Writes every column that may change after drafting. What was ordered, for whom and why stays. */
export const updateLabOrder = (o: LabOrderRow) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE lab_orders
         SET status = ${o.status}, labels = ${json(o.labels)}::jsonb,
             authorized_by = ${o.authorizedBy}, authorized_at = ${o.authorizedAt}::timestamptz,
             message = ${o.message === null ? null : json(o.message)}::jsonb,
             cancelled_by = ${o.cancelledBy}, cancelled_at = ${o.cancelledAt}::timestamptz,
             cancel_reason = ${o.cancelReason}, destination = ${o.destination},
             delivery_status = ${o.deliveryStatus}, delivery_attempts = ${o.deliveryAttempts},
             delivery_at = ${o.deliveryAt}::timestamptz, delivery_error = ${o.deliveryError},
             cancellation_status = ${o.cancellationStatus}, cancellation_attempts = ${o.cancellationAttempts},
             cancellation_at = ${o.cancellationAt}::timestamptz, cancellation_error = ${o.cancellationError},
             flag = ${o.flag}, flagged_at = ${o.flaggedAt}::timestamptz,
             requisition_issued_at = ${o.requisitionIssuedAt}::timestamptz,
             reconciled_by = ${o.reconciledBy}, reconciled_at = ${o.reconciledAt}::timestamptz,
             reconciliation_outcome = ${o.reconciliationOutcome}, reconciliation_note = ${o.reconciliationNote},
             version_id = ${o.versionId}
       WHERE organization_id = ${o.organizationId} AND id = ${o.id}`),
  );

const idRows = rowsOf({ id: Schema.String });

// Settled: cancelled, with nothing the laboratory still has to acknowledge.
const UNSETTLED = "NOT (status = 'cancelled' AND cancellation_status IS DISTINCT FROM 'pending')";

// A new flag needs its own decision. The earlier one stays in the audit log.
const REOPEN = `reconciled_by = NULL, reconciled_at = NULL, reconciliation_outcome = NULL, reconciliation_note = NULL`;

/** Flags the unsettled orders of a cancelled visit. */
export const flagVisitLabOrders = (organizationId: string, encounterId: string, at: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql.unsafe(
        `UPDATE lab_orders SET flag = 'visit-cancelled', flagged_at = $3::timestamptz, ${REOPEN}
          WHERE organization_id = $1 AND encounter_id = $2 AND ${UNSETTLED} RETURNING id`,
        [organizationId, encounterId, at],
      ),
      (rows) => idRows(rows).map((r) => r.id),
    ),
  );

/**
 * Flags the unsettled orders that a retracted record leaves behind: the order's own signed record, or the note of
 * its visit. "Wrong patient" also marks settled orders and replaces any other flag, because it withholds the patient.
 * Nothing replaces "wrong patient", even once it was reconciled.
 */
export const flagRetractedLabOrders = (
  organizationId: string,
  recordId: string,
  reason: "entered-in-error" | "retracted-wrong-patient",
  at: string,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql.unsafe(
        `UPDATE lab_orders o SET flag = $3, flagged_at = $4::timestamptz, ${REOPEN}
          WHERE organization_id = $1
            AND (($3 = 'retracted-wrong-patient' AND flag IS DISTINCT FROM $3) 
              OR ((flag IS NULL OR (flag <> 'retracted-wrong-patient' AND reconciled_at IS NOT NULL)) AND ${UNSETTLED}))
            AND EXISTS (SELECT 1 FROM encounters e JOIN record_versions v ON v.organization_id = e.organization_id
                         WHERE e.organization_id = o.organization_id AND e.id = o.encounter_id AND v.record_id = $2
                           AND v.version_id IN (o.version_id, e.published_version_ids ->> 0))
        RETURNING id`,
        [organizationId, recordId, reason, at],
      ),
      (rows) => idRows(rows).map((r) => r.id),
    ),
  );
