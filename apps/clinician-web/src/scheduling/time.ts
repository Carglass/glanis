/**
 * Clinic-time helpers for the desk calendar. The calendar is drawn in the clinic's time zone (from
 * the scheduling settings), never the browser's, so a workstation set to another zone still shows
 * the clinic's day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const cache = new Map<string, Intl.DateTimeFormat>();

const parts = (ms: number, timeZone: string): Record<string, string> => {
  let f = cache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    cache.set(timeZone, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ms))) out[p.type] = p.value;
  return out;
};

/** `YYYY-MM-DD` of instant `ms` in `timeZone`. */
export const dayOf = (ms: number, timeZone: string): string => {
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
};

/** Minutes since the clinic's local midnight. */
export const minuteOf = (ms: number, timeZone: string): number => {
  const p = parts(ms, timeZone);
  return Number(p.hour) * 60 + Number(p.minute);
};

export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** ISO weekday (1 = Monday) of a `YYYY-MM-DD` day. */
export const weekdayOf = (day: string): number => {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
};

/** Monday of the week containing `day`. */
export const weekStart = (day: string): string => addDays(day, 1 - weekdayOf(day));

const offsetAt = (ms: number, timeZone: string): number => {
  const p = parts(ms, timeZone);
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return asUtc - (ms - (((ms % 1000) + 1000) % 1000));
};

/** The instant the clinic's wall clock reads `day` at `minute` (the first one, if repeated). */
export const instantOf = (day: string, minute: number, timeZone: string): number => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, 0, minute);
  const candidates = [wall - DAY_MS / 2, wall, wall + DAY_MS / 2]
    .map((probe) => wall - offsetAt(probe, timeZone))
    .filter((t) => t + offsetAt(t, timeZone) === wall)
    .sort((a, b) => a - b);
  // A skipped wall time (spring forward): use the instant just after the gap.
  if (candidates[0] !== undefined) return candidates[0];
  let lo = wall - DAY_MS;
  let hi = wall + DAY_MS;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (mid + offsetAt(mid, timeZone) >= wall) hi = mid;
    else lo = mid;
  }
  return hi;
};

/** `[from, to)` ISO instants spanning `days` clinic days starting at `day`. */
export const dayRange = (day: string, days: number, timeZone: string) => ({
  from: new Date(instantOf(day, 0, timeZone)).toISOString(),
  to: new Date(instantOf(addDays(day, days), 0, timeZone)).toISOString(),
});

export const timeLabel = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat(undefined, { timeZone, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

export const dayLabel = (day: string): string =>
  new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(
    new Date(`${day}T12:00:00Z`),
  );

export const dateTimeLabel = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
