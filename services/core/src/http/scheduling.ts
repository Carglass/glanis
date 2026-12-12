import {
  Conflict,
  CurrentClinician,
  CurrentDevice,
  Forbidden,
  GlanisApi,
  Invalid,
  NotFound,
  Unauthorized,
} from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as scheduling from "../services/scheduling";

export interface SchedulingHandlerOptions {
  /** Opens the visit's encounter at check-in (`openEncounterAtCheckIn`). */
  readonly openEncounter: scheduling.OpenEncounter;
}

type DomainError = Forbidden | NotFound | Conflict | Invalid;

const isDomainError = (e: unknown): e is DomainError =>
  e instanceof Forbidden || e instanceof NotFound || e instanceof Conflict || e instanceof Invalid;

/** Contract errors stay typed; anything else (SQL, infrastructure) is a defect answered 500. */
const handled = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DomainError, R> =>
  Effect.catch(effect, (e) => (isDomainError(e) ? Effect.fail(e) : Effect.die(e)));

/** Device calls may also find their credential revoked mid-request. */
const handledDevice = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DomainError | Unauthorized, R> =>
  Effect.catch(effect, (e) => (isDomainError(e) || e instanceof Unauthorized ? Effect.fail(e) : Effect.die(e)));

const asStaff = <A, E, R>(f: (p: typeof CurrentClinician.Service) => Effect.Effect<A, E, R>) =>
  handled(Effect.flatMap(CurrentClinician, f));

const asPatient = <A, E, R>(f: (d: typeof CurrentDevice.Service) => Effect.Effect<A, E, R>) =>
  handledDevice(Effect.flatMap(CurrentDevice, f));

/** Handlers for the `scheduling` (front desk, admin) and `patientScheduling` (Patient App) groups. */
export const schedulingHandlers = (options: SchedulingHandlerOptions) =>
  Layer.mergeAll(
    HttpApiBuilder.group(GlanisApi, "scheduling", (h) =>
      h.handleAll({
        settings: () => asStaff((p) => scheduling.settings(p)),
        updateSettings: ({ payload }) => asStaff((p) => scheduling.updateSettings(p, payload)),
        providers: () => asStaff((p) => scheduling.providers(p)),
        listScheduleTemplates: () => asStaff((p) => scheduling.listScheduleTemplates(p)),
        createScheduleTemplate: ({ payload }) => asStaff((p) => scheduling.createScheduleTemplate(p, payload)),
        updateScheduleTemplate: ({ params, payload }) =>
          asStaff((p) => scheduling.updateScheduleTemplate(p, params.id, payload)),
        deleteScheduleTemplate: ({ params }) => asStaff((p) => scheduling.deleteScheduleTemplate(p, params.id)),
        listAppointmentTypes: () => asStaff((p) => scheduling.listAppointmentTypes(p)),
        createAppointmentType: ({ payload }) => asStaff((p) => scheduling.createAppointmentType(p, payload)),
        updateAppointmentType: ({ params, payload }) =>
          asStaff((p) => scheduling.updateAppointmentType(p, params.id, payload)),
        listAppointments: ({ query }) => asStaff((p) => scheduling.listAppointments(p, query)),
        slots: ({ query }) => asStaff((p) => scheduling.slots(p, query)),
        book: ({ payload }) => asStaff((p) => scheduling.book(p, payload)),
        reschedule: ({ params, payload }) => asStaff((p) => scheduling.reschedule(p, params.appointmentId, payload)),
        cancel: ({ params, payload }) => asStaff((p) => scheduling.cancel(p, params.appointmentId, payload)),
        markNoShow: ({ params, payload }) => asStaff((p) => scheduling.markNoShow(p, params.appointmentId, payload)),
        checkIn: ({ params, payload }) =>
          asStaff((p) => scheduling.checkIn(p, params.appointmentId, payload, options.openEncounter)),
        walkIn: ({ payload }) => asStaff((p) => scheduling.walkIn(p, payload, options.openEncounter)),
        history: ({ params }) => asStaff((p) => scheduling.history(p, params.appointmentId)),
        checkInCode: () => asStaff((p) => scheduling.checkInCode(p)),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "patientScheduling", (h) =>
      h.handleAll({
        overview: () => asPatient((d) => scheduling.patientOverview(d)),
        slots: ({ query }) => asPatient((d) => scheduling.patientSlots(d, query)),
        appointments: () => asPatient((d) => scheduling.patientAppointments(d)),
        book: ({ payload }) => asPatient((d) => scheduling.patientBook(d, payload)),
        reschedule: ({ params, payload }) =>
          asPatient((d) => scheduling.patientReschedule(d, params.appointmentId, payload)),
        cancel: ({ params, payload }) => asPatient((d) => scheduling.patientCancel(d, params.appointmentId, payload)),
        checkIn: ({ params, payload }) =>
          asPatient((d) => scheduling.patientCheckIn(d, params.appointmentId, payload, options.openEncounter)),
      }),
    ),
  );
