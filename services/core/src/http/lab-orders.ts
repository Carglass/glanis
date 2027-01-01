import { GlanisApi } from "@glanis/api-contract";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  authorizeLabOrder,
  cancelLabOrder,
  draftLabOrder,
  issueLabRequisition,
  outstandingLabOrders,
  reconcileLabOrder,
  sendLabOrder,
  visitLabOrders,
} from "../services/lab-orders";
import { asClinician } from "./handler";

/** Handlers of the `labOrders` group. Role checks live in the service. */
export const labOrderHandlers = HttpApiBuilder.group(GlanisApi, "labOrders", (h) =>
  h.handleAll({
    listForVisit: ({ params }) => asClinician((p) => visitLabOrders(p, params.encounterId)),
    draft: ({ params, payload }) => asClinician((p) => draftLabOrder(p, params.encounterId, payload)),
    outstanding: () => asClinician((p) => outstandingLabOrders(p)),
    authorize: ({ params }) => asClinician((p) => authorizeLabOrder(p, params.orderId)),
    send: ({ params }) => asClinician((p) => sendLabOrder(p, params.orderId)),
    cancel: ({ params, payload }) => asClinician((p) => cancelLabOrder(p, params.orderId, payload.reason)),
    issueRequisition: ({ params }) => asClinician((p) => issueLabRequisition(p, params.orderId)),
    reconcile: ({ params, payload }) => asClinician((p) => reconcileLabOrder(p, params.orderId, payload)),
  }),
);
