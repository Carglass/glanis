import type {
  CheckInSource,
  DocumentationView,
  EncounterStatus,
  NoteTemplate,
  Phrase,
  RoomingInput,
  TemplateSection,
} from "@glanis/api-contract";
import {
  type ClinicianId,
  type OrganizationId,
  type RecordId,
  type Signature,
  type Signed,
  type StatusAssertion,
  type Subject,
  signingInput,
  type VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Patient } from "./patients";
import { type Query, query } from "./query";
import { fromSignedBytes, iso, isoOrNull, json } from "./rows";

export interface EncounterRow {
  readonly organizationId: OrganizationId;
  readonly id: string;
  readonly subject: Subject;
  readonly appointmentId: string | null;
  readonly clinicianId: ClinicianId | null;
  readonly visitType: string | null;
  readonly source: CheckInSource;
  readonly status: EncounterStatus;
  readonly revision: number;
  readonly rooming: RoomingInput;
  readonly documentation: DocumentationView & { readonly carePlanSourceVersionIds?: readonly VersionId[] };
  readonly arrivedAt: string;
  readonly roomedAt: string | null;
  readonly startedAt: string | null;
  readonly signedAt: string | null;
  readonly signedBy: ClinicianId | null;
  readonly signedByRole: string | null;
  readonly cancelledAt: string | null;
  readonly cancelledBy: ClinicianId | null;
  readonly cancelReason: string | null;
  readonly publishedVersionIds: readonly VersionId[];
  readonly updatedAt: string;
}

const COLUMNS = `
  e.organization_id AS "organizationId", e.id, e.subject, e.appointment_id AS "appointmentId",
  e.clinician_id AS "clinicianId", e.visit_type AS "visitType", e.source, e.status, e.revision,
  e.rooming, e.documentation, e.arrived_at AS "arrivedAt", e.roomed_at AS "roomedAt",
  e.started_at AS "startedAt", e.signed_at AS "signedAt", e.signed_by AS "signedBy",
  e.signed_by_role AS "signedByRole", e.cancelled_at AS "cancelledAt", e.cancelled_by AS "cancelledBy",
  e.cancel_reason AS "cancelReason", e.published_version_ids AS "publishedVersionIds", e.updated_at AS "updatedAt"`;

type RawEncounter = Omit<
  EncounterRow,
  "arrivedAt" | "roomedAt" | "startedAt" | "signedAt" | "cancelledAt" | "updatedAt" | "revision"
> & {
  revision: number | string;
  arrivedAt: unknown;
  roomedAt: unknown;
  startedAt: unknown;
  signedAt: unknown;
  cancelledAt: unknown;
  updatedAt: unknown;
};

const toEncounter = (r: RawEncounter): EncounterRow => ({
  ...r,
  revision: Number(r.revision),
  arrivedAt: iso(r.arrivedAt),
  roomedAt: isoOrNull(r.roomedAt),
  startedAt: isoOrNull(r.startedAt),
  signedAt: isoOrNull(r.signedAt),
  cancelledAt: isoOrNull(r.cancelledAt),
  updatedAt: iso(r.updatedAt),
});

