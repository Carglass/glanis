import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  Appointment,
  AppointmentTypeInput,
  BookAppointmentInput,
  CancelInput,
  CheckInCode,
  CheckInInput,
  CheckInResult,
  CheckInSource,
  Conflict,
  Forbidden,
  Invalid,
  NoShowInput,
  NotFound,
  PatientAppointment,
  PatientBookInput,
  PatientCancelInput,
  PatientCheckInInput,
  PatientRescheduleInput,
  PatientSchedulingOverview,
  RescheduleInput,
  ScheduleTemplate,
  ScheduleTemplateInput,
  SchedulingSettings,
  Slot,
  SlotsEmptyReason,
  WalkInInput,
} from "@glanis/api-contract";
import { BUILTIN_SOAP_TEMPLATE_ID } from "@glanis/api-contract";
import type { AuditActor, ClinicianId, Crypto, OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, forbidden, invalid, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getTemplate } from "../repos/encounters";
import * as repo from "../repos/scheduling";
import { assertCurrentDeviceLink } from "./consent";
import {
  type ClinicianPrincipal,
  type DevicePrincipal,
  nowMillis,
  orgRead,
  orgTransaction,
  orgWrite,
  providerScheduleTransaction,
} from "./context";
import type { CheckInEncounterInput } from "./encounters/check-in";
import { freeSlots, isTimeZone, overlaps, parseLocalTime, zonedParts } from "./scheduling-slots";
import { requireCurrentActor } from "./staff-authority";

// ── Roles ───────────────────────────────────────────────────────────────

const CALENDAR_READERS = ["receptionist", "physician", "nurse"] as const;
const CONFIG_READERS = ["receptionist", "physician", "nurse", "admin"] as const;
const DESK = ["receptionist", "physician"] as const;
const ADMIN = ["admin"] as const;
/** Roles that may read the clinical reason for visit. */
const CLINICAL = ["physician", "nurse"] as const;
/** Roles that can be booked as a provider. */
const PROVIDER_ROLE = "physician";

const requireRole = (p: ClinicianPrincipal, roles: readonly string[], action: string) =>
  roles.includes(p.role) ? Effect.void : Effect.fail(forbidden(`Your role cannot ${action}.`));

// ── Encounter hook ──────────────────────────────────────────────────────

/**
 * Opens the visit's encounter (status `arrived`). Called inside the check-in's organization
 * transaction, so a failure rolls the check-in back.
 */
export type OpenEncounter = (
  input: CheckInEncounterInput,
) => Effect.Effect<
  { readonly encounterId: string },
  NotFound | Conflict | Invalid | Forbidden | SqlError,
  SqlClient.SqlClient | Crypto
>;

// ── Helpers ─────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Longest range a calendar or slot query may span. */
const MAX_RANGE_DAYS = 31;
/** Most future appointments a patient may hold from the app at once. */
const MAX_PATIENT_UPCOMING = 10;

const isoAt = (ms: number) => new Date(ms).toISOString();

const parseRange = (from: string, to: string) => {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!(toMs > fromMs)) return Effect.fail(invalid("`to` must be after `from`."));
  if (toMs - fromMs > MAX_RANGE_DAYS * DAY_MS) {
    return Effect.fail(invalid(`A range may span at most ${MAX_RANGE_DAYS} days.`));
  }
  return Effect.succeed({ fromMs, toMs });
};

const staffActor = (p: ClinicianPrincipal) => ({
  kind: "staff" as const,
  clinicianId: p.clinicianId,
  displayName: p.displayName,
});

const toAppointment = (row: repo.AppointmentRow, role: string): Appointment => {
  const { noteTemplateId: _, ...rest } = row;
  return { ...rest, reasonForVisit: (CLINICAL as readonly string[]).includes(role) ? row.reasonForVisit : null };
};

const cleanReason = (reason: string | null | undefined): string | null => {
  const r = reason?.trim();
  return r ? r : null;
};

const lockProviderSchedule = (organizationId: string, clinicianId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`SELECT pg_advisory_xact_lock(hashtext('glanis:sched:' || ${organizationId}), hashtext(${clinicianId}))`,
    ),
  );

const lockPatientSchedule = (organizationId: string, subject: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`SELECT pg_advisory_xact_lock(hashtext('glanis:sched-pat:' || ${organizationId}), hashtext(${subject}))`,
    ),
  );

const requireProvider = (organizationId: string, clinicianId: string) =>
  Effect.gen(function* () {
    const provider = yield* repo.staffById(organizationId, clinicianId);
    if (!provider?.active || provider.role !== PROVIDER_ROLE) {
      return yield* invalid("Choose an active physician as the provider.");
    }
    return provider;
  });

const requireType = (organizationId: string, id: string, forPatient = false) =>
  Effect.gen(function* () {
    const type = yield* repo.appointmentTypeById(organizationId, id);
    if (!type?.active || (forPatient && !type.patientBookable)) return yield* notFound("Appointment type");
    return type;
  });

const requirePatient = (organizationId: string, subject: string) =>
  Effect.gen(function* () {
    const patient = yield* repo.patientContact(organizationId, subject);
    if (!patient) return yield* notFound("Patient");
    return patient;
  });

const requireAppointment = (organizationId: string, id: string) =>
  Effect.gen(function* () {
    const a = yield* repo.appointmentById(organizationId, id, true);
    if (!a) return yield* notFound("Appointment");
    return a;
  });

const requireRevision = (a: repo.AppointmentRow, expected: number) =>
  a.revision === expected
    ? Effect.void
    : Effect.fail(conflict("The appointment changed meanwhile. Refresh and try again."));

const requireScheduled = (a: repo.AppointmentRow, action: string) =>
  a.status === "scheduled"
    ? Effect.void
    : Effect.fail(conflict(`A ${a.status.replace("_", "-")} appointment cannot be ${action}.`));

