import { CurrentReportSource, GlanisApi } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  addReportSource,
  deliverReport,
  endReportSource,
  heldReports,
  reportSources,
} from "../services/external-reports";
import { allowRoles } from "./clinician";
import { toHandler } from "./handler";

const admin = allowRoles("admin");

export const reportHandlers = HttpApiBuilder.group(GlanisApi, "reports", (h) =>
  h.handleAll({
    held: () => allowRoles("physician", "nurse")(heldReports),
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
