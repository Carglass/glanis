import { createRootRoute, createRoute, createRouter, useNavigate } from "@tanstack/react-router";
import { ChartRoute } from "./chart/ChartRoute";
import { EncounterPage } from "./encounters/EncounterPage";
import { UnsignedTracker } from "./encounters/UnsignedTracker";
import { DeskCalendar, SchedulingAdmin } from "./scheduling";
import { validateChartSearch } from "./search";
import { useSignedIn } from "./session/session";
import { Home } from "./workspace/Home";
import { Practice } from "./workspace/Practice";
import { Shell } from "./workspace/Shell";

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Home });

export const chartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/patients/$subject",
  validateSearch: validateChartSearch,
  component: ChartRoute,
});

const practiceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/practice", component: Practice });

function TrackerRoute() {
  const navigate = useNavigate();
  return (
    <UnsignedTracker
      onOpen={(encounterId) => void navigate({ to: "/encounters/$encounterId", params: { encounterId } })}
    />
  );
}
function VisitRoute() {
  const { encounterId } = visitRoute.useParams();
  const navigate = useNavigate();
  return (
    <EncounterPage
      key={encounterId}
      encounterId={encounterId}
      onBack={() => void navigate({ to: "/clinic/tracker" })}
    />
  );
}
function CalendarRoute() {
  const { session } = useSignedIn();
  return session.clinician.role === "admin" ? <SchedulingAdmin /> : <DeskCalendar />;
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
