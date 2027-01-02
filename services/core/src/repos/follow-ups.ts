import { ContactAttemptInput, FollowUpKind } from "@glanis/api-contract";
import { ClinicianId, RecordId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { query } from "./query";
import { DbTimestamp, iso, isoOrNull, rowsOf } from "./rows";

const followUpRows = rowsOf({
  id: Schema.String,
  kind: FollowUpKind,
  subject: Subject,
  recordId: RecordId,
  noteRecordId: Schema.NullOr(RecordId),
  ownerId: ClinicianId,
  instructions: Schema.NullOr(Schema.String),
  dueOn: Schema.NullOr(Schema.String),
  openedBy: Schema.NullOr(ClinicianId),
  openedAt: DbTimestamp,
  closedBy: Schema.NullOr(ClinicianId),
  closedAt: Schema.NullOr(DbTimestamp),
  closingNote: Schema.NullOr(Schema.String),
});
const toFollowUp = (r: ReturnType<typeof followUpRows>[number]) => ({
  ...r,
  openedAt: iso(r.openedAt),
  closedAt: isoOrNull(r.closedAt),
});
export type FollowUpRow = ReturnType<typeof toFollowUp>;

/** Leaves out what is about a result or note that was filed on the wrong patient. */
const select = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe(
        `SELECT f.id, f.kind, f.subject, f.record_id AS "recordId", f.note_record_id AS "noteRecordId",
                f.owner_id AS "ownerId", f.instructions, f.due_on::text AS "dueOn", f.opened_by AS "openedBy",
                f.opened_at AS "openedAt", f.closed_by AS "closedBy", f.closed_at AS "closedAt",
                f.closing_note AS "closingNote"
           FROM follow_ups f
          WHERE f.organization_id = $1 AND ${where}
            AND NOT EXISTS (SELECT 1 FROM record_status_assertions a
                             WHERE a.organization_id = f.organization_id AND a.status = 'retracted-wrong-patient'
                               AND a.record_id IN (f.record_id, f.note_record_id))
          ORDER BY f.due_on NULLS LAST, f.seq`,
        params,
      ),
    (rows) => followUpRows(rows).map(toFollowUp),
  );

export const listFollowUps = (organizationId: string, subject: string) =>
  select("f.subject = $2", [organizationId, subject]);

/** The clinic's open ones: what is due soonest, then the oldest. */
export const listOpenFollowUps = (organizationId: string) => select("f.closed_at IS NULL", [organizationId]);

/** Those about this result or this note. */
export const listOpenRecordFollowUps = (organizationId: string, recordId: string) =>
  select("$2 IN (f.record_id, f.note_record_id) AND f.closed_at IS NULL", [organizationId, recordId]);

export const getFollowUp = (organizationId: string, id: string) =>
  Effect.map(select("f.id = $2", [organizationId, id]), (rows) => rows[0]);

export const insertFollowUp = (organizationId: string, f: Omit<FollowUpRow, "closedBy" | "closedAt" | "closingNote">) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO follow_ups (organization_id, id, kind, subject, record_id, note_record_id, owner_id, instructions,
                              due_on, opened_by, opened_at)
      VALUES (${organizationId}, ${f.id}, ${f.kind}, ${f.subject}, ${f.recordId}, ${f.noteRecordId}, ${f.ownerId},
              ${f.instructions}, ${f.dueOn}::date, ${f.openedBy}, ${f.openedAt}::timestamptz)`),
  );

export const endFollowUp = (
  organizationId: string,
  id: string,
  { by, at, note }: { readonly by: string | null; readonly at: string; readonly note: string | null },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE follow_ups SET closed_by = ${by}, closed_at = ${at}::timestamptz, closing_note = ${note}
       WHERE organization_id = ${organizationId} AND id = ${id} AND closed_at IS NULL`),
  );

const attemptRows = rowsOf({
  id: Schema.String,
  followUpId: Schema.String,
  method: ContactAttemptInput.fields.method,
  outcome: ContactAttemptInput.fields.outcome,
  note: Schema.NullOr(Schema.String),
  by: ClinicianId,
  at: DbTimestamp,
});
const toAttempt = (r: ReturnType<typeof attemptRows>[number]) => ({ ...r, at: iso(r.at) });
export type ContactAttemptRow = ReturnType<typeof toAttempt>;

const selectAttempts = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe(
        `SELECT id, follow_up_id AS "followUpId", method, outcome, note, made_by AS by, made_at AS at
           FROM contact_attempts WHERE organization_id = $1 AND ${where} ORDER BY seq`,
        params,
      ),
    (rows) => attemptRows(rows).map(toAttempt),
  );

export const listContactAttempts = (organizationId: string, followUpIds: readonly string[]) =>
  selectAttempts("follow_up_id = ANY($2::text[])", [organizationId, followUpIds]);

export const getContactAttempt = (organizationId: string, id: string) =>
  Effect.map(selectAttempts("id = $2", [organizationId, id]), (rows) => rows[0]);

export const insertContactAttempt = (organizationId: string, a: ContactAttemptRow) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO contact_attempts (organization_id, id, follow_up_id, method, outcome, note, made_by, made_at)
      VALUES (${organizationId}, ${a.id}, ${a.followUpId}, ${a.method}, ${a.outcome}, ${a.note}, ${a.by},
              ${a.at}::timestamptz)`),
  );
