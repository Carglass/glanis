/**
 * Pure calendar arithmetic for scheduling: wall-clock times in the clinic's IANA time zone,
 * recurring template expansion into bookable slots, and overlap checks. Uses only `Intl`, so the
 * server's own time zone never matters.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatter = (timeZone: string): Intl.DateTimeFormat => {
  let f = formatters.get(timeZone);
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
    formatters.set(timeZone, f);
  }
  return f;
};

/** Whether `timeZone` is an IANA zone this runtime knows. */
export const isTimeZone = (timeZone: string): boolean => {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
};

export interface ZonedParts {
  /** `YYYY-MM-DD` */
  readonly date: string;
  /** Minutes since local midnight. */
  readonly minute: number;
  /** ISO weekday, 1 = Monday. */
  readonly weekday: number;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** ISO weekday of a `YYYY-MM-DD` calendar date. */
export const weekdayOf = (date: string): number => {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
};

/** Adds days to a `YYYY-MM-DD` calendar date. */
export const addDays = (date: string, days: number): string =>
  new Date(new Date(`${date}T00:00:00Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);

/** The wall-clock date and time of instant `ms` in `timeZone`. */
export const zonedParts = (ms: number, timeZone: string): ZonedParts => {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) parts[p.type] = p.value;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, minute: Number(parts.hour) * 60 + Number(parts.minute), weekday: weekdayOf(date) };
};

/** The zone's offset from UTC at instant `ms`, in milliseconds. */
const offsetAt = (ms: number, timeZone: string): number => {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) parts[p.type] = p.value;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - (ms - (ms % 1000));
};

/**
 * The instant at which the wall clock in `timeZone` reads `date` + `minute`. `null` when that
 * wall-clock time does not exist (skipped by a daylight-saving change). An ambiguous time (repeated
 * when clocks go back) resolves to its first occurrence.
 */
export const zonedToInstant = (date: string, minute: number, timeZone: string): number | null => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, 0, minute);
  const candidates = new Set<number>();
  for (const probe of [wall - DAY_MS / 2, wall, wall + DAY_MS / 2]) candidates.add(wall - offsetAt(probe, timeZone));
  const matches = [...candidates].filter((t) => wallOf(t, timeZone) === wall).sort((a, b) => a - b);
  return matches[0] ?? null;
};

const wallOf = (ms: number, timeZone: string) => ms + offsetAt(ms, timeZone);

/**
 * The instant a block boundary at `date` + `minute` (up to 1440, the next midnight) falls on. A
 * boundary inside a skipped wall-clock gap resolves to the gap's start, the first instant after it.
 */
export const zonedBoundary = (date: string, minute: number, timeZone: string): number => {
  const day = minute >= 1440 ? addDays(date, 1) : date;
  const m = minute >= 1440 ? minute - 1440 : minute;
  const exact = zonedToInstant(day, m, timeZone);
  if (exact !== null) return exact;
  // Skipped: the earliest instant whose wall clock reads at or after the boundary.
  const [y, mo, d] = day.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, mo - 1, d, 0, m);
  let lo = wall - DAY_MS;
  let hi = wall + DAY_MS;
  while (hi - lo > MINUTE_MS) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
    if (wallOf(mid, timeZone) >= wall) hi = mid;
    else lo = mid;
  }
  return hi;
};

/** `HH:MM` to minutes since midnight. */
export const parseLocalTime = (time: string): number => {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return h * 60 + m;
};

export const formatLocalTime = (minute: number): string => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;

export interface TemplateBlock {
  readonly clinicianId: string;
  readonly weekday: number;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly slotMinutes: number;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

export interface Busy {
  readonly clinicianId: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface FreeSlot {
  readonly clinicianId: string;
  readonly startMs: number;
  readonly endMs: number;
}

export const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean =>
  aStart < bEnd && bStart < aEnd;

/**
 * Free slots of `durationMinutes` starting in `[fromMs, toMs)` and not before `notBeforeMs`: every
 * template start (`startMinute + k·slotMinutes`) whose whole visit fits in its block and overlaps
 * nothing busy for that provider. Sorted by start, then provider.
 */
export const freeSlots = (input: {
  readonly templates: readonly TemplateBlock[];
  readonly busy: readonly Busy[];
  readonly timeZone: string;
  readonly fromMs: number;
  readonly toMs: number;
  readonly notBeforeMs: number;
  readonly durationMinutes: number;
}): FreeSlot[] => {
  const { templates, busy, timeZone, toMs, notBeforeMs, durationMinutes } = input;
  // Nothing before `notBeforeMs` is offered: clamp first, so calendar arithmetic never runs on far-past dates.
  const fromMs = Math.max(input.fromMs, notBeforeMs);
  if (toMs <= fromMs || templates.length === 0) return [];
  const durationMs = durationMinutes * MINUTE_MS;
  const busyByProvider = new Map<string, Busy[]>();
  for (const b of busy) {
    const list = busyByProvider.get(b.clinicianId);
    if (list) list.push(b);
    else busyByProvider.set(b.clinicianId, [b]);
  }
  for (const list of busyByProvider.values()) list.sort((a, b) => a.startMs - b.startMs);
  const isBusy = (clinicianId: string, startMs: number, endMs: number) => {
    for (const b of busyByProvider.get(clinicianId) ?? []) {
      if (b.startMs >= endMs) return false;
      if (overlaps(startMs, endMs, b.startMs, b.endMs)) return true;
    }
    return false;
  };
  const firstDay = addDays(zonedParts(fromMs, timeZone).date, -1);
  const lastDay = addDays(zonedParts(toMs, timeZone).date, 1);
  const seen = new Set<string>();
  const out: FreeSlot[] = [];
  for (let day = firstDay; day <= lastDay; day = addDays(day, 1)) {
    const weekday = weekdayOf(day);
    for (const t of templates) {
      if (t.weekday !== weekday || day < t.effectiveFrom || (t.effectiveTo !== null && day > t.effectiveTo)) continue;
      // The elapsed visit must also end by the block's real end (a clock change can shorten the block).
      const blockEndMs = zonedBoundary(day, t.endMinute, timeZone);
      for (let m = t.startMinute; m + durationMinutes <= t.endMinute; m += t.slotMinutes) {
        const startMs = zonedToInstant(day, m, timeZone);
        if (startMs === null || startMs < fromMs || startMs >= toMs) continue;
        const endMs = startMs + durationMs;
        if (endMs > blockEndMs) continue;
        const key = `${t.clinicianId}@${startMs}`;
        if (seen.has(key)) continue;
        if (isBusy(t.clinicianId, startMs, endMs)) continue;
        seen.add(key);
        out.push({ clinicianId: t.clinicianId, startMs, endMs });
      }
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.clinicianId.localeCompare(b.clinicianId));
};