/** Refuses a booking that overlaps another active appointment of the provider (walk-ins excepted). */
const requireFree = (organizationId: string, clinicianId: string, startMs: number, endMs: number, exceptId?: string) =>
  Effect.gen(function* () {
    const busy = yield* repo.activeOverlapping(organizationId, isoAt(startMs), isoAt(endMs), clinicianId);
    if (busy.some((b) => b.id !== exceptId && overlaps(startMs, endMs, b.startMs, b.endMs))) {
      return yield* conflict("That time is no longer free for this provider.");
    }
  });

/** How far past an empty range `nextAvailable` looks. */
const NEXT_AVAILABLE_DAYS = 62;

/**
 * Free slots for one appointment type, computed under the caller's org transaction or read. With
 * `explain`, an empty result also says why (`empty`) and where the next free slot is.
 */
const computeSlots = (
  organizationId: string,
  input: {
    appointmentTypeId: string;
    fromMs: number;
    toMs: number;
    clinicianId?: string | undefined;
    forPatient: boolean;
    exceptAppointmentId?: string;
    explain?: boolean;
  },
) =>
  Effect.gen(function* () {
    const settings = yield* repo.getSettings(organizationId);
    const type = yield* requireType(organizationId, input.appointmentTypeId, input.forPatient);
    const now = yield* nowMillis;
    const providers = new Map<string, string>();
    if (input.clinicianId !== undefined) {
      const s = yield* repo.staffById(organizationId, input.clinicianId);
      if (s?.active && s.role === PROVIDER_ROLE) providers.set(s.id, s.displayName);
    } else {
      const staff = yield* repo.listStaff(organizationId);
      for (const s of staff) {
        if (s.active && s.role === PROVIDER_ROLE) providers.set(s.id, s.displayName);
      }
    }
    const horizonMs = input.forPatient ? now + settings.patientBookingHorizonDays * DAY_MS : Number.POSITIVE_INFINITY;
    const toMs = Math.min(input.toMs, horizonMs);
    const templates = (yield* repo.listTemplates(organizationId, input.clinicianId))
      .filter((t) => providers.has(t.clinicianId))
      .map((t) => ({
        clinicianId: t.clinicianId,
        weekday: t.weekday,
        startMinute: parseLocalTime(t.startTime),
        endMinute: parseLocalTime(t.endTime) || 1440,
        slotMinutes: t.slotMinutes,
        effectiveFrom: t.effectiveFrom,
        effectiveTo: t.effectiveTo,
      }));
    const toSlot = (s: { clinicianId: string; startMs: number; endMs: number }): Slot => ({
      clinicianId: s.clinicianId as ClinicianId,
      clinicianName: providers.get(s.clinicianId) ?? "",
      start: isoAt(s.startMs),
      end: isoAt(s.endMs),
    });
    const free = (fromMs: number, untilMs: number) =>
      Effect.gen(function* () {
        if (untilMs <= Math.max(fromMs, now) || templates.length === 0) return [];
        const busy = (yield* repo.activeOverlapping(
          organizationId,
          isoAt(Math.max(fromMs, now) - DAY_MS),
          isoAt(untilMs + DAY_MS),
          input.clinicianId,
        )).filter((b) => b.id !== input.exceptAppointmentId);
        return freeSlots({
          templates,
          busy,
          timeZone: settings.timeZone,
          fromMs,
          toMs: untilMs,
          notBeforeMs: now,
          durationMinutes: type.durationMinutes,
        });
      });
    const slots = (yield* free(input.fromMs, toMs)).map(toSlot);
    const result = {
      slots,
      type,
      settings,
      providers,
      empty: null as SlotsEmptyReason | null,
      nextAvailable: null as Slot | null,
    };
    if (!input.explain || slots.length > 0) return result;

    // Empty: say why, from the cheapest cause to the most specific.
    const hours = (fromMs: number, notBeforeMs: number) =>
      freeSlots({
        templates,
        busy: [],
        timeZone: settings.timeZone,
        fromMs,
        toMs,
        notBeforeMs,
        durationMinutes: type.durationMinutes,
      }).length > 0;
    if (providers.size === 0) result.empty = "no_providers";
    else if (templates.length === 0) result.empty = "no_schedule";
    else if (input.fromMs >= horizonMs) result.empty = "beyond_horizon";
    else if (input.toMs <= now) result.empty = "past";
    else if (!hours(input.fromMs, 0)) result.empty = "no_hours";
    else if (!hours(input.fromMs, now)) result.empty = "past";
    else result.empty = "fully_booked";
    if (result.empty === "no_providers" || result.empty === "no_schedule" || result.empty === "beyond_horizon") {
      return result;
    }
    const nextFrom = Math.max(input.toMs, now);
    const next = (yield* free(nextFrom, Math.min(nextFrom + NEXT_AVAILABLE_DAYS * DAY_MS, horizonMs)))[0];
    result.nextAvailable = next ? toSlot(next) : null;
    return result;
  });

/** Whether `start` is one of the offered slots for the provider (patient booking). */
const requireOfferedSlot = (
  organizationId: string,
  input: { appointmentTypeId: string; clinicianId: string; startMs: number; exceptAppointmentId?: string },
) =>
  Effect.gen(function* () {
    const { slots, type, settings, providers } = yield* computeSlots(organizationId, {
      appointmentTypeId: input.appointmentTypeId,
      fromMs: input.startMs,
      toMs: input.startMs + 1,
      clinicianId: input.clinicianId,
      forPatient: true,
      ...(input.exceptAppointmentId === undefined ? {} : { exceptAppointmentId: input.exceptAppointmentId }),
    });
    if (!slots.some((s) => Date.parse(s.start) === input.startMs)) {
      return yield* conflict("That time is not available. Pick another slot.");
    }
    return { type, settings, clinicianName: providers.get(input.clinicianId) ?? "" };
  });

