import {
  BadRequest,
  ClinicianAuth,
  Conflict,
  CurrentClinician,
  CurrentDevice,
  DEFAULT_BODY_LIMIT,
  DELIVERY_BODY_LIMIT,
  DeviceAuth,
  Forbidden,
  GlanisApi,
  Invalid,
  NotFound,
  PayloadTooLarge,
  RequestGate,
  Unauthorized,
  UnsupportedMediaType,
} from "@glanis/api-contract";
import { CanonicalizationError, parseJson } from "@glanis/domain";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SchemaIssue from "effect/SchemaIssue";
import { devClinicians, getHostedOrganization, listOrganizations } from "../repos/organizations";
import { listPatients } from "../repos/patients";
import { authenticateClinician, authenticateDevice } from "../services/auth";
import * as clinical from "../services/clinical";
import * as consent from "../services/consent";
import type { ClinicianPrincipal, DevicePrincipal, NodeDeps } from "../services/context";
import { ingestDelivery } from "../services/delivery";
import { pullFeed } from "../services/feed";
import * as linking from "../services/linking";

export interface AppOptions {
  /** Exposes development endpoints (the seeded clinician token list). */
  dev: boolean;
  /** Origins allowed by CORS; `"*"` allows any. */
  corsOrigin: string | string[];
}

type HandlerError = Forbidden | NotFound | Conflict | Invalid;

const isHandlerError = (e: unknown): e is HandlerError =>
  e instanceof Forbidden || e instanceof NotFound || e instanceof Conflict || e instanceof Invalid;

/**
 * Runs one of the node's promise-based services. Its contract errors become the endpoint's typed
 * failures; anything else it throws is a defect, answered 500 and reported.
 */
const run = <A>(f: () => Promise<A>): Effect.Effect<A, HandlerError> =>
  Effect.tryPromise({ try: f, catch: (e) => e }).pipe(
    Effect.catch((e) => (isHandlerError(e) ? Effect.fail(e) : Effect.die(e))),
  );

/** Authentication runs the service and turns its `Unauthorized` into the middleware's failure. */
const authenticate = <A>(f: () => Promise<A>): Effect.Effect<A, Unauthorized> =>
  Effect.tryPromise({ try: f, catch: (e) => e }).pipe(
    Effect.catch((e) => (e instanceof Unauthorized ? Effect.fail(e) : Effect.die(e))),
  );

/** Runs `f` as the clinician or device the endpoint's authentication middleware identified. */
const asClinician = <A, E>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* CurrentClinician);
  });
const asDevice = <A, E>(f: (d: DevicePrincipal) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* f(yield* CurrentDevice);
  });

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const badRequest = (message: string, details: ReadonlyArray<{ code?: string; path: unknown; message: string }>) =>
  new BadRequest({ code: "bad_request", message, details: details as never });

const tooLarge = (limit: number) =>
  new PayloadTooLarge({ code: "payload_too_large", message: `Request body exceeds ${limit} bytes` });

const bodyLimit = (endpoint: HttpApiEndpoint.Top) =>
  endpoint.path.endsWith("/deliveries") ? DELIVERY_BODY_LIMIT : DEFAULT_BODY_LIMIT;

/**
 * The request gate (ADR-0009 §4): bounds the body, reads it as bytes and parses it as strict I-JSON
 * before the contract decodes it. The bytes are cached on the request, so the decoder reads the same
 * body; it parses again with `JSON.parse`, which on strict I-JSON gives the same value. Decoding
 * failures become structured 400s.
 */
const RequestGateLive = Layer.succeed(RequestGate, (httpEffect, { endpoint }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const limit = bodyLimit(endpoint);
    if (Number(request.headers["content-length"] ?? 0) > limit) return yield* tooLarge(limit);
    const hasPayload = endpoint.payload.size > 0;
    if (hasPayload) {
      const mediaType = (request.headers["content-type"]?.split(";")[0] ?? "application/json").trim().toLowerCase();
      if (mediaType !== "application/json") {
        return yield* new UnsupportedMediaType({
          code: "unsupported_media_type",
          message: `Unsupported content-type: ${mediaType}`,
        });
      }
    }
    if (hasPayload || HttpMethod.hasBody(request.method)) {
      const body = yield* request.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)),
        Effect.catch((error) =>
          error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
            ? Effect.fail(tooLarge(limit))
            : Effect.die(error),
        ),
      );
      if (hasPayload) {
        try {
          parseJson(new Uint8Array(body));
        } catch (error) {
          if (!(error instanceof CanonicalizationError)) throw error;
          return yield* badRequest("Request body is not I-JSON", [
            { code: error.reason, path: error.path, message: error.message },
          ]);
        }
      }
    }
    return yield* Effect.catchIf(
      httpEffect,
      // Response encoding failures ("Body", "ResponseHeaders") are the node's bugs: they stay 500s.
      (e) => HttpApiSchemaError.is(e) && e.kind !== "Body" && e.kind !== "ResponseHeaders",
      (error) => {
        const e = error as unknown as HttpApiSchemaError;
        return Effect.fail(
          badRequest(
            "Request does not match the API contract",
            formatIssues(e.cause.issue).issues.map((issue) => ({
              path: [
                e.kind.toLowerCase(),
                ...(issue.path ?? []).map((s) => {
                  const key = typeof s === "object" ? s.key : s;
                  return typeof key === "number" ? key : String(key);
                }),
              ],
              message: issue.message,
            })),
          ),
        );
      },
    );
  }),
);

