import { type HeldReport, ReportHoldReason, type ReportSource } from "@glanis/api-contract";
import { Digest, OrganizationId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { DbTimestamp, iso, isoOrNull, json, rowsOf } from "./rows";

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

const subjectRows = rowsOf({ subject: Subject });

/** The patient whose record number, birth date and name all agree with the report's. */
export const matchPatient = (
  organizationId: string,
  p: { readonly mrn: string; readonly displayName: string; readonly birthDate: string },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT subject FROM patients
           WHERE organization_id = ${organizationId} AND mrn_norm = lower(${p.mrn.trim()})
             AND birth_date = ${p.birthDate}::date AND lower(display_name) = lower(${p.displayName.trim()})`,
      (rows) => subjectRows(rows)[0]?.subject,
    ),
  );

const deliveredRows = rowsOf({ id: Schema.String, reportHash: Digest, receivedAt: DbTimestamp });

/** Everything a source delivered under one laboratory's report id. Two laboratories may use the same id. */
export const listDeliveries = (
  organizationId: string,
  sourceId: string,
  authorOrganization: string,
  reportId: string,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT id, report_hash AS "reportHash", received_at AS "receivedAt" FROM external_reports
           WHERE organization_id = ${organizationId} AND source_id = ${sourceId}
             AND author_organization = ${authorOrganization} AND report_id = ${reportId}`,
      (rows) => deliveredRows(rows).map((r) => ({ ...r, receivedAt: iso(r.receivedAt) })),
    ),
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
    readonly versionId: string | null;
    readonly holdReasons: readonly ReportHoldReason[];
  },
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO external_reports
        (organization_id, id, source_id, report_id, author_organization, report_bytes, report_hash, received_at,
         version_id, hold_reasons)
      VALUES (${organizationId}, ${r.id}, ${r.sourceId}, ${r.reportId}, ${r.authorOrganization}, ${r.bytes},
              ${r.hash}, ${r.receivedAt}::timestamptz, ${r.versionId}, ${json(r.holdReasons)}::jsonb)`),
  );

const heldRows = rowsOf({
  id: Schema.String,
  sourceName: Schema.String,
  authorOrganization: Schema.String,
  reportId: Schema.String,
  receivedAt: DbTimestamp,
  reasons: Schema.Array(ReportHoldReason),
});

/** Held reports, oldest first, without their patient or clinical content. */
export const listHeldReports = (organizationId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT r.id, s.name AS "sourceName", r.author_organization AS "authorOrganization",
                 r.report_id AS "reportId", r.received_at AS "receivedAt", r.hold_reasons AS reasons
            FROM external_reports r
            JOIN report_sources s ON s.organization_id = r.organization_id AND s.id = r.source_id
           WHERE r.organization_id = ${organizationId} AND r.version_id IS NULL
           ORDER BY r.received_at, r.report_id, r.id`,
      (rows) => heldRows(rows).map((r): HeldReport => ({ ...r, receivedAt: iso(r.receivedAt) })),
    ),
  );
