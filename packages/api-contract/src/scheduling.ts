import { ClinicianId, Identifier, IsoDate, IsoDateTime, Subject } from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { DomainErrors } from "./errors";

/**
 * Scheduling & check-in: provider schedule templates, appointment types, the front-desk calendar
 * and the linked patient's own booking and self-check-in.
 *
 * The groups carry no auth middleware here (that would need an import cycle with `./api`):
 * `GlanisApi` adds `SchedulingApi.middleware(ClinicianAuth)` and
 * `PatientSchedulingApi.middleware(DeviceAuth)`.
 *
 * Appointment lifecycle: `scheduled → checked_in | cancelled | no_show`. Every change, including a
 * reschedule, appends an `AppointmentStatusEvent`. Check-in opens the visit's `Encounter`.
 */

const Text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const Int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));

/** A wall-clock time of day in the clinic's time zone, `HH:MM` (24-hour). `/u` keeps it in the OpenAPI document. */
export const LocalTime = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u));
/** An IANA time zone name, e.g. `Europe/Paris`. The node checks that it is known. */
export const TimeZoneName = Text(64);
/** ISO weekday: 1 = Monday … 7 = Sunday. */
export const Weekday = Int(1, 7);

export const SchedulingSettings = Schema.Struct({
  /** The zone schedule templates, calendar days and the daily check-in code are read in. */
  timeZone: TimeZoneName,
  /** Self-check-in from the Patient App needs the code shown at the front desk. */
  selfCheckInRequiresCode: Schema.Boolean,
  /** How early before the start a patient may check themselves in. */
  selfCheckInOpensMinutesBefore: Int(0, 1440),
  /** How late after the start a patient may still check themselves in. */
  selfCheckInClosesMinutesAfter: Int(0, 1440),
  /** A patient cannot cancel or reschedule in the app later than this before the start. */
  patientCancelCutoffHours: Int(0, 168),
  /** How far ahead the Patient App offers slots. */
  patientBookingHorizonDays: Int(1, 365),
});
export type SchedulingSettings = typeof SchedulingSettings.Type;

export const Provider = Schema.Struct({ id: ClinicianId, displayName: Schema.String });
export type Provider = typeof Provider.Type;

export const ScheduleTemplateInput = Schema.Struct({
  clinicianId: ClinicianId,
  weekday: Weekday,
  startTime: LocalTime,
  endTime: LocalTime,
  slotMinutes: Int(5, 240),
  effectiveFrom: IsoDate,
  /** Inclusive last day; `null` repeats indefinitely. */
  effectiveTo: Schema.NullOr(IsoDate),
});
export type ScheduleTemplateInput = typeof ScheduleTemplateInput.Type;

/** One weekly recurring block of a provider's bookable time. */
export const ScheduleTemplate = Schema.Struct({ id: Identifier, ...ScheduleTemplateInput.fields });
export type ScheduleTemplate = typeof ScheduleTemplate.Type;

export const AppointmentTypeInput = Schema.Struct({
  name: Text(100),
  durationMinutes: Int(5, 480),
  /** Linked patients may book this type themselves in the Patient App. */
  patientBookable: Schema.Boolean,
  active: Schema.Boolean,
  /** The visit note template (an encounter note template id) the encounter opens with. */
  noteTemplateId: Schema.NullOr(Identifier),
});
export type AppointmentTypeInput = typeof AppointmentTypeInput.Type;

export const AppointmentType = Schema.Struct({ id: Identifier, ...AppointmentTypeInput.fields });
export type AppointmentType = typeof AppointmentType.Type;

export const AppointmentStatus = Schema.Literals(["scheduled", "checked_in", "cancelled", "no_show"]);
export type AppointmentStatus = typeof AppointmentStatus.Type;

export const CheckInSource = Schema.Literals(["front-desk", "patient-app"]);
export type CheckInSource = typeof CheckInSource.Type;

/** An encounter's clinical lifecycle. An encounter is created at check-in. */
export const EncounterStatus = Schema.Literals(["arrived", "roomed", "in_progress", "signed", "cancelled"]);
export type EncounterStatus = typeof EncounterStatus.Type;