// ── Settings & configuration (admin) ────────────────────────────────────

export const settings = (p: ClinicianPrincipal) =>
  Effect.andThen(
    requireRole(p, CONFIG_READERS, "view scheduling settings"),
    orgRead(p.organizationId, repo.getSettings(p.organizationId)),
  );

export const updateSettings = (p: ClinicianPrincipal, input: SchedulingSettings) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change scheduling settings");
    if (!isTimeZone(input.timeZone)) return yield* invalid(`Unknown time zone: ${input.timeZone}`);
    const at = isoAt(yield* nowMillis);
    return yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        yield* repo.putSettings(p.organizationId, input, at);
        return input;
      }),
    );
  });

export const providers = (p: ClinicianPrincipal) =>
  Effect.andThen(
    requireRole(p, CONFIG_READERS, "view providers"),
    orgRead(
      p.organizationId,
      Effect.map(repo.listStaff(p.organizationId), (staff) => ({
        providers: staff
          .filter((s) => s.active && s.role === PROVIDER_ROLE)
          .map((s) => ({ id: s.id, displayName: s.displayName })),
      })),
    ),
  );

export const listScheduleTemplates = (p: ClinicianPrincipal) =>
  Effect.andThen(
    requireRole(p, CONFIG_READERS, "view provider schedules"),
    orgRead(
      p.organizationId,
      Effect.map(repo.listTemplates(p.organizationId), (templates) => ({ templates })),
    ),
  );

const validateTemplate = (organizationId: string, t: ScheduleTemplateInput) =>
  Effect.gen(function* () {
    const start = parseLocalTime(t.startTime);
    const end = parseLocalTime(t.endTime) || 1440;
    if (end <= start) return yield* invalid("The block must end after it starts.");
    if (end - start < t.slotMinutes) return yield* invalid("The block is shorter than one slot.");
    if (t.effectiveTo !== null && t.effectiveTo < t.effectiveFrom) {
      return yield* invalid("The block must end on or after its first day.");
    }
    yield* requireProvider(organizationId, t.clinicianId);
    const others = yield* repo.listTemplates(organizationId, t.clinicianId);
    return others;
  });

/** Two blocks of one provider on one weekday must not overlap in both time of day and dates. */
const clashes = (t: ScheduleTemplateInput, others: readonly ScheduleTemplate[], exceptId?: string) =>
  others.some(
    (o) =>
      o.id !== exceptId &&
      o.clinicianId === t.clinicianId &&
      o.weekday === t.weekday &&
      overlaps(
        parseLocalTime(t.startTime),
        parseLocalTime(t.endTime) || 1440,
        parseLocalTime(o.startTime),
        parseLocalTime(o.endTime) || 1440,
      ) &&
      (t.effectiveTo === null || o.effectiveFrom <= t.effectiveTo) &&
      (o.effectiveTo === null || t.effectiveFrom <= o.effectiveTo),
  );

export const createScheduleTemplate = (p: ClinicianPrincipal, input: ScheduleTemplateInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change provider schedules");
    const at = isoAt(yield* nowMillis);
    const id = randomUUID();
    return yield* providerScheduleTransaction(
      p.organizationId,
      input.clinicianId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const others = yield* validateTemplate(p.organizationId, input);
        if (clashes(input, others)) return yield* conflict("This block overlaps another block of the provider.");
        yield* repo.insertTemplate(p.organizationId, id, input, at);
        return { id, ...input };
      }),
    );
  });

export const updateScheduleTemplate = (p: ClinicianPrincipal, id: string, input: ScheduleTemplateInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change provider schedules");
    return yield* providerScheduleTransaction(
      p.organizationId,
      input.clinicianId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const others = yield* validateTemplate(p.organizationId, input);
        if (clashes(input, others, id)) return yield* conflict("This block overlaps another block of the provider.");
        if (!(yield* repo.updateTemplate(p.organizationId, id, input))) return yield* notFound("Schedule block");
        return { id, ...input };
      }),
    );
  });

/** Removing a block frees no booked appointment: those stay on the calendar. */
export const deleteScheduleTemplate = (p: ClinicianPrincipal, id: string) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change provider schedules");
    return yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        if (!(yield* repo.deleteTemplate(p.organizationId, id))) return yield* notFound("Schedule block");
      }),
    );
  });

export const listAppointmentTypes = (p: ClinicianPrincipal) =>
  Effect.andThen(
    requireRole(p, CONFIG_READERS, "view appointment types"),
    orgRead(
      p.organizationId,
      Effect.map(repo.listAppointmentTypes(p.organizationId), (appointmentTypes) => ({ appointmentTypes })),
    ),
  );

const normalizeType = (t: AppointmentTypeInput): AppointmentTypeInput => ({
  ...t,
  name: t.name.trim().replace(/\s+/g, " "),
});

const isAppointmentTypeNameConflict = (e: SqlError): boolean => {
  if (e.reason._tag === "UniqueViolation" && e.reason.constraint === "appointment_types_name") return true;
  const cause = e.reason.cause as { code?: string; constraint?: string } | null | undefined;
  return cause?.code === "23505" && cause?.constraint === "appointment_types_name";
};

