import type { Appointment } from "@glanis/api-contract";
import { useEffect, useState } from "react";
import { useTracker } from "../encounters/client";
import { useAppointments, useDeskSettings } from "../scheduling/queries";
import { addDays, dayOf, dayRange } from "../scheduling/time";
import { useSignedIn } from "../session/session";
import { carriedOver, leftOpen } from "./today";

/** The lists refresh every 30 or 60 seconds: this old, one has missed several. */
const OVERDUE_MS = 180_000;

/** The current time, moving every half minute, for waiting times. */
function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * The clinic day's appointments (shared with the calendar's cache), with what is left of the evening
 * before, and the visits left open earlier.
 * `failed` means the shown data is no longer current: a list that stopped updating must say so.
 */
export function useToday() {
  const { session } = useSignedIn();
  const { role } = session.clinician;
  const now = useNow();
  const settings = useDeskSettings();
  const timeZone = settings.data?.timeZone ?? "UTC";
  const date = dayOf(now, timeZone);
  const day = settings.data ? dayRange(date, 1, timeZone) : null;
  const today = useAppointments(day);
  const yesterday = useAppointments(settings.data ? dayRange(addDays(date, -1), 1, timeZone) : null);
  const tracker = useTracker(role === "physician" || role === "nurse");
  // A refresh that never answers does not fail either.
  const old = (q: { isError: boolean; data: unknown; dataUpdatedAt: number }) =>
    q.isError || (q.data !== undefined && now - q.dataUpdatedAt > OVERDUE_MS);
  const appointments =
    day && today.data && yesterday.data ? [...carriedOver(yesterday.data, day.from, now), ...today.data] : undefined;
  return {
    now,
    timeZone,
    appointments,
    /** Where the calendar opens this appointment. */
    inCalendar: (a: Appointment) => {
      const its = dayOf(Date.parse(a.start), timeZone);
      return { appointment: a.id, ...(its === date ? {} : { day: its }) };
    },
    leftOpen: day && appointments && tracker.data ? leftOpen(tracker.data, appointments, day.from) : [],
    updatedAt: Math.min(today.dataUpdatedAt, yesterday.dataUpdatedAt),
    failed: settings.isError || old(today) || old(yesterday),
    leftOpenFailed: old(tracker),
    retry: () => {
      if (settings.isError) void settings.refetch();
      if (settings.data) {
        void today.refetch();
        void yesterday.refetch();
      }
      if (old(tracker)) void tracker.refetch();
    },
  };
}
