import { type ExternalReport, ReportHoldReason, type ReportSource, ReportStatus } from "@glanis/api-contract";
import { Digest, OrganizationId, RecordId, Subject, VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { DbTimestamp, fromCanonicalBytes, iso, isoOrNull, json, rowsOf } from "./rows";

const sourceRows = rowsOf({
  id: Schema.String,
  name: Schema.String,
  authors: Schema.Array(Schema.String),
  revokedAt: Schema.NullOr(DbTimestamp),
});
const toSource = (r: ReturnType<typeof sourceRows>[number]): ReportSource => ({
  ...r,
  revokedAt: isoOrNull(r.revokedAt),
});

export const insertReportSource = (
  organizationId: string,
  s: Pick<ReportSource, "id" | "name" | "authors"> & { readonly tokenHash: string; readonly createdAt: string },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO report_sources (organization_id, id, name, authors, token_hash, created_at)
      VALUES (${organizationId}, ${s.id}, ${s.name}, ${json(s.authors)}::jsonb, ${s.tokenHash},
              ${s.createdAt}::timestamptz)`),
  );

export const listReportSources = (organizationId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, name, authors, revoked_at AS "revokedAt" FROM report_sources
           WHERE organization_id = ${organizationId} ORDER BY created_at, id`,
      (rows) => sourceRows(rows).map(toSource),
    ),
  );

/** One source, locked against revocation until the caller's transaction ends. */
export const lockReportSource = (organizationId: string, id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, name, authors, revoked_at AS "revokedAt" FROM report_sources
           WHERE organization_id = ${organizationId} AND id = ${id} FOR UPDATE`,
      (rows) => sourceRows(rows).map(toSource)[0],
    ),
  );

export const revokeReportSource = (organizationId: string, id: string, at: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`UPDATE report_sources SET revoked_at = ${at}::timestamptz
                       WHERE organization_id = ${organizationId} AND id = ${id}`),
  );

const principalRows = rowsOf({ id: Schema.String, organizationId: OrganizationId });

export const reportSourceByTokenHash = (tokenHash: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, organization_id AS "organizationId" FROM glanis_lookup_report_source(${tokenHash})`,
      (rows) => principalRows(rows)[0],
    ),
  );

const patientRows = rowsOf({ subject: Subject, displayName: Schema.String });