export const createAppointmentType = (p: ClinicianPrincipal, input: AppointmentTypeInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change appointment types");
    const t = normalizeType(input);
    if (!t.name) return yield* invalid("Name the appointment type.");
    const at = isoAt(yield* nowMillis);
    const id = randomUUID();
    return yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        if (
          t.noteTemplateId &&
          t.noteTemplateId !== BUILTIN_SOAP_TEMPLATE_ID &&
          !(yield* getTemplate(p.organizationId, t.noteTemplateId))
        )
          return yield* invalid("Select an available clinic note template.");
        if (yield* repo.appointmentTypeNameTaken(p.organizationId, t.name, null)) {
          return yield* conflict(`An appointment type named “${t.name}” exists.`);
        }
        yield* repo
          .insertAppointmentType(p.organizationId, id, t, at)
          .pipe(
            Effect.catchIf(isAppointmentTypeNameConflict, () =>
              conflict(`An appointment type named “${t.name}” exists.`),
            ),
          );
        return { id, ...t };
      }),
    );
  });

export const updateAppointmentType = (p: ClinicianPrincipal, id: string, input: AppointmentTypeInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, ADMIN, "change appointment types");
    const t = normalizeType(input);
    if (!t.name) return yield* invalid("Name the appointment type.");
    return yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        if (
          t.noteTemplateId &&
          t.noteTemplateId !== BUILTIN_SOAP_TEMPLATE_ID &&
          !(yield* getTemplate(p.organizationId, t.noteTemplateId))
        )
          return yield* invalid("Select an available clinic note template.");
        if (yield* repo.appointmentTypeNameTaken(p.organizationId, t.name, id)) {
          return yield* conflict(`An appointment type named “${t.name}” exists.`);
        }
        const updated = yield* repo
          .updateAppointmentType(p.organizationId, id, t)
          .pipe(
            Effect.catchIf(isAppointmentTypeNameConflict, () =>
              conflict(`An appointment type named “${t.name}” exists.`),
            ),
          );
        if (!updated) return yield* notFound("Appointment type");
        return { id, ...t };
      }),
    );
  });

// ── Front desk ──────────────────────────────────────────────────────────

export const listAppointments = (
  p: ClinicianPrincipal,
  query: { from: string; to: string; clinicianId?: string | undefined },
) =>
  Effect.gen(function* () {
    yield* requireRole(p, CALENDAR_READERS, "view the calendar");
    const { fromMs, toMs } = yield* parseRange(query.from, query.to);
    const rows = yield* orgRead(
      p.organizationId,
      repo.appointmentsBetween(p.organizationId, isoAt(fromMs), isoAt(toMs), query.clinicianId),
    );
    return { appointments: rows.map((r) => toAppointment(r, p.role)) };
  });

export const slots = (
  p: ClinicianPrincipal,
  query: {
    from: string;
    to: string;
    appointmentTypeId: string;
    movingId?: string | undefined;
    clinicianId?: string | undefined;
  },
) =>
  Effect.gen(function* () {
    yield* requireRole(p, CONFIG_READERS, "view open slots");
    const { fromMs, toMs } = yield* parseRange(query.from, query.to);
    const { slots, empty, nextAvailable } = yield* orgRead(
      p.organizationId,
      computeSlots(p.organizationId, {
        ...(query.movingId && DESK.includes(p.role as (typeof DESK)[number])
          ? { exceptAppointmentId: query.movingId }
          : {}),
        appointmentTypeId: query.appointmentTypeId,
        fromMs,
        toMs,
        clinicianId: query.clinicianId,
        forPatient: false,
        explain: true,
      }),
    );
    return { slots, empty, nextAvailable };
  });

export const book = (p: ClinicianPrincipal, input: BookAppointmentInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "book appointments");
    const now = yield* nowMillis;
    const startMs = Date.parse(input.start);
    if (startMs < now - 5 * MINUTE_MS) return yield* invalid("An appointment cannot start in the past.");
    const id = randomUUID();
    const at = isoAt(now);
    const row = yield* providerScheduleTransaction(
      p.organizationId,
      input.clinicianId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const patient = yield* requirePatient(p.organizationId, input.subject);
        const provider = yield* requireProvider(p.organizationId, input.clinicianId);
        const type = yield* requireType(p.organizationId, input.appointmentTypeId);
        const endMs = startMs + type.durationMinutes * MINUTE_MS;
        yield* requireFree(p.organizationId, input.clinicianId, startMs, endMs);
        const start = isoAt(startMs);
        const end = isoAt(endMs);
        const reasonForVisit = cleanReason(input.reasonForVisit);
        yield* repo.insertAppointment(p.organizationId, {
          id,
          subject: input.subject,
          clinicianId: input.clinicianId,
          appointmentTypeId: type.id,
          start,
          end,
          walkIn: false,
          bookedBy: "staff",
          reasonForVisit,
          at,
        });
        yield* repo.appendStatusEvent(p.organizationId, {
          appointmentId: id,
          action: "booked",
          fromStatus: null,
          toStatus: "scheduled",
          actor: staffActor(p),
          reason: null,
          start,
          clinicianId: input.clinicianId,
          previousStart: null,
          previousClinicianId: null,
          at,
        });
        return {
          id,
          subject: input.subject,
          patientName: patient.displayName,
          clinicianId: provider.id,
          clinicianName: provider.displayName,
          appointmentTypeId: type.id,
          appointmentTypeName: type.name,
          noteTemplateId: type.noteTemplateId,
          start,
          end,
          status: "scheduled" as const,
          walkIn: false,
          bookedBy: "staff" as const,
          reasonForVisit,
          encounterId: null,
          checkedInAt: null,
          checkInSource: null,
          cancelReason: null,
          revision: 1,
        } satisfies repo.AppointmentRow;
      }),
    );
    return toAppointment(row, p.role);
  });

