import {
  AppointmentStatus,
  AppointmentStatusEvent,
  AppointmentType,
  type AppointmentTypeInput,
  CheckInSource,
  EncounterStatus,
  type ScheduleTemplate,
  type ScheduleTemplateInput,
  type SchedulingSettings,
  type VisitProgress,
} from "@glanis/api-contract";
import { ClinicianId, Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { formatLocalTime, parseLocalTime } from "../services/scheduling-slots";
import type { StaffRow } from "./encounters";
import { misfiledNote, staffRows } from "./encounters";
import { type Query, query } from "./query";
import { DbBigint, DbTimestamp, iso, isoOrNull, rowsOf } from "./rows";

/**
 * Scheduling persistence. Every function runs inside an organization transaction or read
 * (`orgTransaction` / `orgRead` / `orgQuery`), so row-level security scopes it to that organization.
 */

type Q<A> = Effect.Effect<A, SqlError, SqlClient.SqlClient>;

const DEFAULT_SETTINGS: SchedulingSettings = {
  timeZone: "UTC",
  selfCheckInRequiresCode: false,
  selfCheckInOpensMinutesBefore: 60,
  selfCheckInClosesMinutesAfter: 30,
  patientCancelCutoffHours: 24,
  patientBookingHorizonDays: 60,
};

const getSettingsRows = rowsOf({
  timeZone: Schema.String,
  requiresCode: Schema.Boolean,
  opens: Schema.Int,
  closes: Schema.Int,
  cutoff: Schema.Int,
  horizon: Schema.Int,
});

export const getSettings = (organizationId: string): Query<SchedulingSettings> =>
  query(
    (sql) => sql`
      SELECT time_zone AS "timeZone", self_check_in_requires_code AS "requiresCode",
             self_check_in_opens_minutes AS opens, self_check_in_closes_minutes AS closes,
             patient_cancel_cutoff_hours AS cutoff, patient_booking_horizon_days AS horizon
        FROM scheduling_settings WHERE organization_id = ${organizationId}`,
    (rows) => {
      const [row] = getSettingsRows(rows);
      if (!row) return DEFAULT_SETTINGS;
      return {
        timeZone: row.timeZone,
        selfCheckInRequiresCode: row.requiresCode,
        selfCheckInOpensMinutesBefore: row.opens,
        selfCheckInClosesMinutesAfter: row.closes,
        patientCancelCutoffHours: row.cutoff,
        patientBookingHorizonDays: row.horizon,
      };
    },
  );

export const putSettings = (organizationId: string, s: SchedulingSettings, at: string): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO scheduling_settings (organization_id, time_zone, self_check_in_requires_code,
        self_check_in_opens_minutes, self_check_in_closes_minutes, patient_cancel_cutoff_hours,
        patient_booking_horizon_days, updated_at)
      VALUES (${organizationId}, ${s.timeZone}, ${s.selfCheckInRequiresCode}, ${s.selfCheckInOpensMinutesBefore},
        ${s.selfCheckInClosesMinutesAfter}, ${s.patientCancelCutoffHours}, ${s.patientBookingHorizonDays}, ${at})
      ON CONFLICT (organization_id) DO UPDATE SET
        time_zone = EXCLUDED.time_zone,
        self_check_in_requires_code = EXCLUDED.self_check_in_requires_code,
        self_check_in_opens_minutes = EXCLUDED.self_check_in_opens_minutes,
        self_check_in_closes_minutes = EXCLUDED.self_check_in_closes_minutes,
        patient_cancel_cutoff_hours = EXCLUDED.patient_cancel_cutoff_hours,
        patient_booking_horizon_days = EXCLUDED.patient_booking_horizon_days,
        updated_at = EXCLUDED.updated_at`),
  );

export const listStaff = (organizationId: string): Query<StaffRow[]> =>
  query(
    (sql) =>
      sql`
        SELECT id, display_name AS "displayName", role, active
          FROM clinicians WHERE organization_id = ${organizationId} ORDER BY display_name, id`,
    (rows) => [...staffRows(rows)],
  );

const templateRows = rowsOf({
  id: Schema.String,
  clinicianId: ClinicianId,
  weekday: Schema.Int,
  startMinute: Schema.Int,
  endMinute: Schema.Int,
  slotMinutes: Schema.Int,
  effectiveFrom: Schema.String,
  effectiveTo: Schema.NullOr(Schema.String),
});

const templateRow = (r: ReturnType<typeof templateRows>[number]): ScheduleTemplate => ({
  id: r.id,
  clinicianId: r.clinicianId,
  weekday: r.weekday,
  startTime: formatLocalTime(r.startMinute),
  endTime: formatLocalTime(r.endMinute % 1440),
  slotMinutes: r.slotMinutes,
  effectiveFrom: r.effectiveFrom,
  effectiveTo: r.effectiveTo,
});

export const listTemplates = (organizationId: string, clinicianId?: string): Query<ScheduleTemplate[]> =>
  query(
    (sql) =>
      sql`
        SELECT id, clinician_id AS "clinicianId", weekday, start_minute AS "startMinute", end_minute AS "endMinute",
               slot_minutes AS "slotMinutes", effective_from::text AS "effectiveFrom", effective_to::text AS "effectiveTo"
          FROM schedule_templates
         WHERE organization_id = ${organizationId}
           ${clinicianId === undefined ? sql`` : sql`AND clinician_id = ${clinicianId}`}
         ORDER BY clinician_id, weekday, start_minute`,
    (rows) => templateRows(rows).map(templateRow),
  );

export const insertTemplate = (organizationId: string, id: string, t: ScheduleTemplateInput, at: string): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO schedule_templates (organization_id, id, clinician_id, weekday, start_minute, end_minute,
        slot_minutes, effective_from, effective_to, created_at)
      VALUES (${organizationId}, ${id}, ${t.clinicianId}, ${t.weekday}, ${parseLocalTime(t.startTime)},
        ${parseLocalTime(t.endTime) || 1440}, ${t.slotMinutes}, ${t.effectiveFrom}::date, ${t.effectiveTo}::date, ${at})`),
  );

