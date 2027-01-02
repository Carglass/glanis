import { CurrentReportSource, GlanisApi } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  addReportSource,
  attachHeldReport,
  deliverReport,
  endReportSource,
  heldReport,
  heldReports,
  rejectHeldReport,
  reportSources,
} from "../services/external-reports";
import { acknowledgeResult, unreviewedResults } from "../services/result-reviews";
import { allowRoles } from "./clinician";
import { asClinician, toHandler } from "./handler";

const admin = allowRoles("admin");
const physician = allowRoles("physician");

export const reportHandlers = HttpApiBuilder.group(GlanisApi, "reports", (h) =>
  h.handleAll({
    held: () => allowRoles("physician", "nurse")(heldReports),
    heldReport: ({ params }) => physician((p) => heldReport(p, params.id)),
    attachHeld: ({ params, payload }) => physician((p) => attachHeldReport(p, params.id, payload)),
    rejectHeld: ({ params, payload }) => physician((p) => rejectHeldReport(p, params.id, payload.note)),
    unreviewed: () => asClinician(unreviewedResults),
    acknowledge: ({ params }) => asClinician((p) => acknowledgeResult(p, params.id)),
    sources: () => admin(reportSources),
    addSource: ({ payload }) => admin((p) => addReportSource(p, payload)),
    revokeSource: ({ params }) => admin((p) => endReportSource(p, params.sourceId)),
  }),
);

export const reportIntakeHandlers = HttpApiBuilder.group(GlanisApi, "reportIntake", (h) =>
  h.handleAll({
    deliver: ({ payload }) => toHandler(Effect.flatMap(CurrentReportSource, (p) => deliverReport(p, payload))),
  }),
);