const moveAppointment = (
  organizationId: string,
  a: repo.AppointmentRow,
  target: { startMs: number; clinicianId: ClinicianId; clinicianName: string; durationMinutes: number },
  actor: repo.StatusEventInput["actor"],
  at: string,
) =>
  Effect.gen(function* () {
    const endMs = target.startMs + target.durationMinutes * MINUTE_MS;
    const start = isoAt(target.startMs);
    const end = isoAt(endMs);
    yield* repo.setAppointmentTime(organizationId, a.id, {
      clinicianId: target.clinicianId,
      start,
      end,
      at,
    });
    yield* repo.appendStatusEvent(organizationId, {
      appointmentId: a.id,
      action: "rescheduled",
      fromStatus: "scheduled",
      toStatus: "scheduled",
      actor,
      reason: null,
      start,
      clinicianId: target.clinicianId,
      previousStart: a.start,
      previousClinicianId: a.clinicianId,
      at,
    });
    return {
      ...a,
      clinicianId: target.clinicianId,
      clinicianName: target.clinicianName,
      start,
      end,
      revision: a.revision + 1,
    } satisfies repo.AppointmentRow;
  });

export const reschedule = (p: ClinicianPrincipal, id: string, input: RescheduleInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "reschedule appointments");
    const now = yield* nowMillis;
    const startMs = Date.parse(input.start);
    if (startMs < now - 5 * MINUTE_MS) return yield* invalid("An appointment cannot move into the past.");
    const row = yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const a = yield* requireAppointment(p.organizationId, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireScheduled(a, "rescheduled");
        const clinicianId = input.clinicianId ?? a.clinicianId;
        yield* lockProviderSchedule(p.organizationId, clinicianId);
        const clinicianName =
          clinicianId !== a.clinicianId
            ? (yield* requireProvider(p.organizationId, clinicianId)).displayName
            : a.clinicianName;
        const type = yield* requireType(p.organizationId, a.appointmentTypeId);
        yield* requireFree(p.organizationId, clinicianId, startMs, startMs + type.durationMinutes * MINUTE_MS, a.id);
        return yield* moveAppointment(
          p.organizationId,
          a,
          { startMs, clinicianId, clinicianName, durationMinutes: type.durationMinutes },
          staffActor(p),
          isoAt(now),
        );
      }),
    );
    return toAppointment(row, p.role);
  });

const closeAppointment = (
  organizationId: string,
  a: repo.AppointmentRow,
  status: "cancelled" | "no_show",
  reason: string | null,
  actor: repo.StatusEventInput["actor"],
  at: string,
) =>
  Effect.gen(function* () {
    const cancelReason = status === "cancelled" ? reason : null;
    yield* repo.setAppointmentClosed(organizationId, a.id, {
      status,
      cancelReason,
      at,
    });
    yield* repo.appendStatusEvent(organizationId, {
      appointmentId: a.id,
      action: status === "cancelled" ? "cancelled" : "no_show",
      fromStatus: a.status,
      toStatus: status,
      actor,
      reason,
      start: a.start,
      clinicianId: a.clinicianId,
      previousStart: null,
      previousClinicianId: null,
      at,
    });
    return {
      ...a,
      status,
      cancelReason,
      revision: a.revision + 1,
    } satisfies repo.AppointmentRow;
  });

export const cancel = (p: ClinicianPrincipal, id: string, input: CancelInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "cancel appointments");
    const reason = cleanReason(input.reason);
    if (!reason) return yield* invalid("Give a reason for the cancellation.");
    const at = isoAt(yield* nowMillis);
    const row = yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const a = yield* requireAppointment(p.organizationId, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireScheduled(a, "cancelled");
        return yield* closeAppointment(p.organizationId, a, "cancelled", reason, staffActor(p), at);
      }),
    );
    return toAppointment(row, p.role);
  });

export const markNoShow = (p: ClinicianPrincipal, id: string, input: NoShowInput) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "mark no-shows");
    const now = yield* nowMillis;
    const row = yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const a = yield* requireAppointment(p.organizationId, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireScheduled(a, "marked as a no-show");
        if (Date.parse(a.start) > now) return yield* conflict("A patient can only miss an appointment once it starts.");
        return yield* closeAppointment(p.organizationId, a, "no_show", null, staffActor(p), isoAt(now));
      }),
    );
    return toAppointment(row, p.role);
  });

/** Marks `a` checked in and opens its encounter, inside the caller's organization transaction. */
const checkInAppointment = (
  organizationId: OrganizationId,
  a: repo.AppointmentRow,
  input: {
    reasonForVisit: string | null;
    source: CheckInSource;
    actor: repo.StatusEventInput["actor"];
    auditActor: AuditActor;
    at: string;
    newAppointment?: NonNullable<CheckInEncounterInput["newAppointment"]>;
  },
  openEncounter: OpenEncounter,
) =>
  Effect.gen(function* () {
    const reasonForVisit = input.reasonForVisit;
    const { encounterId } = yield* openEncounter({
      organizationId,
      subject: a.subject,
      appointmentId: a.id,
      clinicianId: a.clinicianId,
      visitType: a.appointmentTypeName,
      noteTemplateId: a.noteTemplateId,
      reasonForVisit,
      source: input.source,
      actor: input.auditActor,
      at: input.at,
      ...(input.newAppointment && { newAppointment: input.newAppointment }),
    });
    yield* repo.setAppointmentCheckedIn(organizationId, a.id, {
      encounterId,
      source: input.source,
      reasonForVisit: input.reasonForVisit,
      at: input.at,
    });
    yield* repo.appendStatusEvent(organizationId, {
      appointmentId: a.id,
      action: "checked_in",
      fromStatus: "scheduled",
      toStatus: "checked_in",
      actor: input.actor,
      reason: null,
      start: a.start,
      clinicianId: a.clinicianId,
      previousStart: null,
      previousClinicianId: null,
      at: input.at,
    });
    const row: repo.AppointmentRow = {
      ...a,
      status: "checked_in",
      encounterId,
      checkedInAt: input.at,
      checkInSource: input.source,
      reasonForVisit: input.reasonForVisit,
      revision: a.revision + 1,
    };
    return { row, encounterId };
  });

