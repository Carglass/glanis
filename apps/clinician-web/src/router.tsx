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
import { Shell } from "./workspace/Shell";

const RouteFallback = <div className="empty">Loading…</div>;
const EMPTY_PROPS: Record<string, never> = {};

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Home });

function ChartRouteWrapper() {
  const { subject } = chartRoute.useParams();
  return <LazyChunk chunk={chartRouteChunk} props={EMPTY_PROPS} loading={RouteFallback} resetKey={subject} />;
}

export const chartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/patients/$subject",
  validateSearch: validateChartSearch,
  component: ChartRouteWrapper,
});

function PracticeRoute() {
  return <LazyChunk chunk={practiceChunk} props={EMPTY_PROPS} loading={RouteFallback} />;
}

const practiceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/practice", component: PracticeRoute });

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
        onBack: () => void navigate({ to: "/clinic/tracker" }),
      }}
      loading={RouteFallback}
      resetKey={encounterId}
    />
  );
}
function CalendarRoute() {
  const { session } = useSignedIn();
  return session.clinician.role === "admin" ? (
    <LazyChunk chunk={schedulingAdminChunk} props={EMPTY_PROPS} loading={RouteFallback} resetKey="admin" />
  ) : (
    <LazyChunk chunk={deskCalendarChunk} props={EMPTY_PROPS} loading={RouteFallback} resetKey="desk" />
  );
}
const trackerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/clinic/tracker", component: TrackerRoute });
const visitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/encounters/$encounterId",
  component: VisitRoute,
});
const calendarRoute = createRoute({ getParentRoute: () => rootRoute, path: "/schedule", component: CalendarRoute });
const routeTree = rootRoute.addChildren([
  homeRoute,
  chartRoute,
  practiceRoute,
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
