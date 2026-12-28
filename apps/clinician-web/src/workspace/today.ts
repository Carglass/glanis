import type { Appointment, TrackerRow } from "@glanis/api-contract";

/**
 * Where today's patients stand, for the sidebar's work list. Waiting times come from the appointment;
 * nothing here is clinical content, so the front desk sees the same stages.
 */

export type Stage = "expected" | "waiting" | "ready" | "started" | "done";

/** `null`: cancelled, missed, or a visit abandoned after check-in. Such a patient needs nothing more. */
export function stageOf(a: Appointment): Stage | null {
  if (a.status === "scheduled") return "expected";
  if (a.status !== "checked_in") return null;
  switch (a.visit?.status) {
    case "roomed":
      return "ready";
    case "in_progress":
      return "started";
    case "signed":
      return "done";
    case "cancelled":
      return null;
    default:
      return "waiting";
  }
}

const SINCE: Record<Stage, (a: Appointment) => string> = {
  expected: (a) => a.start,
  waiting: (a) => a.checkedInAt ?? a.start,
  ready: (a) => a.visit?.roomedAt ?? a.start,
  started: (a) => a.start,
  done: (a) => a.start,
};

/** When the patient entered the stage they are waiting in (or their time, where nobody waits). */
export const sinceOf = (a: Appointment, stage: Stage): string => SINCE[stage](a);

export const minutesSince = (iso: string, now: number): number =>
  Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));

/** The day by stage, each longest-waiting (or earliest) first. */
export function byStage(appointments: readonly Appointment[]): Record<Stage, readonly Appointment[]> {
  const out: Record<Stage, Appointment[]> = { expected: [], waiting: [], ready: [], started: [], done: [] };
  for (const a of appointments) {
    const stage = stageOf(a);
    if (stage) out[stage].push(a);
  }
  for (const stage of Object.keys(out) as Stage[])
    out[stage].sort((a, b) => Date.parse(sinceOf(a, stage)) - Date.parse(sinceOf(b, stage)));
  return out;
}

/** How long after midnight a patient who came the evening before stays on the list. */
const EVENING_MS = 4 * 3_600_000;

/**
 * The day's appointments, and patients already here for one on the other side of midnight. Those not
 * here yet stay off: staff can only check in an appointment on its own day.
 */
export const workingDay = (
  appointments: readonly Appointment[],
  day: { readonly from: string; readonly to: string },
  now: number,
): readonly Appointment[] => {
  const [from, to] = [Date.parse(day.from), Date.parse(day.to)];
  return appointments.filter((a) => {
    const start = Date.parse(a.start);
    if (start >= from && start < to) return true;
    return a.checkedInAt !== null && Date.parse(a.checkedInAt) >= Math.min(from, now - EVENING_MS);
  });
};

/**
 * Open visits left unsigned on an earlier day. The day's start counts too, not only today's list: the
 * tracker may already show a check-in that the list has yet to load.
 */
export const leftOpen = (
  tracker: readonly TrackerRow[],
  today: readonly Appointment[],
  dayStart: string,
): readonly TrackerRow[] => {
  const shown = new Set(today.map((a) => a.encounterId));
  return tracker.filter((r) => !shown.has(r.id) && Date.parse(r.arrivedAt) < Date.parse(dayStart));
};

/** Names that more than one of these patients share: their rows also need the birth date. */
export function sharedNames(patients: readonly { subject: string; patientName: string }[]): ReadonlySet<string> {
  const subjects = new Map<string, string>();
  const shared = new Set<string>();
  for (const { subject, patientName } of patients) {
    const name = patientName.trim().toLowerCase();
    const seen = subjects.get(name);
    if (seen !== undefined && seen !== subject) shared.add(name);
    subjects.set(name, subject);
  }
  return shared;
}

export const hasSharedName = (shared: ReadonlySet<string>, name: string) => shared.has(name.trim().toLowerCase());

/** Whole years, on the reader's calendar. */
export function ageOf(birthDate: string, now = new Date()): number {
  const [y = 0, m = 1, d = 1] = birthDate.split("-").map(Number);
  const before = now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d);
  return now.getFullYear() - y - (before ? 1 : 0);
}