/** Inserts a new encounter; false when one already exists for the same appointment. */
export const insertEncounter = (e: EncounterRow): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
      INSERT INTO encounters
        (organization_id, id, subject, appointment_id, clinician_id, visit_type, source, status, revision,
         rooming, documentation, arrived_at, published_version_ids, updated_at)
      VALUES
        (${e.organizationId}, ${e.id}, ${e.subject}, ${e.appointmentId}, ${e.clinicianId}, ${e.visitType},
         ${e.source}, ${e.status}, ${e.revision}, ${json(e.rooming)}::jsonb, ${json(e.documentation)}::jsonb,
         ${e.arrivedAt}::timestamptz, ${json(e.publishedVersionIds)}::jsonb, ${e.updatedAt}::timestamptz)
      ON CONFLICT (organization_id, appointment_id) WHERE appointment_id IS NOT NULL DO NOTHING
      RETURNING id
    `,
      (rows) => rows.length === 1,
    ),
  );

export const getEncounter = (
  organizationId: string,
  id: string,
  opts: { readonly lock?: boolean } = {},
): Effect.Effect<EncounterRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawEncounter>(
      `SELECT ${COLUMNS} FROM encounters e WHERE e.organization_id = $1 AND e.id = $2${opts.lock ? " FOR UPDATE" : ""}`,
      [organizationId, id],
    );
    return rows[0] ? toEncounter(rows[0]) : undefined;
  });

export const getEncounterByAppointment = (
  organizationId: string,
  appointmentId: string,
): Effect.Effect<EncounterRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawEncounter>(
      `SELECT ${COLUMNS} FROM encounters e WHERE e.organization_id = $1 AND e.appointment_id = $2`,
      [organizationId, appointmentId],
    );
    return rows[0] ? toEncounter(rows[0]) : undefined;
  });

/** Writes every mutable column. The database refuses changes to a signed or cancelled encounter. */
export const updateEncounter = (e: EncounterRow): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE encounters
         SET clinician_id = ${e.clinicianId}, status = ${e.status}, revision = ${e.revision},
             rooming = ${json(e.rooming)}::jsonb, documentation = ${json(e.documentation)}::jsonb,
             roomed_at = ${e.roomedAt}::timestamptz, started_at = ${e.startedAt}::timestamptz,
             signed_at = ${e.signedAt}::timestamptz, signed_by = ${e.signedBy}, signed_by_role = ${e.signedByRole},
             cancelled_at = ${e.cancelledAt}::timestamptz, cancelled_by = ${e.cancelledBy},
             cancel_reason = ${e.cancelReason}, published_version_ids = ${json(e.publishedVersionIds)}::jsonb,
             updated_at = ${e.updatedAt}::timestamptz
       WHERE organization_id = ${e.organizationId} AND id = ${e.id}
    `),
  );

export interface EncounterListRow {
  readonly encounter: EncounterRow;
  readonly patientName: string;
  readonly misfiled: boolean;
}

export interface EncounterSummaryRow {
  readonly organizationId: OrganizationId;
  readonly id: string;
  readonly subject: Subject;
  readonly appointmentId: string | null;
  readonly clinicianId: ClinicianId | null;
  readonly visitType: string | null;
  readonly status: EncounterStatus;
  readonly arrivedAt: string;
  readonly signedAt: string | null;
  readonly cancelledAt: string | null;
  readonly patientName: string;
  readonly misfiled: boolean;
}

// The first publication is always the signed visit note. Guard with status = 'signed' so
// open/cancelled encounters skip the correlated lookup altogether.
const misfiledNote = `(e.status = 'signed' AND EXISTS (
  SELECT 1 FROM record_versions v JOIN record_status_assertions s
    ON s.organization_id = v.organization_id AND s.record_id = v.record_id
  WHERE v.organization_id = e.organization_id AND v.version_id = (e.published_version_ids ->> 0)
    AND s.status = 'retracted-wrong-patient'
))`;

export const isMisfiled = (row: EncounterRow) =>
  Effect.gen(function* () {
    if (row.status !== "signed") return false;
    const sql = yield* SqlClient.SqlClient;
    const [result] = yield* sql.unsafe<{ misfiled: boolean }>(
      `SELECT ${misfiledNote} AS misfiled FROM encounters e WHERE e.organization_id = $1 AND e.id = $2`,
      [row.organizationId, row.id],
    );
    return Boolean(result?.misfiled);
  });

export interface EncounterViewRow {
  readonly encounter: EncounterRow;
  readonly patient: Pick<Patient, "subject" | "displayName" | "birthDate">;
  readonly misfiled: boolean;
}

/** One encounter with the patient and misfiled state its view needs, in one query. Takes no row lock. */
export const getEncounterForView = (
  organizationId: string,
  id: string,
): Effect.Effect<EncounterViewRow | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawEncounter & { patientName: string; birthDate: string; misfiled: boolean }>(
      `SELECT ${COLUMNS}, p.display_name AS "patientName", p.birth_date::text AS "birthDate",
              ${misfiledNote} AS misfiled
         FROM encounters e
         JOIN patients p ON p.organization_id = e.organization_id AND p.subject = e.subject
        WHERE e.organization_id = $1 AND e.id = $2`,
      [organizationId, id],
    );
    if (!rows[0]) return;
    const { patientName, birthDate, misfiled, ...raw } = rows[0];
    const encounter = toEncounter(raw);
    return { encounter, patient: { subject: encounter.subject, displayName: patientName, birthDate }, misfiled };
  });