export const updateTemplate = (organizationId: string, id: string, t: ScheduleTemplateInput): Q<boolean> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        UPDATE schedule_templates SET clinician_id = ${t.clinicianId}, weekday = ${t.weekday},
          start_minute = ${parseLocalTime(t.startTime)}, end_minute = ${parseLocalTime(t.endTime) || 1440},
          slot_minutes = ${t.slotMinutes}, effective_from = ${t.effectiveFrom}::date, effective_to = ${t.effectiveTo}::date
         WHERE organization_id = ${organizationId} AND id = ${id} RETURNING id`,
      (rows) => rows.length > 0,
    ),
  );

export const deleteTemplate = (organizationId: string, id: string): Q<boolean> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`DELETE FROM schedule_templates WHERE organization_id = ${organizationId} AND id = ${id} RETURNING id`,
      (rows) => rows.length > 0,
    ),
  );

const appointmentTypeRows = rowsOf(AppointmentType.fields);

const selectTypes = (sql: SqlClient.SqlClient, organizationId: string, id?: string) => sql`
  SELECT id, name, duration_minutes AS "durationMinutes", patient_bookable AS "patientBookable", active,
         note_template_id AS "noteTemplateId"
    FROM appointment_types
   WHERE organization_id = ${organizationId} ${id === undefined ? sql`` : sql`AND id = ${id}`}
   ORDER BY name_norm`;

export const listAppointmentTypes = (organizationId: string): Query<AppointmentType[]> =>
  query(
    (sql) => selectTypes(sql, organizationId),
    (rows) => [...appointmentTypeRows(rows)],
  );

export const appointmentTypeById = (organizationId: string, id: string): Q<AppointmentType | undefined> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(selectTypes(sql, organizationId, id), (rows) => appointmentTypeRows(rows)[0]),
  );

export const insertAppointmentType = (
  organizationId: string,
  id: string,
  t: AppointmentTypeInput,
  at: string,
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO appointment_types (organization_id, id, name, duration_minutes, patient_bookable, active,
        note_template_id, created_at)
      VALUES (${organizationId}, ${id}, ${t.name}, ${t.durationMinutes}, ${t.patientBookable}, ${t.active},
        ${t.noteTemplateId}, ${at})`),
  );

