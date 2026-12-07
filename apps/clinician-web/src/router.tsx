import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { ChartRoute } from "./chart/ChartRoute";
import { validateChartSearch } from "./search";
import { Home } from "./workspace/Home";
import { Shell } from "./workspace/Shell";

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Home });

export const chartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/patients/$subject",
  validateSearch: validateChartSearch,
  component: ChartRoute,
});

const routeTree = rootRoute.addChildren([homeRoute, chartRoute]);

/** One router per signed-in mount: it reads the address bar afresh after every unlock. */
export const createAppRouter = () => createRouter({ routeTree, defaultPreload: false });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
