import { isIsoDate } from "@glanis/domain";
import { createRootRoute, createRoute, createRouter, useNavigate } from "@tanstack/react-router";
import { LazyChunk } from "./LazyBoundary";
import {
  chartRouteChunk,
  deskCalendarChunk,
  encounterPageChunk,
  practiceChunk,
  schedulingAdminChunk,
  unsignedTrackerChunk,
} from "./routes";
import { validateChartSearch } from "./search";
import { useSignedIn } from "./session/session";
import { Home } from "./workspace/Home";
import { Patients } from "./workspace/Patients";
import { Results } from "./workspace/Results";
import { Shell } from "./workspace/Shell";

const RouteFallback = <div className="empty">Loading…</div>;

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Home });

function ChartRouteWrapper() {
  const { subject } = chartRoute.useParams();
  return <LazyChunk chunk={chartRouteChunk} props={{}} loading={RouteFallback} resetKey={subject} />;
}

export const chartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/patients/$subject",
  validateSearch: validateChartSearch,
  component: ChartRouteWrapper,
});

function StaffRoute() {
  return <LazyChunk chunk={practiceChunk} props={{ page: "staff" }} loading={RouteFallback} />;
}
function TemplatesRoute() {
  return <LazyChunk chunk={practiceChunk} props={{ page: "templates" }} loading={RouteFallback} />;
}
function ClinicalRoute() {
  return <LazyChunk chunk={practiceChunk} props={{ page: "clinical" }} loading={RouteFallback} />;
}
const practiceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/practice",
  component: StaffRoute,
});
const templatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/practice/templates",
  component: TemplatesRoute,
});
const clinicalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/practice/clinical",
  component: ClinicalRoute,
});
const patientsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/patients", component: Patients });
const resultsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/results", component: Results });

function TrackerRoute() {
  const navigate = useNavigate();
  return (
    <LazyChunk
      chunk={unsignedTrackerChunk}
      props={{
        onOpen: (encounterId) => void navigate({ to: "/encounters/$encounterId", params: { encounterId } }),
      }}
      loading={RouteFallback}
    />
  );
}
function VisitRoute() {
  const { encounterId } = visitRoute.useParams();
  const navigate = useNavigate();
  return (
    <LazyChunk
      chunk={encounterPageChunk}
      props={{
        encounterId,
        onBack: () => void navigate({ to: "/" }),
      }}
      loading={RouteFallback}
      resetKey={encounterId}
    />
  );
}
function CalendarRoute() {
  const { session } = useSignedIn();
  const { appointment, day } = calendarRoute.useSearch();
  if (session.clinician.role === "admin")
    return <LazyChunk chunk={schedulingAdminChunk} props={{}} loading={RouteFallback} />;
  return <LazyChunk chunk={deskCalendarChunk} props={{ appointment, appointmentDay: day }} loading={RouteFallback} />;
}
const trackerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/clinic/tracker", component: TrackerRoute });
const visitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/encounters/$encounterId",
  component: VisitRoute,
});
const calendarRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/schedule",
  /**
   * `appointment`: one to open, from today's list. `day`: its day. What is not valid is set to
   * `undefined`: a key left out would keep its raw value.
   */
  validateSearch: (
    raw: Record<string, unknown>,
  ): { readonly appointment?: string | undefined; readonly day?: string | undefined } => ({
    appointment: typeof raw.appointment === "string" ? raw.appointment : undefined,
    day: typeof raw.day === "string" && isIsoDate(raw.day) ? raw.day : undefined,
  }),
  component: CalendarRoute,
});
const routeTree = rootRoute.addChildren([
  homeRoute,
  chartRoute,
  patientsRoute,
  resultsRoute,
  practiceRoute,
  templatesRoute,
  clinicalRoute,
  trackerRoute,
  visitRoute,
  calendarRoute,
]);

/** One router per signed-in mount: it reads the address bar afresh after every unlock. */
export const createAppRouter = () => createRouter({ routeTree, defaultPreload: false });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
