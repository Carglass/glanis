import { ClinicianId, RecordId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { query } from "./query";
import { DbTimestamp, iso, isoOrNull, rowsOf } from "./rows";

const holdRows = rowsOf({
  id: Schema.String,
  subject: Subject,
  orderId: Schema.NullOr(Schema.String),
  recordId: Schema.NullOr(RecordId),
  reason: Schema.String,
  setBy: ClinicianId,
  setAt: DbTimestamp,
  liftedAt: Schema.NullOr(DbTimestamp),
});
const toHold = (r: ReturnType<typeof holdRows>[number]) => ({
  ...r,
  setAt: iso(r.setAt),
  liftedAt: isoOrNull(r.liftedAt),
});
/** A physician's decision to keep results from a patient. It names an order, a record, or neither for all new results. */
export type ResultHoldRow = ReturnType<typeof toHold>;

const select = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe(
        `SELECT id, subject, order_id AS "orderId", record_id AS "recordId", reason, set_by AS "setBy",
                set_at AS "setAt", lifted_at AS "liftedAt"
           FROM result_holds WHERE organization_id = $1 AND ${where}`,
        params,
      ),
    (rows) => holdRows(rows).map(toHold),
  );

/** The holds in force for a patient, oldest first. */
export const listResultHolds = (organizationId: string, subject: string) =>
  select("subject = $2 AND lifted_at IS NULL ORDER BY seq", [organizationId, subject]);

export const getResultHold = (organizationId: string, id: string) =>
  Effect.map(select("id = $2", [organizationId, id]), (rows) => rows[0]);

export const insertResultHold = (organizationId: string, h: Omit<ResultHoldRow, "liftedAt">) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO result_holds (organization_id, id, subject, order_id, record_id, reason, set_by, set_at)
      VALUES (${organizationId}, ${h.id}, ${h.subject}, ${h.orderId}, ${h.recordId}, ${h.reason}, ${h.setBy},
              ${h.setAt}::timestamptz)`),
  );

export const endResultHold = (organizationId: string, id: string, by: string, at: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE result_holds SET lifted_by = ${by}, lifted_at = ${at}::timestamptz
       WHERE organization_id = ${organizationId} AND id = ${id} AND lifted_at IS NULL`),
  );