export const checkIn = (p: ClinicianPrincipal, id: string, input: CheckInInput, openEncounter: OpenEncounter) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "check patients in");
    const now = yield* nowMillis;
    const at = isoAt(now);
    const { row, encounterId } = yield* orgTransaction(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const a = yield* requireAppointment(p.organizationId, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireScheduled(a, "checked in");
        const { timeZone } = yield* repo.getSettings(p.organizationId);
        if (zonedParts(Date.parse(a.start), timeZone).date !== zonedParts(now, timeZone).date) {
          return yield* conflict("Only today's appointments can be checked in.");
        }
        return yield* checkInAppointment(
          p.organizationId,
          a,
          {
            reasonForVisit: cleanReason(input.reasonForVisit) ?? a.reasonForVisit,
            source: "front-desk",
            actor: staffActor(p),
            auditActor: { kind: "clinician", id: p.clinicianId },
            at,
          },
          openEncounter,
        );
      }),
    );
    return { appointment: toAppointment(row, p.role), encounterId } satisfies CheckInResult;
  });

export const walkIn = (p: ClinicianPrincipal, input: WalkInInput, openEncounter: OpenEncounter) =>
  Effect.gen(function* () {
    yield* requireRole(p, DESK, "check in walk-ins");
    const now = yield* nowMillis;
    const startMs = now - (now % MINUTE_MS);
    const at = isoAt(now);
    // Scope retries to the submitting staff member. A visible appointment ID cannot be replayed to guess its reason.
    const id = createHash("sha256")
      .update(JSON.stringify([p.clinicianId, input.submissionId]))
      .digest("hex");
    const { row, encounterId } = yield* orgTransaction(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const existing = yield* repo.appointmentById(p.organizationId, id);
        if (existing) {
          if (
            !existing.walkIn ||
            !existing.encounterId ||
            existing.subject !== input.subject ||
            existing.clinicianId !== input.clinicianId ||
            existing.appointmentTypeId !== input.appointmentTypeId ||
            existing.reasonForVisit !== cleanReason(input.reasonForVisit)
          )
            return yield* conflict("This submission was already used for another visit.");
          return { row: existing, encounterId: existing.encounterId };
        }
        const patient = yield* requirePatient(p.organizationId, input.subject);
        const provider = yield* requireProvider(p.organizationId, input.clinicianId);
        const type = yield* requireType(p.organizationId, input.appointmentTypeId);
        const start = isoAt(startMs);
        const end = isoAt(startMs + type.durationMinutes * MINUTE_MS);
        const reasonForVisit = cleanReason(input.reasonForVisit);
        yield* repo.insertAppointment(p.organizationId, {
          id,
          subject: input.subject,
          clinicianId: input.clinicianId,
          appointmentTypeId: type.id,
          start,
          end,
          walkIn: true,
          bookedBy: "staff",
          reasonForVisit,
          at,
        });
        yield* repo.appendStatusEvent(p.organizationId, {
          appointmentId: id,
          action: "walked_in",
          fromStatus: null,
          toStatus: "scheduled",
          actor: staffActor(p),
          reason: null,
          start,
          clinicianId: input.clinicianId,
          previousStart: null,
          previousClinicianId: null,
          at,
        });
        const a: repo.AppointmentRow = {
          id,
          subject: input.subject,
          patientName: patient.displayName,
          clinicianId: provider.id,
          clinicianName: provider.displayName,
          appointmentTypeId: type.id,
          appointmentTypeName: type.name,
          noteTemplateId: type.noteTemplateId,
          start,
          end,
          status: "scheduled",
          walkIn: true,
          bookedBy: "staff",
          reasonForVisit,
          encounterId: null,
          checkedInAt: null,
          checkInSource: null,
          cancelReason: null,
          revision: 1,
        };
        return yield* checkInAppointment(
          p.organizationId,
          a,
          {
            reasonForVisit,
            source: "front-desk",
            actor: staffActor(p),
            auditActor: { kind: "clinician", id: p.clinicianId },
            at,
            newAppointment: { patient, clinician: provider },
          },
          openEncounter,
        );
      }),
    );
    return { appointment: toAppointment(row, p.role), encounterId } satisfies CheckInResult;
  });

export const history = (p: ClinicianPrincipal, id: string) =>
  Effect.gen(function* () {
    yield* requireRole(p, CALENDAR_READERS, "view appointment history");
    return yield* orgRead(
      p.organizationId,
      Effect.gen(function* () {
        if (!(yield* repo.appointmentById(p.organizationId, id))) return yield* notFound("Appointment");
        return { events: yield* repo.statusHistory(p.organizationId, id) };
      }),
    );
  });

const newCheckInCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

export const checkInCode = (p: ClinicianPrincipal) =>
  Effect.gen(function* () {
    yield* requireRole(p, CALENDAR_READERS, "view the check-in code");
    const now = yield* nowMillis;
    return yield* orgWrite(
      p.organizationId,
      Effect.gen(function* () {
        yield* requireCurrentActor(p);
        const s = yield* repo.getSettings(p.organizationId);
        const date = zonedParts(now, s.timeZone).date;
        const existing = yield* repo.checkInCodeFor(p.organizationId, date);
        const code = existing ?? (yield* repo.ensureCheckInCode(p.organizationId, date, newCheckInCode()));
        return { date, code, required: s.selfCheckInRequiresCode } satisfies CheckInCode;
      }),
    );
  });

// ── Patient App ─────────────────────────────────────────────────────────

