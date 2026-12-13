import { lazy } from "react";

const loadChartRoute = () => import("./chart/ChartRoute");
const loadEncounterPage = () => import("./encounters/EncounterPage");
const loadUnsignedTracker = () => import("./encounters/UnsignedTracker");
const loadDeskCalendar = () => import("./scheduling/DeskCalendar");
const loadSchedulingAdmin = () => import("./scheduling/SchedulingAdmin");
const loadPractice = () => import("./workspace/Practice");

export const LazyChartRoute = lazy(() => loadChartRoute().then((m) => ({ default: m.ChartRoute })));
export const LazyEncounterPage = lazy(() => loadEncounterPage().then((m) => ({ default: m.EncounterPage })));
export const LazyUnsignedTracker = lazy(() => loadUnsignedTracker().then((m) => ({ default: m.UnsignedTracker })));
export const LazyDeskCalendar = lazy(() => loadDeskCalendar().then((m) => ({ default: m.DeskCalendar })));
export const LazySchedulingAdmin = lazy(() => loadSchedulingAdmin().then((m) => ({ default: m.SchedulingAdmin })));
export const LazyPractice = lazy(() => loadPractice().then((m) => ({ default: m.Practice })));

/** Preloads only the JS chunk for a route (never triggers API calls or audited reads). */
export const preloadRoute = {
  chart: () => {
    void loadChartRoute();
  },
  encounter: () => {
    void loadEncounterPage();
  },
  tracker: () => {
    void loadUnsignedTracker();
  },
  deskCalendar: () => {
    void loadDeskCalendar();
  },
  schedulingAdmin: () => {
    void loadSchedulingAdmin();
  },
  practice: () => {
    void loadPractice();
  },
};