/** How far a checked-in patient's visit has come. No clinical content: the front desk sees it too. */
export const VisitProgress = Schema.Struct({
  status: EncounterStatus,
  /** Someone has saved rooming details, though the status is still `arrived`. */
  roomingStarted: Schema.Boolean,
  roomedAt: Schema.NullOr(IsoDateTime),
  /** The signed visit was retracted as wrong patient and can no longer be opened. */
  misfiled: Schema.Boolean,
});
export type VisitProgress = typeof VisitProgress.Type;

export const Appointment = Schema.Struct({
  id: Identifier,
  subject: Subject,
  patientName: Schema.String,
  /** With the MRN, tells apart patients who share a name. */
  birthDate: IsoDate,
  mrn: Schema.String,
  clinicianId: ClinicianId,
  clinicianName: Schema.String,
  appointmentTypeId: Identifier,
  appointmentTypeName: Schema.String,
  start: IsoDateTime,
  end: IsoDateTime,
  status: AppointmentStatus,
  walkIn: Schema.Boolean,
  bookedBy: Schema.Literals(["staff", "patient"]),
  /** Clinical: only physicians and nurses see it; `null` for everyone else. */
  reasonForVisit: Schema.NullOr(Schema.String),
  encounterId: Schema.NullOr(Identifier),
  /** `null` until check-in. */
  visit: Schema.NullOr(VisitProgress),
  checkedInAt: Schema.NullOr(IsoDateTime),
  checkInSource: Schema.NullOr(CheckInSource),
  cancelReason: Schema.NullOr(Schema.String),
  /** Increments with every change; desk mutations send it back as `expectedRevision`. */
  revision: Schema.Int,
});
export type Appointment = typeof Appointment.Type;

export const StatusActor = Schema.Struct({
  kind: Schema.Literals(["staff", "patient"]),
  clinicianId: Schema.NullOr(ClinicianId),
  displayName: Schema.String,
});

/** One append-only entry of an appointment's status history. */
export const AppointmentStatusEvent = Schema.Struct({
  seq: Schema.Int,
  appointmentId: Identifier,
  action: Schema.Literals(["booked", "walked_in", "rescheduled", "cancelled", "no_show", "checked_in"]),
  fromStatus: Schema.NullOr(AppointmentStatus),
  toStatus: AppointmentStatus,
  actor: StatusActor,
  reason: Schema.NullOr(Schema.String),
  start: IsoDateTime,
  clinicianId: ClinicianId,
  /** For a reschedule: the time and provider it moved from. */
  previousStart: Schema.NullOr(IsoDateTime),
  previousClinicianId: Schema.NullOr(ClinicianId),
  at: IsoDateTime,
});
export type AppointmentStatusEvent = typeof AppointmentStatusEvent.Type;

export const Slot = Schema.Struct({
  clinicianId: ClinicianId,
  clinicianName: Schema.String,
  start: IsoDateTime,
  end: IsoDateTime,
});
export type Slot = typeof Slot.Type;

/**
 * Why a slot query came back empty, so the caller can say what to fix instead of "no open times":
 * - `no_providers`: no active physician (or the chosen one is not an active physician).
 * - `no_schedule`: no bookable hours are set up for the provider(s) at all.
 * - `no_hours`: bookable hours exist, but none fall in the range (another weekday, outside a
 *   block's dates, or too short for the appointment type).
 * - `past`: the range's bookable hours have already started or ended.
 * - `fully_booked`: hours fall in the range, and every one that fits is taken.
 * - `beyond_horizon`: the range starts after the furthest day the Patient App may book.
 */
export const SlotsEmptyReason = Schema.Literals([
  "no_providers",
  "no_schedule",
  "no_hours",
  "past",
  "fully_booked",
  "beyond_horizon",
]);
export type SlotsEmptyReason = typeof SlotsEmptyReason.Type;

export const SlotsResult = Schema.Struct({
  slots: Schema.Array(Slot),
  /** `null` when `slots` has any; otherwise why there are none. */
  empty: Schema.NullOr(SlotsEmptyReason),
  /**
   * When `slots` is empty but the provider(s) have hours: the first free slot after the range,
   * within the next 62 days (and, in the Patient App, the booking horizon). `null` otherwise.
   */
  nextAvailable: Schema.NullOr(Slot),
});
export type SlotsResult = typeof SlotsResult.Type;

const ReasonForVisit = Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))));
const Revision = { expectedRevision: Schema.Int };

export const PatientBookInput = Schema.Struct({
  clinicianId: ClinicianId,
  appointmentTypeId: Identifier,
  start: IsoDateTime,
  reasonForVisit: ReasonForVisit,
});
export type PatientBookInput = typeof PatientBookInput.Type;

