import { createRootRoute, createRoute, createRouter, useNavigate } from "@tanstack/react-router";
import { Suspense } from "react";
import {
  LazyChartRoute,
  LazyDeskCalendar,
  LazyEncounterPage,
  LazyPractice,
  LazySchedulingAdmin,
  LazyUnsignedTracker,
} from "./routes";
import { validateChartSearch } from "./search";
import { useSignedIn } from "./session/session";
import { Home } from "./workspace/Home";
import { Shell } from "./workspace/Shell";

const RouteFallback = <div className="empty">Loading…</div>;

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Home });

function ChartRouteWrapper() {
  return (
    <Suspense fallback={RouteFallback}>
      <LazyChartRoute />
    </Suspense>
  );
}

export const chartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/patients/$subject",
  validateSearch: validateChartSearch,
  component: ChartRouteWrapper,
});

function PracticeRoute() {
  return (
    <Suspense fallback={RouteFallback}>
      <LazyPractice />
    </Suspense>
  );
}

const practiceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/practice", component: PracticeRoute });

function TrackerRoute() {
  const navigate = useNavigate();
  return (
    <Suspense fallback={RouteFallback}>
      <LazyUnsignedTracker
        onOpen={(encounterId) => void navigate({ to: "/encounters/$encounterId", params: { encounterId } })}
      />
    </Suspense>
  );
}
function VisitRoute() {
  const { encounterId } = visitRoute.useParams();
  const navigate = useNavigate();
  return (
    <Suspense fallback={RouteFallback}>
      <LazyEncounterPage
        key={encounterId}
        encounterId={encounterId}
        onBack={() => void navigate({ to: "/clinic/tracker" })}
      />
    </Suspense>
  );
}
function CalendarRoute() {
  const { session } = useSignedIn();
  return (
    <Suspense fallback={RouteFallback}>
      {session.clinician.role === "admin" ? <LazySchedulingAdmin /> : <LazyDeskCalendar />}
    </Suspense>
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
