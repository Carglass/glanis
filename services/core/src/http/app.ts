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
import { CanonicalizationError, type Crypto, parseJson } from "@glanis/domain";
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
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { devClinicians, getHostedOrganization, listOrganizations } from "../repos/organizations";
import { listPatients } from "../repos/patients";
import { authenticateClinician, authenticateDevice } from "../services/auth";
import * as clinical from "../services/clinical";
import * as consent from "../services/consent";
import {
  type ClinicianPrincipal,
  CurrentDeviceTokenHash,
  type DevicePrincipal,
  NodeIdentity,
  orgRead,
} from "../services/context";
import { ingestDelivery } from "../services/delivery";
import { pullFeed } from "../services/feed";
import * as linking from "../services/linking";

export interface AppOptions {
  /** Exposes development endpoints (the seeded clinician token list). */
  readonly dev: boolean;
  /** Origins allowed by CORS; `"*"` allows any. */
  readonly corsOrigin: string | string[];
}

export type CoreServices = SqlClient.SqlClient | Crypto | OrgSigner | NodeIdentity;

type DomainError = Forbidden | NotFound | Conflict | Invalid;

const isDomainError = (e: unknown): e is DomainError =>
  e instanceof Forbidden || e instanceof NotFound || e instanceof Conflict || e instanceof Invalid;

/**
 * Keeps expected HTTP contract errors in the typed failure channel and turns
 * infrastructure errors (`SqlError`, `OrgSignerError`) into defects (answered 500).
 */
const toHandler = <A, E extends DomainError | SqlError | OrgSignerError, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, DomainError, R> => Effect.catch(effect, (e) => (isDomainError(e) ? Effect.fail(e) : Effect.die(e)));

/**
 * Same as `toHandler`, also allowing `Unauthorized` (e.g. a device credential revoked
 * concurrently between auth middleware and Phase 2 commit, ADR-0009 §9).
 */
const toDeviceHandler = <A, E extends DomainError | Unauthorized | SqlError | OrgSignerError, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, DomainError | Unauthorized, R> =>
  Effect.catch(effect, (e) => (isDomainError(e) || e instanceof Unauthorized ? Effect.fail(e) : Effect.die(e)));

const toAuth = <A, E extends Unauthorized | SqlError, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, Unauthorized, R> =>
  Effect.catch(effect, (e) => (e instanceof Unauthorized ? Effect.fail(e) : Effect.die(e)));

const asClinician = <A, E, R>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentClinician, f);

const asDevice = <A, E, R>(f: (d: DevicePrincipal) => Effect.Effect<A, E, R>) => Effect.flatMap(CurrentDevice, f);

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const badRequest = (message: string, details: ReadonlyArray<{ code?: string; path: unknown; message: string }>) =>
  new BadRequest({ code: "bad_request", message, details: details as never });

const tooLarge = (limit: number) =>
  new PayloadTooLarge({ code: "payload_too_large", message: `Request body exceeds ${limit} bytes` });

const bodyLimit = (endpoint: HttpApiEndpoint.Top) =>
  endpoint.path.endsWith("/deliveries") ? DELIVERY_BODY_LIMIT : DEFAULT_BODY_LIMIT;