const listWhere = (where: string, params: readonly unknown[], order: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawEncounter & { patientName: string; misfiled: boolean }>(
      `SELECT ${COLUMNS}, p.display_name AS "patientName", ${misfiledNote} AS misfiled
         FROM encounters e
         JOIN patients p ON p.organization_id = e.organization_id AND p.subject = e.subject
        WHERE ${where}
        ORDER BY ${order}`,
      params,
    );
    return rows.map(({ patientName, misfiled, ...r }) => ({ encounter: toEncounter(r), patientName, misfiled }));
  });

/** Open (unsigned, not cancelled) encounters, oldest first, without rooming/documentation JSONB payloads. */
export const listOpenEncounterSummaries = (
  organizationId: string,
): Effect.Effect<EncounterSummaryRow[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      organizationId: OrganizationId;
      id: string;
      subject: Subject;
      appointmentId: string | null;
      clinicianId: ClinicianId | null;
      visitType: string | null;
      status: EncounterStatus;
      arrivedAt: unknown;
      signedAt: unknown;
      cancelledAt: unknown;
      patientName: string;
    }>`
      SELECT e.organization_id AS "organizationId", e.id, e.subject, e.appointment_id AS "appointmentId",
             e.clinician_id AS "clinicianId", e.visit_type AS "visitType", e.status,
             e.arrived_at AS "arrivedAt", e.signed_at AS "signedAt", e.cancelled_at AS "cancelledAt",
             p.display_name AS "patientName"
        FROM encounters e
        JOIN patients p ON p.organization_id = e.organization_id AND p.subject = e.subject
       WHERE e.organization_id = ${organizationId} AND e.status IN ('arrived', 'roomed', 'in_progress')
       ORDER BY e.arrived_at ASC, e.id ASC
    `;
    return rows.map((r) => ({
      ...r,
      arrivedAt: iso(r.arrivedAt),
      signedAt: isoOrNull(r.signedAt),
      cancelledAt: isoOrNull(r.cancelledAt),
      misfiled: false,
    }));
  });

/** Patient encounter summaries, newest first, without loading rooming/documentation JSONB payloads. */
export const listPatientEncounterSummaries = (
  organizationId: string,
  subject: string,
): Effect.Effect<EncounterSummaryRow[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{
      organizationId: OrganizationId;
      id: string;
      subject: Subject;
      appointmentId: string | null;
      clinicianId: ClinicianId | null;
      visitType: string | null;
      status: EncounterStatus;
      arrivedAt: unknown;
      signedAt: unknown;
      cancelledAt: unknown;
      patientName: string;
      misfiled: boolean;
    }>(
      `SELECT e.organization_id AS "organizationId", e.id, e.subject, e.appointment_id AS "appointmentId",
              e.clinician_id AS "clinicianId", e.visit_type AS "visitType", e.status,
              e.arrived_at AS "arrivedAt", e.signed_at AS "signedAt", e.cancelled_at AS "cancelledAt",
              p.display_name AS "patientName", ${misfiledNote} AS misfiled
         FROM encounters e
         JOIN patients p ON p.organization_id = e.organization_id AND p.subject = e.subject
        WHERE e.organization_id = $1 AND e.subject = $2
        ORDER BY e.arrived_at DESC, e.id DESC`,
      [organizationId, subject],
    );
    return rows.map((r) => ({
      ...r,
      arrivedAt: iso(r.arrivedAt),
      signedAt: isoOrNull(r.signedAt),
      cancelledAt: isoOrNull(r.cancelledAt),
    }));
  });

/** Open (unsigned, not cancelled) encounters, oldest first. */
export const listOpenEncounters = (
  organizationId: string,
): Effect.Effect<EncounterListRow[], SqlError, SqlClient.SqlClient> =>
  listWhere(
    `e.organization_id = $1 AND e.status IN ('arrived', 'roomed', 'in_progress')`,
    [organizationId],
    "e.arrived_at ASC, e.id ASC",
  );

export const listPatientEncounters = (
  organizationId: string,
  subject: string,
): Effect.Effect<EncounterListRow[], SqlError, SqlClient.SqlClient> =>
  listWhere("e.organization_id = $1 AND e.subject = $2", [organizationId, subject], "e.arrived_at DESC, e.id DESC");

// ── Staff ───────────────────────────────────────────────────────────────