export const updateAppointmentType = (organizationId: string, id: string, t: AppointmentTypeInput): Q<boolean> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        UPDATE appointment_types SET name = ${t.name}, duration_minutes = ${t.durationMinutes},
          patient_bookable = ${t.patientBookable}, active = ${t.active}, note_template_id = ${t.noteTemplateId}
         WHERE organization_id = ${organizationId} AND id = ${id} RETURNING id`,
      (rows) => rows.length > 0,
    ),
  );

export interface AppointmentRow {
  readonly id: string;
  readonly subject: Subject;
  readonly patientName: string;
  readonly birthDate: string;
  readonly mrn: string;
  readonly clinicianId: ClinicianId;
  readonly clinicianName: string;
  readonly appointmentTypeId: string;
  readonly appointmentTypeName: string;
  readonly noteTemplateId: string | null;
  readonly start: string;
  readonly end: string;
  readonly status: AppointmentStatus;
  readonly walkIn: boolean;
  readonly bookedBy: "staff" | "patient";
  readonly reasonForVisit: string | null;
  readonly encounterId: string | null;
  readonly visit: VisitProgress | null;
  readonly checkedInAt: string | null;
  readonly checkInSource: CheckInSource | null;
  readonly cancelReason: string | null;
  readonly revision: number;
}

const appointmentRows = rowsOf({
  id: Schema.String,
  subject: Subject,
  patientName: Schema.String,
  birthDate: Schema.String,
  mrn: Schema.String,
  clinicianId: ClinicianId,
  clinicianName: Schema.String,
  appointmentTypeId: Schema.String,
  appointmentTypeName: Schema.String,
  noteTemplateId: Schema.NullOr(Schema.String),
  start: DbTimestamp,
  end: DbTimestamp,
  status: AppointmentStatus,
  walkIn: Schema.Boolean,
  bookedBy: Schema.Literals(["staff", "patient"]),
  reasonForVisit: Schema.NullOr(Schema.String),
  encounterId: Schema.NullOr(Schema.String),
  checkedInAt: Schema.NullOr(DbTimestamp),
  checkInSource: Schema.NullOr(CheckInSource),
  cancelReason: Schema.NullOr(Schema.String),
  revision: Schema.Int,
  visitStatus: Schema.NullOr(EncounterStatus),
  roomingStarted: Schema.NullOr(Schema.Boolean),
  roomedAt: Schema.NullOr(DbTimestamp),
  misfiled: Schema.NullOr(Schema.Boolean),
});

const appointmentRow = ({
  visitStatus,
  roomingStarted,
  roomedAt,
  misfiled,
  ...r
}: ReturnType<typeof appointmentRows>[number]): AppointmentRow => ({
  ...r,
  start: iso(r.start),
  end: iso(r.end),
  checkedInAt: isoOrNull(r.checkedInAt),
  visit: visitStatus && {
    status: visitStatus,
    roomingStarted: Boolean(roomingStarted),
    roomedAt: isoOrNull(roomedAt),
    misfiled: Boolean(misfiled),
  },
});

const selectAppointments = (
  sql: SqlClient.SqlClient,
  organizationId: string,
  where: Statement.Fragment,
  forUpdate = false,
) => sql`
  SELECT a.id, a.subject, p.display_name AS "patientName", p.birth_date::text AS "birthDate", p.mrn,
         a.clinician_id AS "clinicianId",
         c.display_name AS "clinicianName", a.appointment_type_id AS "appointmentTypeId",
         t.name AS "appointmentTypeName", t.note_template_id AS "noteTemplateId",
         a.start_at AS start, a.end_at AS "end", a.status, a.walk_in AS "walkIn", a.booked_by AS "bookedBy",
         a.reason_for_visit AS "reasonForVisit", a.encounter_id AS "encounterId", a.checked_in_at AS "checkedInAt",
         a.check_in_source AS "checkInSource", a.cancel_reason AS "cancelReason", a.revision,
         e.status AS "visitStatus", (e.status = 'arrived' AND e.revision > 1) AS "roomingStarted",
         e.roomed_at AS "roomedAt", ${sql.literal(misfiledNote)} AS misfiled
    FROM appointments a
    JOIN patients p ON p.organization_id = a.organization_id AND p.subject = a.subject
    JOIN clinicians c ON c.id = a.clinician_id
    JOIN appointment_types t ON t.organization_id = a.organization_id AND t.id = a.appointment_type_id
    LEFT JOIN encounters e ON e.organization_id = a.organization_id AND e.id = a.encounter_id
   WHERE a.organization_id = ${organizationId} AND ${where}
   ORDER BY a.start_at, c.display_name, a.id
   ${forUpdate ? sql`FOR UPDATE OF a` : sql``}`;

export const appointmentById = (organizationId: string, id: string, forUpdate = false): Q<AppointmentRow | undefined> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(selectAppointments(sql, organizationId, sql`a.id = ${id}`, forUpdate), (rows) => {
      const [row] = appointmentRows(rows);
      return row && appointmentRow(row);
    }),
  );

/** Appointments starting in `[from, to)`, optionally one provider's. */
export const appointmentsBetween = (
  organizationId: string,
  from: string,
  to: string,
  clinicianId?: string,
): Query<AppointmentRow[]> =>
  query(
    (sql) =>
      selectAppointments(
        sql,
        organizationId,
        clinicianId === undefined
          ? sql`a.start_at >= ${from} AND a.start_at < ${to}`
          : sql`a.start_at >= ${from} AND a.start_at < ${to} AND a.clinician_id = ${clinicianId}`,
      ),
    (rows) => appointmentRows(rows).map(appointmentRow),
  );

export const appointmentsForPatient = (organizationId: string, subject: string, since: string): Q<AppointmentRow[]> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(selectAppointments(sql, organizationId, sql`a.subject = ${subject} AND a.end_at >= ${since}`), (rows) =>
      appointmentRows(rows).map(appointmentRow),
    ),
  );

const countUpcomingScheduledRows = rowsOf({ n: Schema.Int });

/** Fast count of upcoming scheduled appointments for one patient (avoids 4-table JOIN). */
export const countUpcomingScheduled = (organizationId: string, subject: string, since: string): Q<number> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        SELECT count(*)::int AS n
          FROM appointments
         WHERE organization_id = ${organizationId} AND subject = ${subject}
           AND status = 'scheduled' AND end_at >= ${since}::timestamptz`,
      (rows) => countUpcomingScheduledRows(rows)[0]?.n ?? 0,
    ),
  );

