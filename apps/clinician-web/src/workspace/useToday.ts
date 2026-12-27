import { useEffect, useState } from "react";
import { useTracker } from "../encounters/client";
import { useAppointments, useDeskSettings } from "../scheduling/queries";
import { dayOf, dayRange } from "../scheduling/time";
import { useSignedIn } from "../session/session";
import { leftOpen } from "./today";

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
 * The clinic day's appointments (shared with the calendar's cache) and the visits left open before it.
 * `failed` means the shown data is no longer current: a list that stopped updating must say so.
 */
export function useToday() {
  const { session } = useSignedIn();
  const { role } = session.clinician;
  const now = useNow();
  const settings = useDeskSettings();
  const timeZone = settings.data?.timeZone ?? "UTC";
  const day = settings.data ? dayRange(dayOf(now, timeZone), 1, timeZone) : null;
  const appointments = useAppointments(day);
  const tracker = useTracker(role === "physician" || role === "nurse");
  return {
    now,
    timeZone,
    appointments: appointments.data,
    leftOpen: day && appointments.data && tracker.data ? leftOpen(tracker.data, appointments.data, day.from) : [],
    updatedAt: appointments.dataUpdatedAt,
    failed: settings.isError || appointments.isError,
    leftOpenFailed: tracker.isError,
    retry: () => {
      if (settings.isError) void settings.refetch();
      if (settings.data) void appointments.refetch();
      if (tracker.isError) void tracker.refetch();
    },
  };
}
