import { GlanisApi } from "@glanis/api-contract";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as scheduling from "../services/scheduling";
import { asClinician, asDevice } from "./handler";

export interface SchedulingHandlerOptions {
  /** Opens the visit's encounter at check-in (`openEncounterAtCheckIn`). */
  readonly openEncounter: scheduling.OpenEncounter;
}

/** Handlers for the `scheduling` (front desk, admin) and `patientScheduling` (Patient App) groups. */
export const schedulingHandlers = (options: SchedulingHandlerOptions) =>
  Layer.mergeAll(
    HttpApiBuilder.group(GlanisApi, "scheduling", (h) =>
      h.handleAll({
        settings: () => asClinician((p) => scheduling.settings(p)),
        updateSettings: ({ payload }) => asClinician((p) => scheduling.updateSettings(p, payload)),
        providers: () => asClinician((p) => scheduling.providers(p)),
        listScheduleTemplates: () => asClinician((p) => scheduling.listScheduleTemplates(p)),
        createScheduleTemplate: ({ payload }) => asClinician((p) => scheduling.createScheduleTemplate(p, payload)),
        updateScheduleTemplate: ({ params, payload }) =>
          asClinician((p) => scheduling.updateScheduleTemplate(p, params.id, payload)),
        deleteScheduleTemplate: ({ params }) => asClinician((p) => scheduling.deleteScheduleTemplate(p, params.id)),
        listAppointmentTypes: () => asClinician((p) => scheduling.listAppointmentTypes(p)),
        createAppointmentType: ({ payload }) => asClinician((p) => scheduling.createAppointmentType(p, payload)),
        updateAppointmentType: ({ params, payload }) =>
          asClinician((p) => scheduling.updateAppointmentType(p, params.id, payload)),
        listAppointments: ({ query }) => asClinician((p) => scheduling.listAppointments(p, query)),
        slots: ({ query }) => asClinician((p) => scheduling.slots(p, query)),
        book: ({ payload }) => asClinician((p) => scheduling.book(p, payload)),
        reschedule: ({ params, payload }) =>
          asClinician((p) => scheduling.reschedule(p, params.appointmentId, payload)),
        cancel: ({ params, payload }) => asClinician((p) => scheduling.cancel(p, params.appointmentId, payload)),
        markNoShow: ({ params, payload }) =>
          asClinician((p) => scheduling.markNoShow(p, params.appointmentId, payload)),
        checkIn: ({ params, payload }) =>
          asClinician((p) => scheduling.checkIn(p, params.appointmentId, payload, options.openEncounter)),
        walkIn: ({ payload }) => asClinician((p) => scheduling.walkIn(p, payload, options.openEncounter)),
        history: ({ params }) => asClinician((p) => scheduling.history(p, params.appointmentId)),
        checkInCode: () => asClinician((p) => scheduling.checkInCode(p)),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "patientScheduling", (h) =>
      h.handleAll({
        overview: () => asDevice((d) => scheduling.patientOverview(d)),
        slots: ({ query }) => asDevice((d) => scheduling.patientSlots(d, query)),
        appointments: () => asDevice((d) => scheduling.patientAppointments(d)),
        book: ({ payload }) => asDevice((d) => scheduling.patientBook(d, payload)),
        reschedule: ({ params, payload }) =>
          asDevice((d) => scheduling.patientReschedule(d, params.appointmentId, payload)),
        cancel: ({ params, payload }) => asDevice((d) => scheduling.patientCancel(d, params.appointmentId, payload)),
        checkIn: ({ params, payload }) =>
          asDevice((d) => scheduling.patientCheckIn(d, params.appointmentId, payload, options.openEncounter)),
      }),
    ),
  );