const activeOverlappingRows = rowsOf({
  id: Schema.String,
  clinicianId: Schema.String,
  start: DbTimestamp,
  end: DbTimestamp,
});

/** Active (scheduled or checked-in) appointments overlapping `[from, to)`, for availability. */
export const activeOverlapping = (
  organizationId: string,
  from: string,
  to: string,
  clinicianId?: string,
): Q<{ id: string; clinicianId: string; startMs: number; endMs: number }[]> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        SELECT id, clinician_id AS "clinicianId", start_at AS start, end_at AS "end"
          FROM appointments
         WHERE organization_id = ${organizationId} AND status IN ('scheduled', 'checked_in')
           AND start_at < ${to} AND end_at > ${from}
           ${clinicianId === undefined ? sql`` : sql`AND clinician_id = ${clinicianId}`}`,
      (rows) =>
        activeOverlappingRows(rows).map((r) => ({
          id: r.id,
          clinicianId: r.clinicianId,
          startMs: Date.parse(iso(r.start)),
          endMs: Date.parse(iso(r.end)),
        })),
    ),
  );

export const insertAppointment = (
  organizationId: string,
  a: {
    id: string;
    subject: string;
    clinicianId: string;
    appointmentTypeId: string;
    start: string;
    end: string;
    walkIn: boolean;
    bookedBy: "staff" | "patient";
    reasonForVisit: string | null;
    at: string;
  },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO appointments (organization_id, id, subject, clinician_id, appointment_type_id, start_at, end_at,
        status, walk_in, booked_by, reason_for_visit, created_at, updated_at)
      VALUES (${organizationId}, ${a.id}, ${a.subject}, ${a.clinicianId}, ${a.appointmentTypeId}, ${a.start}, ${a.end},
        'scheduled', ${a.walkIn}, ${a.bookedBy}, ${a.reasonForVisit}, ${a.at}, ${a.at})`),
  );