const toPatientAppointment = (a: repo.AppointmentRow, s: SchedulingSettings, now: number): PatientAppointment => {
  const startMs = Date.parse(a.start);
  const scheduled = a.status === "scheduled";
  const changeableUntil = startMs - s.patientCancelCutoffHours * 60 * MINUTE_MS;
  return {
    id: a.id,
    revision: a.revision,
    clinicianId: a.clinicianId,
    clinicianName: a.clinicianName,
    appointmentTypeId: a.appointmentTypeId,
    appointmentTypeName: a.appointmentTypeName,
    start: a.start,
    end: a.end,
    status: a.status,
    reasonForVisit: a.reasonForVisit,
    checkedInAt: a.checkedInAt,
    changeableUntil: scheduled && now < changeableUntil ? isoAt(changeableUntil) : null,
    checkInOpensAt: scheduled ? isoAt(startMs - s.selfCheckInOpensMinutesBefore * MINUTE_MS) : null,
    checkInClosesAt: scheduled ? isoAt(startMs + s.selfCheckInClosesMinutesAfter * MINUTE_MS) : null,
    checkInCodeRequired: s.selfCheckInRequiresCode,
  };
};

const patientActor = (name: string) => ({ kind: "patient" as const, displayName: name });

/** The device's own appointment, locked for update; another patient's is simply not found. */
const requireOwnAppointment = (d: DevicePrincipal, id: string) =>
  Effect.gen(function* () {
    const a = yield* repo.appointmentById(d.organizationId, id, true);
    if (!a || a.subject !== d.subject) return yield* notFound("Appointment");
    return a;
  });

export const patientOverview = (d: DevicePrincipal) =>
  orgRead(
    d.organizationId,
    Effect.gen(function* () {
      const s = yield* repo.getSettings(d.organizationId);
      const types = yield* repo.listAppointmentTypes(d.organizationId);
      const staff = yield* repo.listStaff(d.organizationId);
      const patient = yield* requirePatient(d.organizationId, d.subject);
      return {
        appointmentTypes: types
          .filter((t) => t.active && t.patientBookable)
          .map((t) => ({ id: t.id, name: t.name, durationMinutes: t.durationMinutes })),
        providers: staff
          .filter((x) => x.active && x.role === PROVIDER_ROLE)
          .map((x) => ({ id: x.id, displayName: x.displayName })),
        timeZone: s.timeZone,
        bookingHorizonDays: s.patientBookingHorizonDays,
        contact: { phone: patient.phone, email: patient.email, revision: patient.revision },
      } satisfies PatientSchedulingOverview;
    }),
  );

export const patientSlots = (
  d: DevicePrincipal,
  query: {
    from: string;
    to: string;
    appointmentTypeId: string;
    movingId?: string | undefined;
    clinicianId?: string | undefined;
  },
) =>
  Effect.gen(function* () {
    const { fromMs, toMs } = yield* parseRange(query.from, query.to);
    const { slots, empty, nextAvailable } = yield* orgRead(
      d.organizationId,
      Effect.gen(function* () {
        if (query.movingId) {
          const own = yield* repo.appointmentById(d.organizationId, query.movingId);
          if (!own || own.subject !== d.subject || own.status !== "scheduled") return yield* notFound("Appointment");
        }
        return yield* computeSlots(d.organizationId, {
          ...(query.movingId ? { exceptAppointmentId: query.movingId } : {}),
          appointmentTypeId: query.appointmentTypeId,
          fromMs,
          toMs,
          clinicianId: query.clinicianId,
          forPatient: true,
          explain: true,
        });
      }),
    );
    return { slots, empty, nextAvailable };
  });

export const patientAppointments = (d: DevicePrincipal) =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    return yield* orgRead(
      d.organizationId,
      Effect.gen(function* () {
        const s = yield* repo.getSettings(d.organizationId);
        const rows = yield* repo.appointmentsForPatient(d.organizationId, d.subject, isoAt(now - DAY_MS));
        return { appointments: rows.map((a) => toPatientAppointment(a, s, now)) };
      }),
    );
  });

export const patientBook = (d: DevicePrincipal, input: PatientBookInput) =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    const startMs = Date.parse(input.start);
    const id = randomUUID();
    const at = isoAt(now);
    return yield* orgWrite(
      d.organizationId,
      Effect.gen(function* () {
        yield* lockPatientSchedule(d.organizationId, d.subject);
        yield* lockProviderSchedule(d.organizationId, input.clinicianId);
        yield* assertCurrentDeviceLink(d);
        const patient = yield* requirePatient(d.organizationId, d.subject);
        const upcomingCount = yield* repo.countUpcomingScheduled(d.organizationId, d.subject, at);
        if (upcomingCount >= MAX_PATIENT_UPCOMING) {
          return yield* conflict("You have too many upcoming appointments. Cancel one first or call the clinic.");
        }
        const {
          type,
          settings: s,
          clinicianName,
        } = yield* requireOfferedSlot(d.organizationId, {
          appointmentTypeId: input.appointmentTypeId,
          clinicianId: input.clinicianId,
          startMs,
        });
        const start = isoAt(startMs);
        const end = isoAt(startMs + type.durationMinutes * MINUTE_MS);
        const reasonForVisit = cleanReason(input.reasonForVisit);
        yield* repo.insertAppointment(d.organizationId, {
          id,
          subject: d.subject,
          clinicianId: input.clinicianId,
          appointmentTypeId: type.id,
          start,
          end,
          walkIn: false,
          bookedBy: "patient",
          reasonForVisit,
          at,
        });
        yield* repo.appendStatusEvent(d.organizationId, {
          appointmentId: id,
          action: "booked",
          fromStatus: null,
          toStatus: "scheduled",
          actor: patientActor(patient.displayName),
          reason: null,
          start,
          clinicianId: input.clinicianId,
          previousStart: null,
          previousClinicianId: null,
          at,
        });
        return toPatientAppointment(
          {
            id,
            subject: d.subject,
            patientName: patient.displayName,
            clinicianId: input.clinicianId,
            clinicianName,
            appointmentTypeId: type.id,
            appointmentTypeName: type.name,
            noteTemplateId: type.noteTemplateId,
            start,
            end,
            status: "scheduled",
            walkIn: false,
            bookedBy: "patient",
            reasonForVisit,
            encounterId: null,
            checkedInAt: null,
            checkInSource: null,
            cancelReason: null,
            revision: 1,
          },
          s,
          now,
        );
      }),
    );
  });

