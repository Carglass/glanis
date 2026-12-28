import type { ClinicianId } from "@glanis/domain";
import { queryOptions, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { call, read } from "../api/runtime";

const schedulingKey = ["scheduling"] as const;
const key = (...parts: unknown[]) => [...schedulingKey, ...parts] as const;

const settingsQuery = queryOptions({
  queryKey: key("settings"),
  queryFn: () => read((api) => api.scheduling.settings()),
});
const providersQuery = queryOptions({
  queryKey: key("providers"),
  queryFn: () => call((api) => api.scheduling.providers()).then((r) => r.providers),
});
const typesQuery = queryOptions({
  queryKey: key("types"),
  queryFn: () => call((api) => api.scheduling.listAppointmentTypes()).then((r) => r.appointmentTypes),
});
const templatesQuery = queryOptions({
  queryKey: key("templates"),
  queryFn: () => call((api) => api.scheduling.listScheduleTemplates()).then((r) => r.templates),
});

/** Every view of the appointments: the calendar's ranges and today's list. */
export const appointmentsKey = key("appointments");

// Clinic setup for the administrator's forms, at the app's short default age: saves carry no
// revision check, so a form opened on older data could overwrite a colleague's change.
export const useSchedulingSettings = () => useQuery(settingsQuery);
export const useProviders = () => useQuery(providersQuery);
export const useAppointmentTypes = () => useQuery(typesQuery);
export const useScheduleTemplates = () => useQuery(templatesQuery);

/** The app's default age (session.tsx), for data the desk should replace at the next opportunity. */
const SHORT_AGE = 5_000;
/** The desk only reads clinic setup, which changes rarely. Longer would hide an administrator's fix. */
const SETUP_AGE = 60_000;

// The same setup for the desk calendar. Every desk component must use these: one observer with a
// shorter age refetches for all. A missing part keeps the short age, so its fix shows sooner.
export const useDeskSettings = () => useQuery({ ...settingsQuery, staleTime: SETUP_AGE });
export const useDeskProviders = () =>
  useQuery({ ...providersQuery, staleTime: (q) => (q.state.data?.length ? SETUP_AGE : SHORT_AGE) });
export const useDeskAppointmentTypes = () =>
  useQuery({ ...typesQuery, staleTime: (q) => (q.state.data?.some((t) => t.active) ? SETUP_AGE : SHORT_AGE) });
export const useDeskScheduleTemplates = () =>
  useQuery({ ...templatesQuery, staleTime: (q) => (q.state.data?.length ? SETUP_AGE : SHORT_AGE) });

export function useAppointments(range: { from: string; to: string } | null, clinicianId?: ClinicianId | "") {
  return useQuery({
    queryKey: key("appointments", range?.from, range?.to, clinicianId ?? null),
    queryFn: range
      ? () =>
          read((api) =>
            api.scheduling.listAppointments({ query: { ...range, ...(clinicianId ? { clinicianId } : {}) } }),
          ).then((r) => r.appointments)
      : skipToken,
    // The front desk watches the day change: self-check-ins and bookings from the Patient App.
    refetchInterval: 30_000,
  });
}

export function useSlots(
  query: { from: string; to: string; appointmentTypeId: string; movingId?: string; clinicianId?: ClinicianId } | null,
) {
  return useQuery({
    queryKey: key("slots", query),
    queryFn: query ? () => call((api) => api.scheduling.slots({ query })) : skipToken,
  });
}

export function useHistory(appointmentId: string) {
  return useQuery({
    queryKey: key("history", appointmentId),
    queryFn: () => call((api) => api.scheduling.history({ params: { appointmentId } })).then((r) => r.events),
  });
}

const CODE_AGE = 10 * 60_000;

export function useCheckInCode(enabled: boolean, today: string) {
  return useQuery({
    queryKey: key("check-in-code", today),
    enabled,
    queryFn: () => call((api) => api.scheduling.checkInCode()),
    // The code is fixed for the clinic day. An answer for another day (this computer's clock is off,
    // or the clinic's time zone was not known yet) is not shown, so replace it soon.
    staleTime: (q) => (q.state.data?.date === today ? CODE_AGE : SHORT_AGE),
    refetchInterval: CODE_AGE,
  });
}

/** After a configuration change: everything derived from it moves too. */
export function useInvalidateScheduling() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: schedulingKey }),
      qc.invalidateQueries({ queryKey: ["encounters"] }),
    ]);
}

/**
 * After a desk action (book, walk-in, check-in, cancel, reschedule, no-show): the calendar, slots,
 * histories and visits. Clinic configuration and the daily check-in code do not depend on these.
 */
export function useInvalidateAppointments() {
  const qc = useQueryClient();
  return () =>
    Promise.all(
      [appointmentsKey, key("slots"), key("history"), ["encounters"]].map((queryKey) =>
        qc.invalidateQueries({ queryKey }),
      ),
    );
}