export interface StaffRow {
  readonly id: ClinicianId;
  readonly displayName: string;
  readonly role: string;
  readonly active: boolean;
}

/** Locks one staff row FOR SHARE until the transaction ends. */
export const lockStaff = (organizationId: string, id: string): Query<StaffRow | undefined> =>
  query(
    (sql) => sql<StaffRow>`
      SELECT id, display_name AS "displayName", role, active
        FROM clinicians
       WHERE organization_id = ${organizationId} AND id = ${id}
       FOR SHARE`,
    (rows) => rows[0],
  );

export const getStaff = (
  organizationId: string,
  ids: readonly string[],
): Effect.Effect<Map<string, StaffRow>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (ids.length === 0) return new Map();
    const sql = yield* SqlClient.SqlClient;
    const unique = [...new Set(ids)];
    const rows = yield* sql<StaffRow>`
      SELECT id, display_name AS "displayName", role, active
        FROM clinicians
       WHERE organization_id = ${organizationId} AND id = ANY(${unique}::text[])
    `;
    return new Map(rows.map((r) => [r.id, r]));
  });

// ── Addenda ─────────────────────────────────────────────────────────────

export interface AddendumRow {
  readonly organizationId: OrganizationId;
  readonly id: string;
  readonly encounterId: string;
  readonly subject: Subject;
  readonly authorId: ClinicianId;
  readonly authorRole: string;
  readonly text: string;
  readonly recordId: RecordId;
  readonly versionId: VersionId;
  readonly createdAt: string;
}

