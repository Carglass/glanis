import { GlanisApi } from "@glanis/api-contract";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { clinicalSettings, searchTerminology, updateClinicalSettings } from "../services/terminology";
import { asClinician } from "./handler";

/** Handlers of the `terminology` group. Role checks live in the service. */
export const terminologyHandlers = HttpApiBuilder.group(GlanisApi, "terminology", (h) =>
  h.handleAll({
    search: ({ params, query }) => asClinician((p) => searchTerminology(p, params.domain, query.q)),
    clinicalSettings: () => asClinician((p) => clinicalSettings(p)),
    putClinicalSettings: ({ payload }) => asClinician((p) => updateClinicalSettings(p, payload)),
  }),
);