export const setAppointmentTime = (
  organizationId: string,
  id: string,
  change: { clinicianId: string; start: string; end: string; at: string },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE appointments SET clinician_id = ${change.clinicianId}, start_at = ${change.start}, end_at = ${change.end},
        revision = revision + 1, updated_at = ${change.at}
       WHERE organization_id = ${organizationId} AND id = ${id}`),
  );

export const setAppointmentClosed = (
  organizationId: string,
  id: string,
  change: { status: "cancelled" | "no_show"; cancelReason: string | null; at: string },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE appointments SET status = ${change.status}, cancel_reason = ${change.cancelReason},
        revision = revision + 1, updated_at = ${change.at}
       WHERE organization_id = ${organizationId} AND id = ${id}`),
  );

export const setAppointmentCheckedIn = (
  organizationId: string,
  id: string,
  change: { encounterId: string; source: CheckInSource; reasonForVisit: string | null; at: string },
): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      UPDATE appointments SET status = 'checked_in', encounter_id = ${change.encounterId},
        check_in_source = ${change.source}, checked_in_at = ${change.at},
        reason_for_visit = ${change.reasonForVisit},
        revision = revision + 1, updated_at = ${change.at}
       WHERE organization_id = ${organizationId} AND id = ${id}`),
  );

export interface StatusEventInput {
  readonly appointmentId: string;
  readonly action: AppointmentStatusEvent["action"];
  readonly fromStatus: AppointmentStatus | null;
  readonly toStatus: AppointmentStatus;
  readonly actor:
    | { kind: "staff"; clinicianId: string; displayName: string }
    | { kind: "patient"; displayName: string };
  readonly reason: string | null;
  readonly start: string;
  readonly clinicianId: string;
  readonly previousStart: string | null;
  readonly previousClinicianId: string | null;
  readonly at: string;
}

export const appendStatusEvent = (organizationId: string, e: StatusEventInput): Q<void> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`
      INSERT INTO appointment_status_events (organization_id, appointment_id, action, from_status, to_status,
        actor_kind, actor_clinician_id, actor_display_name, reason, start_at, clinician_id, previous_start_at,
        previous_clinician_id, at)
      VALUES (${organizationId}, ${e.appointmentId}, ${e.action}, ${e.fromStatus}, ${e.toStatus}, ${e.actor.kind},
        ${e.actor.kind === "staff" ? e.actor.clinicianId : null}, ${e.actor.displayName}, ${e.reason}, ${e.start},
        ${e.clinicianId}, ${e.previousStart}, ${e.previousClinicianId}, ${e.at})`),
  );

const statusHistoryRows = rowsOf({
  seq: DbBigint,
  appointmentId: Schema.String,
  action: AppointmentStatusEvent.fields.action,
  fromStatus: Schema.NullOr(AppointmentStatus),
  toStatus: AppointmentStatus,
  actorKind: Schema.Literals(["staff", "patient"]),
  actorClinicianId: Schema.NullOr(ClinicianId),
  actorDisplayName: Schema.String,
  reason: Schema.NullOr(Schema.String),
  start: DbTimestamp,
  clinicianId: ClinicianId,
  previousStart: Schema.NullOr(DbTimestamp),
  previousClinicianId: Schema.NullOr(ClinicianId),
  at: DbTimestamp,
});

export const statusHistory = (organizationId: string, appointmentId: string): Q<AppointmentStatusEvent[]> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        SELECT seq, appointment_id AS "appointmentId", action, from_status AS "fromStatus", to_status AS "toStatus",
               actor_kind AS "actorKind", actor_clinician_id AS "actorClinicianId",
               actor_display_name AS "actorDisplayName", reason, start_at AS start, clinician_id AS "clinicianId",
               previous_start_at AS "previousStart", previous_clinician_id AS "previousClinicianId", at
          FROM appointment_status_events
         WHERE organization_id = ${organizationId} AND appointment_id = ${appointmentId}
         ORDER BY seq`,
      (rows) =>
        statusHistoryRows(rows).map((r) => ({
          seq: Number(r.seq),
          appointmentId: r.appointmentId,
          action: r.action,
          fromStatus: r.fromStatus,
          toStatus: r.toStatus,
          actor: {
            kind: r.actorKind,
            clinicianId: r.actorClinicianId,
            displayName: r.actorDisplayName,
          },
          reason: r.reason,
          start: iso(r.start),
          clinicianId: r.clinicianId,
          previousStart: isoOrNull(r.previousStart),
          previousClinicianId: r.previousClinicianId,
          at: iso(r.at),
        })),
    ),
  );

