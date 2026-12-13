import { createRetryableLazy } from "./LazyBoundary";

export const chartRouteChunk = createRetryableLazy(() =>
  import("./chart/ChartRoute").then((m) => ({ default: m.ChartRoute })),
);
export const encounterPageChunk = createRetryableLazy(() =>
  import("./encounters/EncounterPage").then((m) => ({ default: m.EncounterPage })),
);
export const unsignedTrackerChunk = createRetryableLazy(() =>
  import("./encounters/UnsignedTracker").then((m) => ({ default: m.UnsignedTracker })),
);
export const deskCalendarChunk = createRetryableLazy(() =>
  import("./scheduling/DeskCalendar").then((m) => ({ default: m.DeskCalendar })),
);
export const schedulingAdminChunk = createRetryableLazy(() =>
  import("./scheduling/SchedulingAdmin").then((m) => ({ default: m.SchedulingAdmin })),
);
export const practiceChunk = createRetryableLazy(() =>
  import("./workspace/Practice").then((m) => ({ default: m.Practice })),
);

/** Preloads only the JS chunk for a route (never triggers API calls or audited reads). */
export const preloadRoute = {
  chart: chartRouteChunk.preload,
  encounter: encounterPageChunk.preload,
  tracker: unsignedTrackerChunk.preload,
  deskCalendar: deskCalendarChunk.preload,
  schedulingAdmin: schedulingAdminChunk.preload,
  practice: practiceChunk.preload,
};