const requireChangeable = (a: repo.AppointmentRow, s: SchedulingSettings, now: number, action: string) =>
  Effect.gen(function* () {
    yield* requireScheduled(a, action);
    if (now > Date.parse(a.start) - s.patientCancelCutoffHours * 60 * MINUTE_MS) {
      return yield* conflict(
        `Appointments can only be ${action} in the app up to ${s.patientCancelCutoffHours} hours before. Please call the clinic.`,
      );
    }
  });

export const patientReschedule = (d: DevicePrincipal, id: string, input: PatientRescheduleInput) =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    const startMs = Date.parse(input.start);
    return yield* orgWrite(
      d.organizationId,
      Effect.gen(function* () {
        yield* assertCurrentDeviceLink(d);
        const patient = yield* requirePatient(d.organizationId, d.subject);
        const a = yield* requireOwnAppointment(d, id);
        yield* requireRevision(a, input.expectedRevision);
        const clinicianId = input.clinicianId ?? a.clinicianId;
        yield* lockProviderSchedule(d.organizationId, clinicianId);
        const s = yield* repo.getSettings(d.organizationId);
        yield* requireChangeable(a, s, now, "rescheduled");
        const { type, clinicianName } = yield* requireOfferedSlot(d.organizationId, {
          appointmentTypeId: a.appointmentTypeId,
          clinicianId,
          startMs,
          exceptAppointmentId: a.id,
        });
        const row = yield* moveAppointment(
          d.organizationId,
          a,
          { startMs, clinicianId, clinicianName, durationMinutes: type.durationMinutes },
          patientActor(patient.displayName),
          isoAt(now),
        );
        return toPatientAppointment(row, s, now);
      }),
    );
  });

export const patientCancel = (d: DevicePrincipal, id: string, input: PatientCancelInput) =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    return yield* orgWrite(
      d.organizationId,
      Effect.gen(function* () {
        const s = yield* repo.getSettings(d.organizationId);
        yield* assertCurrentDeviceLink(d);
        const patient = yield* requirePatient(d.organizationId, d.subject);
        const a = yield* requireOwnAppointment(d, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireChangeable(a, s, now, "cancelled");
        const row = yield* closeAppointment(
          d.organizationId,
          a,
          "cancelled",
          cleanReason(input.reason) ?? "Cancelled by the patient",
          patientActor(patient.displayName),
          isoAt(now),
        );
        return toPatientAppointment(row, s, now);
      }),
    );
  });

const sameCode = (given: string, expected: string) => {
  const a = Buffer.from(given.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export const patientCheckIn = (
  d: DevicePrincipal,
  id: string,
  input: PatientCheckInInput,
  openEncounter: OpenEncounter,
) =>
  Effect.gen(function* () {
    const now = yield* nowMillis;
    const at = isoAt(now);
    return yield* orgTransaction(
      d.organizationId,
      Effect.gen(function* () {
        const s = yield* repo.getSettings(d.organizationId);
        yield* assertCurrentDeviceLink(d);
        const patient = yield* requirePatient(d.organizationId, d.subject);
        const a = yield* requireOwnAppointment(d, id);
        yield* requireRevision(a, input.expectedRevision);
        yield* requireScheduled(a, "checked in");
        const startMs = Date.parse(a.start);
        if (now < startMs - s.selfCheckInOpensMinutesBefore * MINUTE_MS) {
          return yield* conflict(`Check-in opens ${s.selfCheckInOpensMinutesBefore} minutes before your appointment.`);
        }
        if (now > startMs + s.selfCheckInClosesMinutesAfter * MINUTE_MS) {
          return yield* conflict("It is too late to check in from the app. Please see the front desk.");
        }
        if (s.selfCheckInRequiresCode) {
          const expected = yield* repo.checkInCodeFor(d.organizationId, zonedParts(now, s.timeZone).date);
          if (!input.checkInCode || expected === undefined || !sameCode(input.checkInCode, expected)) {
            return yield* forbidden("Enter the check-in code shown at the front desk.");
          }
        }
        if (input.contact) {
          if (input.contact.expectedRevision !== patient.revision)
            return yield* conflict("Contact details changed. Reopen check-in to review them.");
          const phone = input.contact.phone.trim();
          if (phone && !/\d/.test(phone)) return yield* invalid("Enter a phone number.");
          const email = input.contact.email.trim();
          if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) return yield* invalid("Enter a valid email address.");
          if (yield* repo.updatePatientContact(d.organizationId, d.subject, { phone, email })) {
            // The same trail as a registry edit at the desk, attributed to the patient.
            yield* appendAudit(d.organizationId, {
              type: "patient-updated",
              at,
              actor: { kind: "patient", id: d.subject },
              subject: d.subject,
              details: { source: "self-check-in", fields: ["phone", "email"] },
            });
          }
        }
        const { row } = yield* checkInAppointment(
          d.organizationId,
          a,
          {
            reasonForVisit: input.reasonForVisit === undefined ? a.reasonForVisit : cleanReason(input.reasonForVisit),
            source: "patient-app",
            actor: patientActor(patient.displayName),
            auditActor: { kind: "patient", id: d.subject },
            at,
          },
          openEncounter,
        );
        return toPatientAppointment(row, s, now);
      }),
    );
  });