const checkInCodeRows = rowsOf({ code: Schema.String });

export const checkInCodeFor = (organizationId: string, day: string): Q<string | undefined> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`SELECT code FROM check_in_codes WHERE organization_id = ${organizationId} AND day = ${day}::date`,
      (rows) => checkInCodeRows(rows)[0]?.code,
    ),
  );

/**
 * Stores `code` for `day` unless one exists; returns the day's code either way.
 * On conflict, reads in a separate statement so `READ COMMITTED` takes a fresh snapshot that sees
 * the concurrent winner's committed code.
 */
export const ensureCheckInCode = (organizationId: string, day: string, code: string): Q<string> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.gen(function* () {
      const inserted = checkInCodeRows(
        yield* sql`
        INSERT INTO check_in_codes (organization_id, day, code)
        VALUES (${organizationId}, ${day}::date, ${code})
        ON CONFLICT (organization_id, day) DO NOTHING
        RETURNING code
      `,
      );
      if (inserted[0]) return inserted[0].code;
      const existing = yield* checkInCodeFor(organizationId, day);
      if (existing === undefined) {
        return yield* Effect.die(new Error(`check-in code missing after conflict for ${organizationId} on ${day}`));
      }
      return existing;
    }),
  );

// ── Patients (registry columns read and confirmed at check-in) ──────────

interface PatientContact {
  readonly displayName: string;
  readonly birthDate: string;
  readonly mrn: string;
  readonly phone: string;
  readonly email: string;
  readonly revision: number;
}

const patientContactRows = rowsOf({
  displayName: Schema.String,
  birthDate: Schema.String,
  mrn: Schema.String,
  phone: Schema.String,
  email: Schema.String,
  revision: Schema.Int,
});

export const patientContact = (organizationId: string, subject: string): Q<PatientContact | undefined> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        SELECT display_name AS "displayName", birth_date::text AS "birthDate", mrn, phone, email, revision FROM patients
         WHERE organization_id = ${organizationId} AND subject = ${subject}`,
      (rows) => patientContactRows(rows)[0],
    ),
  );

export const updatePatientContact = (
  organizationId: string,
  subject: string,
  contact: { phone: string; email: string },
): Q<boolean> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
        UPDATE patients SET phone = ${contact.phone}, email = ${contact.email}, revision = revision + 1
         WHERE organization_id = ${organizationId} AND subject = ${subject}
           AND (phone IS DISTINCT FROM ${contact.phone} OR email IS DISTINCT FROM ${contact.email})
        RETURNING subject`,
      (rows) => rows.length > 0,
    ),
  );