export const BookAppointmentInput = Schema.Struct({ subject: Subject, ...PatientBookInput.fields });
export type BookAppointmentInput = typeof BookAppointmentInput.Type;

export const RescheduleInput = Schema.Struct({
  start: IsoDateTime,
  clinicianId: Schema.optionalKey(ClinicianId),
  ...Revision,
});
export type RescheduleInput = typeof RescheduleInput.Type;

export const CancelInput = Schema.Struct({ reason: Text(500), ...Revision });
export type CancelInput = typeof CancelInput.Type;

export const NoShowInput = Schema.Struct(Revision);
export type NoShowInput = typeof NoShowInput.Type;

export const CheckInInput = Schema.Struct({ reasonForVisit: ReasonForVisit, ...Revision });
export type CheckInInput = typeof CheckInInput.Type;

/** A patient seen without a booking: an appointment starting now, checked in at once. */
export const WalkInInput = Schema.Struct({
  submissionId: Schema.String.check(Schema.isUUID(4)),
  subject: Subject,
  clinicianId: ClinicianId,
  appointmentTypeId: Identifier,
  reasonForVisit: ReasonForVisit,
});
export type WalkInInput = typeof WalkInInput.Type;

export const CheckInResult = Schema.Struct({ appointment: Appointment, encounterId: Identifier });
export type CheckInResult = typeof CheckInResult.Type;

/** Today's front-desk code for Patient App self-check-in, in the clinic's time zone. */
export const CheckInCode = Schema.Struct({ date: IsoDate, code: Schema.String, required: Schema.Boolean });
export type CheckInCode = typeof CheckInCode.Type;

const RangeQuery = { from: IsoDateTime, to: IsoDateTime };
const SlotsQuery = {
  ...RangeQuery,
  appointmentTypeId: Identifier,
  movingId: Schema.optionalKey(Identifier),
  clinicianId: Schema.optionalKey(ClinicianId),
};
const appointmentParam = { appointmentId: Identifier };
const idParam = { id: Identifier };

