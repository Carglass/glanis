import type {
  Client,
  PatientAppointment,
  PatientBookInput,
  PatientCheckInInput,
  PatientSchedulingOverview,
  Slot,
  SlotsResult,
} from "@glanis/api-contract";

/**
 * Booking, rescheduling, cancelling and self-check-in at one linked clinic, with the device's own
 * credential. Obtain it from `PatientWallet#scheduling(organizationId)`.
 */
export interface PatientScheduling {
  overview(): Promise<PatientSchedulingOverview>;
  slots(query: {
    appointmentTypeId: string;
    from: string;
    to: string;
    movingId?: string;
    clinicianId?: string;
  }): Promise<SlotsResult>;
  appointments(): Promise<PatientAppointment[]>;
  book(input: PatientBookInput): Promise<PatientAppointment>;
  reschedule(
    appointmentId: string,
    input: { expectedRevision: number; start: string; clinicianId?: string },
  ): Promise<PatientAppointment>;
  cancel(appointmentId: string, expectedRevision: number, reason?: string): Promise<PatientAppointment>;
  checkIn(appointmentId: string, input: PatientCheckInInput): Promise<PatientAppointment>;
}

type Group = Client["patientScheduling"];

/** Builds the client; `run` supplies the device's group and handles a revoked credential. */
export function makePatientScheduling(run: <A>(call: (api: Group) => Promise<A>) => Promise<A>): PatientScheduling {
  return {
    overview: () => run((api) => api.overview()),
    slots: (query) =>
      run((api) =>
        api.slots({
          query: {
            appointmentTypeId: query.appointmentTypeId,
            from: query.from,
            to: query.to,
            ...(query.movingId ? { movingId: query.movingId } : {}),
            ...(query.clinicianId === undefined ? {} : { clinicianId: query.clinicianId as never }),
          },
        }),
      ),
    appointments: () => run((api) => api.appointments()).then((r) => [...r.appointments]),
    book: (input) => run((api) => api.book({ payload: input })),
    reschedule: (appointmentId, input) =>
      run((api) =>
        api.reschedule({
          params: { appointmentId },
          payload: {
            expectedRevision: input.expectedRevision,
            start: input.start,
            ...(input.clinicianId === undefined ? {} : { clinicianId: input.clinicianId as never }),
          },
        }),
      ),
    cancel: (appointmentId, expectedRevision, reason) =>
      run((api) =>
        api.cancel({ params: { appointmentId }, payload: { expectedRevision, ...(reason ? { reason } : {}) } }),
      ),
    checkIn: (appointmentId, input) => run((api) => api.checkIn({ params: { appointmentId }, payload: input })),
  };
}

// ── Presentation helpers (pure, shared by the app and tests) ───────────

export type CheckInAvailability = "too-early" | "open" | "closed" | "done" | "unavailable";

/** Whether the app may offer self-check-in for `a` at instant `now`. */
export function checkInAvailability(a: PatientAppointment, now: Date): CheckInAvailability {
  if (a.status === "checked_in") return "done";
  if (a.status !== "scheduled" || !a.checkInOpensAt || !a.checkInClosesAt) return "unavailable";
  const t = now.getTime();
  if (t < Date.parse(a.checkInOpensAt)) return "too-early";
  if (t > Date.parse(a.checkInClosesAt)) return "closed";
  return "open";
}

/** Whether the app may still cancel or reschedule `a`. */
export const canChange = (a: PatientAppointment, now: Date): boolean =>
  a.changeableUntil !== null && now.getTime() < Date.parse(a.changeableUntil);

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One formatter per zone: building one is slow, and lists format every slot. Throws on an unknown zone. */
const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
};

/**
 * The clinic's wall clock at `instant`. Mobile `Intl` engines differ (Hermes on iOS and Android):
 * prefer `formatToParts`, fall back to parsing the fixed `en-US` numeric format, and as a last
 * resort show the device's own time rather than failing the screen.
 */
export function wallClockIn(instant: string, timeZone: string): WallClock {
  const date = new Date(instant);
  try {
    const f = formatterFor(timeZone);
    if (typeof f.formatToParts === "function") {
      const parts: Record<string, string> = {};
      for (const p of f.formatToParts(date)) parts[p.type] = p.value;
      if (parts.year && parts.month && parts.day && parts.hour && parts.minute) {
        return {
          year: Number(parts.year),
          month: Number(parts.month),
          day: Number(parts.day),
          hour: Number(parts.hour) % 24,
          minute: Number(parts.minute),
        };
      }
    }
    // "6/2/2026, 00:30" (some engines write "24:30" for midnight).
    const m = /(\d+)\D+(\d+)\D+(\d+)\D+(\d+)\D+(\d+)/.exec(f.format(date));
    if (m) {
      return {
        year: Number(m[3]),
        month: Number(m[1]),
        day: Number(m[2]),
        hour: Number(m[4]) % 24,
        minute: Number(m[5]),
      };
    }
  } catch {
    // Unknown zone on this device: fall through to local time.
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
  };
}

/** The calendar day (`YYYY-MM-DD`) of an instant in `timeZone`. */
export function dayIn(instant: string, timeZone: string): string {
  const w = wallClockIn(instant, timeZone);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** Slots grouped by clinic day, days and slots in order. */
export function slotsByDay(slots: readonly Slot[], timeZone: string): { day: string; slots: Slot[] }[] {
  const days = new Map<string, Slot[]>();
  for (const s of [...slots].sort((a, b) => a.start.localeCompare(b.start))) {
    const day = dayIn(s.start, timeZone);
    const list = days.get(day) ?? [];
    list.push(s);
    days.set(day, list);
  }
  return [...days].map(([day, list]) => ({ day, slots: list }));
}

/** `09:30` style wall-clock time of an instant in `timeZone`. */
export const timeIn = (instant: string, timeZone: string): string => {
  const w = wallClockIn(instant, timeZone);
  return `${pad(w.hour)}:${pad(w.minute)}`;
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Tue 2 Jun` style day label of an instant in `timeZone`. */
export const dateLabelIn = (instant: string, timeZone: string): string => {
  const w = wallClockIn(instant, timeZone);
  const weekday = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
  return `${WEEKDAYS[weekday]} ${w.day} ${MONTHS[w.month - 1]}`;
};

/** Upcoming first (soonest first), then past and closed ones (latest first). */
export function sortAppointments(list: readonly PatientAppointment[], now: Date): PatientAppointment[] {
  const t = now.getTime();
  const upcoming = list.filter((a) => a.status === "scheduled" && Date.parse(a.end) >= t);
  const rest = list.filter((a) => !upcoming.includes(a));
  return [
    ...upcoming.sort((a, b) => a.start.localeCompare(b.start)),
    ...rest.sort((a, b) => b.start.localeCompare(a.start)),
  ];
}
