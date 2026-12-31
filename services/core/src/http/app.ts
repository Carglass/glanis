import { GlanisApi } from "@glanis/api-contract";
import type { Crypto } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type { OrgSigner } from "../crypto/org-signer";
import type { NodeIdentity } from "../services/context";
import type { TerminologyProvider } from "../terminology/search";
import { corsMiddleware } from "./auth";
import { authHandlers, authLayers } from "./auth-handlers";
import { clinicianHandlers, practiceHandlers } from "./clinician";
import { compressionMiddleware } from "./compression";
import { deviceHandlers } from "./device";
import { encounterHandlers } from "./encounters";
import { etagMiddleware } from "./etag";
import { reportHandlers, reportIntakeHandlers } from "./external-reports";
import { labOrderHandlers } from "./lab-orders";
import { type AppOptions, browserPolicy } from "./options";
import { publicHandlers } from "./public";
import { RequestGateLive } from "./request-gate";
import { schedulingHandlers } from "./scheduling";
import { terminologyHandlers } from "./terminology";

export type CoreServices = SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity | TerminologyProvider;

const handlers = (options: AppOptions) =>
  Layer.mergeAll(
    encounterHandlers,
    terminologyHandlers,
    labOrderHandlers,
    reportHandlers,
    reportIntakeHandlers,
    schedulingHandlers,
    authHandlers(options),
    publicHandlers(options),
    practiceHandlers,
    clinicianHandlers,
    deviceHandlers,
  );

/** Unknown routes answer the contract's 404, not an empty body. */
const NotFoundFallback = HttpRouter.middleware<{ handles: HttpServerError.HttpServerError }>()(
  (httpEffect) =>
    Effect.catchIf(
      httpEffect,
      (e) => HttpServerError.isHttpServerError(e) && e.reason._tag === "RouteNotFound",
      () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { _tag: "NotFound", code: "not_found", message: "No such route" },
            { status: 404, headers: { "cache-control": "no-store" } },
          ),
        ),
    ) as typeof httpEffect,
  { global: true },
);

/**
 * Every response may carry PHI or session state: no browser or intermediary HTTP cache keeps a
 * copy (`no-store`).
 */
const NoStore = HttpRouter.middleware(
  (httpEffect) =>
    Effect.map(httpEffect, (response) =>
      response.headers["cache-control"] === undefined
        ? HttpServerResponse.setHeader(response, "cache-control", "no-store")
        : response,
    ),
  { global: true },
);

const Compression = HttpRouter.middleware(compressionMiddleware, { global: true });
const ConditionalEtag = HttpRouter.middleware(etagMiddleware, { global: true });

/** The node's routes layer: depends only on `CoreServices`. */
export function createAppRoutes(options: AppOptions) {
  const cors = HttpRouter.middleware(corsMiddleware(browserPolicy(options), options.corsOrigin), { global: true });
  return HttpApiBuilder.layer(GlanisApi).pipe(
    Layer.provide(handlers(options)),
    Layer.provide([authLayers(options), RequestGateLive]),
    Layer.provide([NotFoundFallback, cors, NoStore, Compression, ConditionalEtag]),
  );
}