export const insertAddendum = (a: AddendumRow): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO encounter_addenda
        (organization_id, id, encounter_id, subject, author_id, author_role, text, record_id, version_id, created_at)
      VALUES
        (${a.organizationId}, ${a.id}, ${a.encounterId}, ${a.subject}, ${a.authorId}, ${a.authorRole}, ${a.text},
         ${a.recordId}, ${a.versionId}, ${a.createdAt}::timestamptz)
    `),
  );

export const listAddenda = (
  organizationId: string,
  filter: { encounterId: string } | { id: string },
): Effect.Effect<AddendumRow[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Omit<AddendumRow, "createdAt"> & { createdAt: unknown }>`
      SELECT organization_id AS "organizationId", id, encounter_id AS "encounterId", subject,
             author_id AS "authorId", author_role AS "authorRole", text, record_id AS "recordId",
             version_id AS "versionId", created_at AS "createdAt"
        FROM encounter_addenda a
       WHERE organization_id = ${organizationId}
         AND ${"id" in filter ? sql`id = ${filter.id}` : sql`encounter_id = ${filter.encounterId}`}
         AND NOT EXISTS (
           SELECT 1 FROM record_status_assertions s
            WHERE ${"encounterId" in filter}::boolean AND s.organization_id=a.organization_id AND s.record_id=a.record_id
              AND (s.status='retracted-wrong-patient' OR (s.status='entered-in-error' AND s.version_id=a.version_id))
         )
       ORDER BY created_at, id
    `;
    return rows.map((r) => ({ ...r, createdAt: iso(r.createdAt) }));
  });

// ── Record status assertions ────────────────────────────────────────────

export interface StatusAssertionRow {
  readonly id: string;
  readonly assertion: Signed<StatusAssertion>;
  readonly subject: Subject;
  readonly reason: string;
  readonly actorId: ClinicianId;
}

export const insertStatusAssertion = (r: StatusAssertionRow): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const b = r.assertion.body;
    return Effect.asVoid(sql`
      INSERT INTO record_status_assertions
        (organization_id, id, record_id, version_id, subject, status, signed_bytes, signatures, reason, actor_id, issued_at)
      VALUES
        (${b.organizationId}, ${r.id}, ${b.recordId}, ${b.status === "entered-in-error" ? b.versionId : null},
         ${r.subject}, ${b.status}, ${signingInput(b)}, ${json(r.assertion.signatures)}::jsonb, ${r.reason},
         ${r.actorId}, ${b.issuedAt}::timestamptz)
    `);
  });

export interface StoredStatusAssertion {
  readonly id: string;
  readonly assertion: Signed<StatusAssertion>;
  readonly signedBytes: Uint8Array;
  readonly reason: string;
}

const statusRows = (where: string, params: readonly unknown[]) =>
  query(
    (sql) =>
      sql.unsafe<{ id: string; signed_bytes: Uint8Array; signatures: Signature[]; reason: string }>(
        `SELECT id, signed_bytes, signatures, reason FROM record_status_assertions WHERE ${where} ORDER BY issued_at, id`,
        params,
      ),
    (rows) =>
      rows.map(
        (r): StoredStatusAssertion => ({
          id: r.id,
          assertion: fromSignedBytes<StatusAssertion>(r.signed_bytes, r.signatures, "status"),
          signedBytes: r.signed_bytes,
          reason: r.reason,
        }),
      ),
  );

export const listStatusAssertions = (organizationId: string, subject: string): Query<StoredStatusAssertion[]> =>
  statusRows("organization_id = $1 AND subject = $2", [organizationId, subject]);

export const listRecordStatusAssertions = (
  organizationId: string,
  recordId: string,
): Effect.Effect<StoredStatusAssertion[], SqlError, SqlClient.SqlClient> =>
  statusRows("organization_id = $1 AND record_id = $2", [organizationId, recordId]);

// ── Note templates ──────────────────────────────────────────────────────

interface RawTemplate {
  id: string;
  name: string;
  visitType: string | null;
  sections: TemplateSection[];
  phrases: Phrase[];
  updatedAt: unknown;
}

const toTemplate = (r: RawTemplate): NoteTemplate => ({
  id: r.id,
  name: r.name,
  visitType: r.visitType,
  sections: r.sections,
  phrases: r.phrases,
  builtin: false,
  updatedAt: iso(r.updatedAt),
});

const TEMPLATE_COLUMNS = `id, name, visit_type AS "visitType", sections, phrases, updated_at AS "updatedAt"`;

export const listTemplates = (organizationId: string): Effect.Effect<NoteTemplate[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawTemplate>(
      `SELECT ${TEMPLATE_COLUMNS} FROM note_templates WHERE organization_id = $1 ORDER BY name, id`,
      [organizationId],
    );
    return rows.map(toTemplate);
  });

export const getTemplate = (
  organizationId: string,
  id: string,
): Effect.Effect<NoteTemplate | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawTemplate>(
      `SELECT ${TEMPLATE_COLUMNS} FROM note_templates WHERE organization_id = $1 AND id = $2`,
      [organizationId, id],
    );
    return rows[0] ? toTemplate(rows[0]) : undefined;
  });

/** The visit type's own template, else the one stored under `fallbackId`. */
export const getTemplateForVisitType = (
  organizationId: string,
  visitType: string | null,
  fallbackId: string,
): Effect.Effect<NoteTemplate | undefined, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RawTemplate>(
      `SELECT ${TEMPLATE_COLUMNS} FROM note_templates
        WHERE organization_id = $1 AND (visit_type = $2 OR id = $3)
        ORDER BY (visit_type = $2) DESC NULLS LAST LIMIT 1`,
      [organizationId, visitType, fallbackId],
    );
    return rows[0] ? toTemplate(rows[0]) : undefined;
  });

/** Returns false when another template already claims the visit type. */
export const upsertTemplate = (t: {
  readonly organizationId: string;
  readonly id: string;
  readonly name: string;
  readonly visitType: string | null;
  readonly sections: readonly TemplateSection[];
  readonly phrases: readonly Phrase[];
  readonly updatedBy: string;
  readonly updatedAt: string;
}): Effect.Effect<boolean, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (t.visitType !== null) {
      const clash = yield* sql`
        SELECT 1 FROM note_templates
         WHERE organization_id = ${t.organizationId} AND visit_type = ${t.visitType} AND id <> ${t.id}
      `;
      if (clash.length > 0) return false;
    }
    yield* sql`
      INSERT INTO note_templates (organization_id, id, name, visit_type, sections, phrases, updated_by, updated_at)
      VALUES (${t.organizationId}, ${t.id}, ${t.name}, ${t.visitType}, ${json(t.sections)}::jsonb,
              ${json(t.phrases)}::jsonb, ${t.updatedBy}, ${t.updatedAt}::timestamptz)
      ON CONFLICT (organization_id, id) DO UPDATE
        SET name = EXCLUDED.name, visit_type = EXCLUDED.visit_type, sections = EXCLUDED.sections,
            phrases = EXCLUDED.phrases, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
    `;
    return true;
  });
