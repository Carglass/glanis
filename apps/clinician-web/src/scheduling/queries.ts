import type { Appointment } from "@glanis/api-contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { call } from "../api/runtime";

export const schedulingKey = ["scheduling"] as const;
const key = (...parts: unknown[]) => [...schedulingKey, ...parts] as const;

export function useSchedulingSettings() {
  return useQuery({ queryKey: key("settings"), queryFn: () => call((api) => api.scheduling.settings()) });
}

export function useProviders() {
  return useQuery({
    queryKey: key("providers"),
    queryFn: () => call((api) => api.scheduling.providers()).then((r) => r.providers),
  });
}

export function useAppointmentTypes() {
  return useQuery({
    queryKey: key("types"),
    queryFn: () => call((api) => api.scheduling.listAppointmentTypes()).then((r) => r.appointmentTypes),
  });
}

export function useScheduleTemplates() {
  return useQuery({
    queryKey: key("templates"),
    queryFn: () => call((api) => api.scheduling.listScheduleTemplates()).then((r) => r.templates),
  });
}

export function useAppointments(range: { from: string; to: string } | null, clinicianId?: string) {
  return useQuery({
    queryKey: key("appointments", range?.from, range?.to, clinicianId ?? null),
    enabled: range !== null,
    queryFn: (): Promise<readonly Appointment[]> => {
      // `enabled` stops automatic fetches without a range; a manual refetch still lands here.
      if (!range) return Promise.reject(new Error("No appointment range"));
      return call((api) =>
        api.scheduling.listAppointments({
          query: {
            from: range.from,
            to: range.to,
            ...(clinicianId ? { clinicianId: clinicianId as never } : {}),
          },
        }),
      ).then((r) => r.appointments);
    },
    // The front desk watches the day change: self-check-ins and bookings from the Patient App.
    refetchInterval: 30_000,
  });
}

export function useSlots(
  query: { from: string; to: string; appointmentTypeId: string; movingId?: string; clinicianId?: string } | null,
) {
  return useQuery({
    queryKey: key("slots", query),
    enabled: query !== null && query.appointmentTypeId !== "",
    queryFn: () => {
      // `enabled` stops automatic fetches without a query; a manual refetch still lands here.
      if (!query) return Promise.reject(new Error("No slot query"));
      return call((api) =>
        api.scheduling.slots({
          query: {
            from: query.from,
            to: query.to,
            appointmentTypeId: query.appointmentTypeId,
            ...(query.movingId ? { movingId: query.movingId } : {}),
            ...(query.clinicianId ? { clinicianId: query.clinicianId as never } : {}),
          },
        }),
      );
    },
  });
}

export function useHistory(appointmentId: string) {
  return useQuery({
    queryKey: key("history", appointmentId),
    queryFn: () => call((api) => api.scheduling.history({ params: { appointmentId } })).then((r) => r.events),
  });
}

export function useCheckInCode(enabled: boolean, today: string) {
  return useQuery({
    queryKey: key("check-in-code", today),
    enabled,
    queryFn: () => call((api) => api.scheduling.checkInCode()),
    refetchInterval: 10 * 60_000,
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
      [key("appointments"), key("slots"), key("history"), ["encounters"]].map((queryKey) =>
        qc.invalidateQueries({ queryKey }),
      ),
    );
}