/** The patient with this record number and birth date. The caller compares the name. */
export const matchPatient = (organizationId: string, p: { readonly mrn: string; readonly birthDate: string }) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT subject, display_name AS "displayName" FROM patients
           WHERE organization_id = ${organizationId} AND mrn_norm = lower(${p.mrn.trim()})
             AND birth_date = ${p.birthDate}::date`,
      (rows) => patientRows(rows)[0],
    ),
  );

const reportRows = rowsOf({
  id: Schema.String,
  sourceId: Schema.String,
  sourceName: Schema.String,
  authorOrganization: Schema.String,
  reportId: Schema.String,
  reportHash: Digest,
  receivedAt: DbTimestamp,
  status: ReportStatus,
  reasons: Schema.Array(ReportHoldReason),
  orderId: Schema.NullOr(Schema.String),
  decision: Schema.NullOr(Schema.Literals(["attached", "rejected", "withdrawn"])),
  versionId: Schema.NullOr(VersionId),
  recordId: Schema.NullOr(RecordId),
});
const toReport = ({ decision, ...r }: ReturnType<typeof reportRows>[number]) => ({
  ...r,
  receivedAt: iso(r.receivedAt),
  held: decision === "withdrawn" || (decision === null && r.versionId === null),
  reasons: decision === "withdrawn" ? [...r.reasons, "filing-withdrawn" as const] : r.reasons,
});
/** A received report as it stands now. `orderId` is the order it is filed for or else the one it names. */
export type ReportRow = ReturnType<typeof toReport>;

const selectReports = (where: string, params: readonly unknown[]) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql.unsafe(
        `SELECT r.id, r.source_id AS "sourceId", s.name AS "sourceName", r.author_organization AS "authorOrganization",
                r.report_id AS "reportId", r.report_hash AS "reportHash", r.received_at AS "receivedAt",
                r.report_status AS status, r.hold_reasons AS reasons, d.decision,
                COALESCE(d.order_id, r.order_id) AS "orderId", v.version_id AS "versionId", v.record_id AS "recordId"
           FROM external_reports r
           JOIN report_sources s ON s.organization_id = r.organization_id AND s.id = r.source_id
           LEFT JOIN LATERAL (
             SELECT decision, order_id, version_id FROM report_decisions
              WHERE organization_id = r.organization_id AND report_id = r.id ORDER BY seq DESC LIMIT 1) d ON true
           LEFT JOIN record_versions v ON v.organization_id = r.organization_id
                AND v.version_id = CASE WHEN d.decision IS NULL THEN r.version_id ELSE d.version_id END
          WHERE r.organization_id = $1 AND ${where}
          ORDER BY r.received_at, r.report_id, r.id`,
        params,
      ),
      (rows) => reportRows(rows).map(toReport),
    ),
  );

/** Everything a source delivered under one laboratory's report id. Two laboratories may use the same id. */
export const listDeliveries = (
  organizationId: string,
  sourceId: string,
  authorOrganization: string,
  reportId: string,
) =>
  selectReports("r.source_id = $2 AND r.author_organization = $3 AND r.report_id = $4", [
    organizationId,
    sourceId,
    authorOrganization,
    reportId,
  ]);

/** Held reports, oldest first. */
export const listHeldReports = (organizationId: string) =>
  selectReports("((r.version_id IS NULL AND d.decision IS NULL) OR d.decision = 'withdrawn')", [organizationId]);

export const getReport = (organizationId: string, id: string) =>
  Effect.map(selectReports("r.id = $2", [organizationId, id]), (rows) => rows[0]);

/** The report that is filed as this version. */
export const getReportFiledAs = (organizationId: string, versionId: string) =>
  Effect.map(selectReports("v.version_id = $2", [organizationId, versionId]), (rows) => rows[0]);

/** The records filed for one order, whether or not they still stand. */
export const listOrderRecords = (organizationId: string, orderId: string) =>
  Effect.map(
    selectReports("COALESCE(d.order_id, r.order_id) = $2 AND v.version_id IS NOT NULL", [organizationId, orderId]),
    (rows) => rows.flatMap((r) => r.recordId ?? []),
  );

const bytesRows = rowsOf({ bytes: Schema.Uint8Array });

/** The report exactly as received. */
export const getReportContent = (organizationId: string, id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT report_bytes AS bytes FROM external_reports WHERE organization_id = ${organizationId} AND id = ${id}`,
      (rows) => bytesRows(rows).map((r) => fromCanonicalBytes<ExternalReport>(r.bytes))[0],
    ),
  );

export const insertReportDecision = (
  organizationId: string,
  d: {
    readonly reportId: string;
    readonly decision: "attached" | "rejected" | "withdrawn";
    readonly orderId?: string;
    readonly versionId?: string;
    readonly by: string;
    readonly at: string;
    readonly note?: string;
  },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO report_decisions
        (organization_id, report_id, decision, order_id, version_id, decided_by, decided_at, note)
      VALUES (${organizationId}, ${d.reportId}, ${d.decision}, ${d.orderId ?? null}, ${d.versionId ?? null}, ${d.by},
              ${d.at}::timestamptz, ${d.note ?? null})`),
  );

export const insertExternalReport = (
  organizationId: string,
  r: {
    readonly id: string;
    readonly sourceId: string;
    readonly reportId: string;
    readonly authorOrganization: string;
    readonly bytes: Uint8Array;
    readonly hash: string;
    readonly receivedAt: string;
    readonly status: ReportStatus;
    readonly orderId: string | null;
    readonly versionId: string | null;
    readonly holdReasons: readonly ReportHoldReason[];
  },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO external_reports
        (organization_id, id, source_id, report_id, author_organization, report_bytes, report_hash, received_at,
         report_status, order_id, version_id, hold_reasons)
      VALUES (${organizationId}, ${r.id}, ${r.sourceId}, ${r.reportId}, ${r.authorOrganization}, ${r.bytes},
              ${r.hash}, ${r.receivedAt}::timestamptz, ${r.status}, ${r.orderId}, ${r.versionId},
              ${json(r.holdReasons)}::jsonb)`),
  );