export class SchedulingApi extends HttpApiGroup.make("scheduling")
  .add(HttpApiEndpoint.get("settings", "/scheduling/settings", { success: SchedulingSettings, error: DomainErrors }))
  .add(
    HttpApiEndpoint.put("updateSettings", "/scheduling/settings", {
      payload: SchedulingSettings,
      success: SchedulingSettings,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("providers", "/scheduling/providers", {
      success: Schema.Struct({ providers: Schema.Array(Provider) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listScheduleTemplates", "/scheduling/schedule-templates", {
      success: Schema.Struct({ templates: Schema.Array(ScheduleTemplate) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createScheduleTemplate", "/scheduling/schedule-templates", {
      payload: ScheduleTemplateInput,
      success: ScheduleTemplate,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateScheduleTemplate", "/scheduling/schedule-templates/:id", {
      params: idParam,
      payload: ScheduleTemplateInput,
      success: ScheduleTemplate,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteScheduleTemplate", "/scheduling/schedule-templates/:id", {
      params: idParam,
      success: HttpApiSchema.NoContent,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listAppointmentTypes", "/scheduling/appointment-types", {
      success: Schema.Struct({ appointmentTypes: Schema.Array(AppointmentType) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createAppointmentType", "/scheduling/appointment-types", {
      payload: AppointmentTypeInput,
      success: AppointmentType,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateAppointmentType", "/scheduling/appointment-types/:id", {
      params: idParam,
      payload: AppointmentTypeInput,
      success: AppointmentType,
      error: DomainErrors,
    }),
  )
  .add(
    // At most 31 days; `clinicianId` narrows to one provider's column.
    HttpApiEndpoint.get("listAppointments", "/scheduling/appointments", {
      query: { ...RangeQuery, clinicianId: Schema.optionalKey(ClinicianId) },
      success: Schema.Struct({ appointments: Schema.Array(Appointment) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("slots", "/scheduling/slots", {
      query: SlotsQuery,
      success: SlotsResult,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("book", "/scheduling/appointments", {
      payload: BookAppointmentInput,
      success: Appointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("reschedule", "/scheduling/appointments/:appointmentId/reschedule", {
      params: appointmentParam,
      payload: RescheduleInput,
      success: Appointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("cancel", "/scheduling/appointments/:appointmentId/cancel", {
      params: appointmentParam,
      payload: CancelInput,
      success: Appointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("markNoShow", "/scheduling/appointments/:appointmentId/no-show", {
      params: appointmentParam,
      payload: NoShowInput,
      success: Appointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("checkIn", "/scheduling/appointments/:appointmentId/check-in", {
      params: appointmentParam,
      payload: CheckInInput,
      success: CheckInResult,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("walkIn", "/scheduling/walk-ins", {
      payload: WalkInInput,
      success: CheckInResult,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("history", "/scheduling/appointments/:appointmentId/history", {
      params: appointmentParam,
      success: Schema.Struct({ events: Schema.Array(AppointmentStatusEvent) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("checkInCode", "/scheduling/check-in-code", { success: CheckInCode, error: DomainErrors }),
  ) {}

// ── Patient App (device) ────────────────────────────────────────────────

export const PatientAppointmentType = Schema.Struct({
  id: Identifier,
  name: Schema.String,
  durationMinutes: Schema.Int,
});

/** The linked patient's own appointment, with what the app may offer for it. */
export const PatientAppointment = Schema.Struct({
  revision: Schema.Int,
  id: Identifier,
  clinicianId: ClinicianId,
  clinicianName: Schema.String,
  appointmentTypeId: Identifier,
  appointmentTypeName: Schema.String,
  start: IsoDateTime,
  end: IsoDateTime,
  status: AppointmentStatus,
  reasonForVisit: Schema.NullOr(Schema.String),
  checkedInAt: Schema.NullOr(IsoDateTime),
  /** Until when the app may cancel or reschedule it (`null`: not any more). */
  changeableUntil: Schema.NullOr(IsoDateTime),
  /** The self-check-in window (`null` unless the appointment is still `scheduled`). */
  checkInOpensAt: Schema.NullOr(IsoDateTime),
  checkInClosesAt: Schema.NullOr(IsoDateTime),
  checkInCodeRequired: Schema.Boolean,
});
export type PatientAppointment = typeof PatientAppointment.Type;

export const PatientCancelInput = Schema.Struct({
  expectedRevision: Schema.Int,
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type PatientCancelInput = typeof PatientCancelInput.Type;

export const PatientCheckInInput = Schema.Struct({
  ...Revision,
  checkInCode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
  reasonForVisit: ReasonForVisit,
  /** The patient confirms (or corrects) the clinic's contact details for them. */
  contact: Schema.optionalKey(
    Schema.Struct({
      phone: Schema.String.check(Schema.isMaxLength(40)),
      email: Schema.String.check(Schema.isMaxLength(254)),
      expectedRevision: Schema.Int,
    }),
  ),
});
export type PatientCheckInInput = typeof PatientCheckInInput.Type;

export const PatientSchedulingOverview = Schema.Struct({
  appointmentTypes: Schema.Array(PatientAppointmentType),
  providers: Schema.Array(Provider),
  timeZone: TimeZoneName,
  bookingHorizonDays: Schema.Int,
  /** The contact details on file, to confirm at check-in. */
  contact: Schema.Struct({ phone: Schema.String, email: Schema.String, revision: Schema.Int }),
});
export type PatientSchedulingOverview = typeof PatientSchedulingOverview.Type;

export class PatientSchedulingApi extends HttpApiGroup.make("patientScheduling")
  .add(
    HttpApiEndpoint.get("overview", "/patient-scheduling/overview", {
      success: PatientSchedulingOverview,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("slots", "/patient-scheduling/slots", {
      query: SlotsQuery,
      success: SlotsResult,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("appointments", "/patient-scheduling/appointments", {
      success: Schema.Struct({ appointments: Schema.Array(PatientAppointment) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("book", "/patient-scheduling/appointments", {
      payload: PatientBookInput,
      success: PatientAppointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("reschedule", "/patient-scheduling/appointments/:appointmentId/reschedule", {
      params: appointmentParam,
      payload: RescheduleInput,
      success: PatientAppointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("cancel", "/patient-scheduling/appointments/:appointmentId/cancel", {
      params: appointmentParam,
      payload: PatientCancelInput,
      success: PatientAppointment,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("checkIn", "/patient-scheduling/appointments/:appointmentId/check-in", {
      params: appointmentParam,
      payload: PatientCheckInInput,
      success: PatientAppointment,
      error: DomainErrors,
    }),
  ) {}