/**
 * The request gate (ADR-0009 §4): bounds the body, reads it as bytes and parses it as strict I-JSON
 * before the contract decodes it. Decoding failures become structured 400s.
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

const authLayers = (): Layer.Layer<ClinicianAuth | DeviceAuth, never, SqlClient.SqlClient | Crypto> =>
  Layer.mergeAll(
    Layer.effect(
      ClinicianAuth,
      Effect.gen(function* () {
        const services = yield* Effect.context<SqlClient.SqlClient | Crypto>();
        return {
          bearer: (httpEffect, { credential }) =>
            Effect.flatMap(
              toAuth(authenticateClinician(bearer(credential))).pipe(Effect.provide(services)),
              (principal) => Effect.provideService(httpEffect, CurrentClinician, principal),
            ),
        };
      }),
    ),
    Layer.effect(
      DeviceAuth,
      Effect.gen(function* () {
        const services = yield* Effect.context<SqlClient.SqlClient | Crypto>();
        return {
          bearer: (httpEffect, { credential }) =>
            Effect.flatMap(
              toAuth(authenticateDevice(bearer(credential))).pipe(Effect.provide(services)),
              ({ principal, tokenHash }) =>
                httpEffect.pipe(
                  Effect.provideService(CurrentDevice, principal),
                  Effect.provideService(CurrentDeviceTokenHash, tokenHash),
                ),
            ),
        };
      }),
    ),
  );

const handlers = (options: AppOptions) =>
  Layer.mergeAll(
    HttpApiBuilder.group(GlanisApi, "public", (h) =>
      h.handleAll({
        health: () => Effect.succeed({ ok: true as const }),
        directory: () =>
          toHandler(
            Effect.gen(function* () {
              const { nodeId } = yield* NodeIdentity;
              const orgs = yield* listOrganizations;
              return {
                nodeId,
                organizations: orgs.map(({ id, name, publicKey }) => ({ id, name, publicKey })),
              };
            }),
          ),
        devClinicians: () =>
          options.dev
            ? toHandler(Effect.map(devClinicians, (clinicians) => ({ clinicians })))
            : Effect.fail(new NotFound({ code: "not_found", message: "No such route" })),
        link: ({ payload }) => toHandler(linking.linkDevice(payload)),
        organizationKeys: ({ params }) => toHandler(linking.organizationKeys(params.organizationId)),
        redeemRelink: ({ payload }) => toHandler(linking.redeemRelinkCode(payload.code)),
        relink: ({ payload }) => toHandler(linking.relinkDevice(payload)),
        revokeDevice: ({ payload }) => toHandler(linking.revokeDeviceBySignature(payload.revocation)),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "clinician", (h) =>
      h.handleAll({
        me: () =>
          asClinician((p) =>
            toHandler(
              Effect.map(getHostedOrganization(p.organizationId), (org) => ({
                id: p.clinicianId,
                displayName: p.displayName,
                role: p.role,
                organization: { id: org.id, name: org.name, publicKey: org.publicKey },
              })),
            ),
          ),
        listPatients: () =>
          asClinician((p) =>
            toHandler(
              Effect.map(orgRead(p.organizationId, listPatients(p.organizationId)), (patients) => ({ patients })),
            ),
          ),
        registerPatient: ({ payload }) => asClinician((p) => toHandler(linking.registerPatient(p, payload))),
        issueLinkCode: ({ params }) => asClinician((p) => toHandler(linking.issueLinkCode(p, params.subject))),
        issueRelinkCode: ({ params }) => asClinician((p) => toHandler(linking.issueRelinkCode(p, params.subject))),
        revokeDevice: ({ params, payload }) =>
          asClinician((p) => toHandler(linking.revokeDeviceForPatient(p, params.subject, payload.linkGeneration))),
        createDraft: ({ params, payload }) =>
          asClinician((p) => toHandler(clinical.createDraft(p, params.subject, payload))),
        updateDraft: ({ params, payload }) =>
          asClinician((p) => toHandler(clinical.editDraft(p, params.draftId, payload))),
        signOffDraft: ({ params }) => asClinician((p) => toHandler(clinical.signOff(p, params.draftId))),
        chart: ({ params }) => asClinician((p) => toHandler(clinical.chart(p, params.subject))),
        createAccessRequest: ({ params, payload }) =>
          asClinician((p) => toHandler(consent.createAccessRequest(p, params.subject, payload))),
        openReceived: ({ params }) => asClinician((p) => toHandler(clinical.openReceived(p, params.versionId))),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "device", (h) =>
      h.handleAll({
        feed: ({ query }) => asDevice((d) => toDeviceHandler(pullFeed(d, query.after ?? 0))),
        putManifest: ({ payload }) => asDevice((d) => toDeviceHandler(consent.putManifest(d, payload.manifest))),
        submitGrant: ({ payload }) => asDevice((d) => toDeviceHandler(consent.applyGrant(d, payload.grant))),
        submitRevocation: ({ payload }) => asDevice((d) => toDeviceHandler(consent.revokeGrant(d, payload.revocation))),
        submitDecline: ({ payload }) => asDevice((d) => toDeviceHandler(consent.declineRequest(d, payload.decline))),
        deliver: ({ payload }) => asDevice((d) => toDeviceHandler(ingestDelivery(d, payload.grantId, payload.bundles))),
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

/** The node's routes layer: depends only on `CoreServices` (`SqlClient | Crypto | OrgSigner | NodeIdentity`). */
export function createAppRoutes(options: AppOptions) {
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
    Layer.provide(handlers(options)),
    Layer.provide([authLayers(), RequestGateLive]),
    Layer.provide([NotFoundFallback, cors]),
  );
}