const bearer = (credential: Redacted.Redacted<string>) => Redacted.value(credential) || undefined;

const authLayers = (deps: NodeDeps) =>
  Layer.mergeAll(
    Layer.succeed(ClinicianAuth, {
      bearer: (httpEffect, { credential }) =>
        Effect.flatMap(
          authenticate(() => authenticateClinician(deps.db, bearer(credential))),
          (principal) => Effect.provideService(httpEffect, CurrentClinician, principal),
        ),
    }),
    Layer.succeed(DeviceAuth, {
      bearer: (httpEffect, { credential }) =>
        Effect.flatMap(
          authenticate(() => authenticateDevice(deps.db, bearer(credential))),
          (principal) => Effect.provideService(httpEffect, CurrentDevice, principal),
        ),
    }),
  );

const handlers = (deps: NodeDeps, options: AppOptions) =>
  Layer.mergeAll(
    HttpApiBuilder.group(GlanisApi, "public", (h) =>
      h.handleAll({
        health: () => Effect.succeed({ ok: true as const }),
        directory: () =>
          run(async () => ({
            nodeId: deps.nodeId,
            organizations: (await listOrganizations(deps.db)).map(({ id, name, publicKey }) => ({
              id,
              name,
              publicKey,
            })),
          })),
        devClinicians: () =>
          options.dev
            ? run(async () => ({ clinicians: await devClinicians(deps.db) }))
            : Effect.fail(new NotFound({ code: "not_found", message: "No such route" })),
        link: ({ payload }) => run(() => linking.linkDevice(deps, payload)),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "clinician", (h) =>
      h.handleAll({
        me: () =>
          asClinician((p) =>
            run(async () => {
              const org = await getHostedOrganization(deps.db, p.organizationId);
              return {
                id: p.clinicianId,
                displayName: p.displayName,
                role: p.role,
                organization: { id: org.id, name: org.name, publicKey: org.publicKey },
              };
            }),
          ),
        listPatients: () =>
          asClinician((p) => run(async () => ({ patients: await listPatients(deps.db, p.organizationId) }))),
        registerPatient: ({ payload }) => asClinician((p) => run(() => linking.registerPatient(deps, p, payload))),
        issueLinkCode: ({ params }) => asClinician((p) => run(() => linking.issueLinkCode(deps, p, params.subject))),
        createDraft: ({ params, payload }) =>
          asClinician((p) => run(() => clinical.createDraft(deps, p, params.subject, payload))),
        updateDraft: ({ params, payload }) =>
          asClinician((p) => run(() => clinical.editDraft(deps, p, params.draftId, payload))),
        signOffDraft: ({ params }) => asClinician((p) => run(() => clinical.signOff(deps, p, params.draftId))),
        chart: ({ params }) => asClinician((p) => run(() => clinical.chart(deps, p, params.subject))),
        createAccessRequest: ({ params, payload }) =>
          asClinician((p) => run(() => consent.createAccessRequest(deps, p, params.subject, payload))),
        openReceived: ({ params }) => asClinician((p) => run(() => clinical.openReceived(deps, p, params.versionId))),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "device", (h) =>
      h.handleAll({
        feed: ({ query }) => asDevice((d) => run(() => pullFeed(deps, d, query.after ?? 0))),
        putManifest: ({ payload }) => asDevice((d) => run(() => consent.putManifest(deps, d, payload.manifest))),
        submitGrant: ({ payload }) => asDevice((d) => run(() => consent.applyGrant(deps, d, payload.grant))),
        submitRevocation: ({ payload }) => asDevice((d) => run(() => consent.revokeGrant(deps, d, payload.revocation))),
        submitDecline: ({ payload }) => asDevice((d) => run(() => consent.declineRequest(deps, d, payload.decline))),
        deliver: ({ payload }) => asDevice((d) => run(() => ingestDelivery(deps, d, payload.grantId, payload.bundles))),
      }),
    ),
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
            { status: 404 },
          ),
        ),
    ) as typeof httpEffect,
  { global: true },
);

/** The node's routes: the contract's handlers, its request gate and authentication, and CORS. */
export function createApp(deps: NodeDeps, options: AppOptions) {
  const origins = typeof options.corsOrigin === "string" ? [options.corsOrigin] : options.corsOrigin;
  const cors = HttpRouter.middleware(
    HttpMiddleware.cors({
      // The middleware reads an empty list as "*": with no configured origin, allow none.
      allowedOrigins: origins.includes("*") ? undefined : origins.length === 0 ? () => false : origins,
      allowedHeaders: ["authorization", "content-type"],
      allowedMethods: ["GET", "POST", "PUT", "PATCH", "OPTIONS"],
      maxAge: 600,
    }),
    { global: true },
  );
  return HttpApiBuilder.layer(GlanisApi).pipe(
    Layer.provide(handlers(deps, options)),
    Layer.provide([authLayers(deps), RequestGateLive]),
    Layer.provide([NotFoundFallback, cors]),
  );
}
