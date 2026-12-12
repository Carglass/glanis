import {
  BadRequest,
  ClinicianAuth,
  Conflict,
  CurrentClinician,
  CurrentDevice,
  DEFAULT_BODY_LIMIT,
  DELIVERY_BODY_LIMIT,
  DeviceAuth,
  DOCUMENTATION_BODY_LIMIT,
  Forbidden,
  GlanisApi,
  Invalid,
  NotFound,
  PayloadTooLarge,
  RequestGate,
  SESSION_BINDING_HEADER,
  Unauthorized,
  UnsupportedMediaType,
} from "@glanis/api-contract";
import { base64urlEncode, CanonicalizationError, Crypto, parseJson } from "@glanis/domain";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { makeOidcClient, type OidcOptions, sameSecret } from "../auth/oidc";
import type { OrgSigner, OrgSignerError } from "../crypto/org-signer";
import { forbidden, notFound, unauthorized } from "../errors";
import { devClinicians, getHostedOrganization, listOrganizations } from "../repos/organizations";
import { listPatients } from "../repos/patients";
import { clinicianByOidcIdentity, consumeLoginState, devClinicianById, insertLoginState } from "../repos/sessions";
import { authenticateClinician, authenticateDevice } from "../services/auth";
import * as clinical from "../services/clinical";
import * as consent from "../services/consent";
import {
  type ClinicianPrincipal,
  CurrentDeviceTokenHash,
  type DevicePrincipal,
  NodeIdentity,
  nowMillis,
  orgRead,
} from "../services/context";
import { ingestDelivery } from "../services/delivery";
import { openEncounterAtCheckIn } from "../services/encounters";
import { pullFeed } from "../services/feed";
import * as linking from "../services/linking";
import * as practice from "../services/practice";
import {
  authenticateSession,
  CurrentClinicianSession,
  createSession,
  DEFAULT_SESSION_POLICY,
  revokeSessionHash,
  revokeSessionToken,
  type SessionInfo,
  type SessionPolicy,
} from "../services/sessions";
import { hashSecret } from "../tokens";
import {
  type BrowserPolicy,
  checkOrigin,
  clearSessionCookie,
  corsMiddleware,
  isFromAnotherOrigin,
  isStateChanging,
  loginStateCookieName,
  loginStateCookieOptions,
  sessionCookie,
  setSessionCookie,
} from "./auth";
import { compressionMiddleware, decompressRequestBody } from "./compression";
import { encounterHandlers } from "./encounters";
import { etagMiddleware } from "./etag";
import { schedulingHandlers } from "./scheduling";

export interface AppOptions {
  /** Exposes development endpoints (the seeded account list and development sign-in). */
  readonly dev: boolean;
  /** Origins allowed plain (credential-less) CORS, for bearer callers. In development, `"*"` only allows loopback origins. */
  readonly corsOrigin: string | string[];
  /**
   * Browser origins the clinician web app is served from. They get credentialed CORS,
   * and a cookie-authenticated request that changes state must carry one of them as its `Origin`.
   */
  readonly webOrigins?: ReadonlyArray<string>;
  /**
   * Whether cookies are `Secure` (and use the `__Host-` / `__Secure-` names). Defaults to `true`
   * unless `dev`: only a development node served over plain HTTP may turn it off.
   */
  readonly secureCookies?: boolean;
  /** Session lifetimes; defaults to 12 hours absolute and 30 minutes idle. */
  readonly session?: Partial<SessionPolicy>;
  /** OpenID Connect sign-in; without it only development sign-in (and bearer tokens) remain. */
  readonly oidc?: OidcOptions;
}

/** How long an OIDC authorization request may take, from start to callback. */
const LOGIN_STATE_TTL_SECONDS = 600;

const browserPolicy = (options: AppOptions): BrowserPolicy => ({
  secure: options.secureCookies ?? !options.dev,
  webOrigins: options.webOrigins ?? [],
  dev: options.dev,
});

const sessionPolicy = (options: AppOptions): SessionPolicy => ({ ...DEFAULT_SESSION_POLICY, ...options.session });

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
 * concurrently between auth middleware and Phase 2 commit).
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

const allowRoles =
  (...roles: string[]) =>
  <A, E, R>(f: (p: ClinicianPrincipal) => Effect.Effect<A, E, R>) =>
    asClinician(
      (p): Effect.Effect<A, E | Forbidden, R> =>
        roles.includes(p.role)
          ? f(p)
          : Effect.fail(new Forbidden({ code: "forbidden", message: "This action is unavailable for your role" })),
    );
const admin = allowRoles("admin");
const registry = allowRoles("physician", "receptionist");
const careTeam = allowRoles("physician", "nurse");
const physician = allowRoles("physician");

const asDevice = <A, E, R>(f: (d: DevicePrincipal) => Effect.Effect<A, E, R>) => Effect.flatMap(CurrentDevice, f);

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const badRequest = (message: string, details: ReadonlyArray<{ code?: string; path: unknown; message: string }>) =>
  new BadRequest({ code: "bad_request", message, details: details as never });

const tooLarge = (limit: number) =>
  new PayloadTooLarge({ code: "payload_too_large", message: `Request body exceeds ${limit} bytes` });

const bodyLimit = (endpoint: HttpApiEndpoint.Top) =>
  endpoint.path.endsWith("/deliveries")
    ? DELIVERY_BODY_LIMIT
    : endpoint.path.endsWith("/documentation")
      ? DOCUMENTATION_BODY_LIMIT
      : DEFAULT_BODY_LIMIT;

/** Wraps an `HttpServerRequest` to serve already-decompressed (and optionally pre-parsed) body bytes. */
function withPlainBody(
  request: HttpServerRequest.HttpServerRequest,
  bytes: Uint8Array,
  parsedJson?: unknown,
): HttpServerRequest.HttpServerRequest {
  const textEffect = Effect.sync(() => new TextDecoder().decode(bytes));
  const jsonEffect =
    parsedJson !== undefined
      ? Effect.succeed(parsedJson as Schema.Json)
      : Effect.map(textEffect, (t) => JSON.parse(t) as Schema.Json);
  return Object.create(request, {
    arrayBuffer: {
      value: Effect.sync(
        () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ),
      enumerable: true,
    },
    text: { value: textEffect, enumerable: true },
    json: { value: jsonEffect, enumerable: true },
    stream: { value: Stream.make(bytes), enumerable: true },
  }) as HttpServerRequest.HttpServerRequest;
}

/**
 * The request gate: bounds the body, decompresses `Content-Encoding: gzip` with a strict
 * size ceiling, and parses it as strict I-JSON before the contract decodes it.
 * Decoding failures become structured 400s.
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
    let nextEffect = httpEffect;
    if (hasPayload || HttpMethod.hasBody(request.method)) {
      const rawBody = yield* request.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(limit)),
        Effect.catch((error) =>
          error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
            ? Effect.fail(tooLarge(limit))
            : Effect.die(error),
        ),
      );
      const contentEncoding = request.headers["content-encoding"];
      const plainBytes = yield* decompressRequestBody(new Uint8Array(rawBody), contentEncoding, limit);
      if (hasPayload) {
        let parsed: unknown;
        try {
          parsed = parseJson(plainBytes);
        } catch (error) {
          if (!(error instanceof CanonicalizationError)) throw error;
          return yield* badRequest("Request body is not I-JSON", [
            { code: error.reason, path: error.path, message: error.message },
          ]);
        }
        nextEffect = Effect.provideService(
          httpEffect,
          HttpServerRequest.HttpServerRequest,
          withPlainBody(request, plainBytes, parsed),
        );
      } else if (contentEncoding) {
        nextEffect = Effect.provideService(
          httpEffect,
          HttpServerRequest.HttpServerRequest,
          withPlainBody(request, plainBytes),
        );
      }
    }
    return yield* Effect.catchIf(
      nextEffect,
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

const authLayers = (
  options: AppOptions,
): Layer.Layer<ClinicianAuth | DeviceAuth, never, SqlClient.SqlClient | Crypto> => {
  const policy = browserPolicy(options);
  const lifetimes = sessionPolicy(options);
  return Layer.mergeAll(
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
          // Tried after the bearer token. The contract names the production cookie; a plain-HTTP
          // development node reads its unprefixed development cookie instead.
          session: (httpEffect, { credential, endpoint }) =>
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const token = policy.secure ? bearer(credential) : yield* sessionCookie(policy);
              if (!token) {
                return yield* request.headers.authorization
                  ? unauthorized("Unknown or inactive clinician token")
                  : unauthorized();
              }
              // CSRF defense: a cookie is an ambient credential, so a state change needs a trusted Origin.
              // So does any request the browser marks as coming from another origin: reads are audited
              // writes too (chart views, received-record disclosures), and a sibling origin on the same
              // site still sends a SameSite=Strict cookie.
              if ((isStateChanging(request.method) || isFromAnotherOrigin(request)) && !(yield* checkOrigin(policy))) {
                return yield* forbidden("Cross-origin request refused: untrusted Origin");
              }
              // These GETs write an audit event and opening a received record changes retention.
              // Require the non-simple binding header even when Fetch Metadata is missing.
              if (
                (endpoint.identifier === "chart" || endpoint.identifier === "openReceived") &&
                !request.headers[SESSION_BINDING_HEADER]
              ) {
                return yield* forbidden("A session binding is required for audited reads");
              }
              // With the page's session binding, a cookie that now names another session is refused.
              const { principal, info } = yield* toAuth(
                authenticateSession(token, lifetimes, request.headers[SESSION_BINDING_HEADER]),
              ).pipe(Effect.provide(services));
              return yield* httpEffect.pipe(
                Effect.provideService(CurrentClinician, principal),
                Effect.provideService(CurrentClinicianSession, info),
              );
            }),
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
};

const sessionView = (p: ClinicianPrincipal, info: SessionInfo | undefined) =>
  Effect.map(getHostedOrganization(p.organizationId), (org) => ({
    clinician: {
      id: p.clinicianId,
      displayName: p.displayName,
      role: p.role,
      organization: { id: org.id, name: org.name, publicKey: org.publicKey },
    },
    method: info?.method ?? ("bearer" as const),
    sessionId: info?.sessionId ?? null,
    expiresAt: info?.expiresAt ?? null,
    idleTimeoutSeconds: info?.idleTimeoutSeconds ?? null,
  }));

const randomValue = Effect.gen(function* () {
  const crypto = yield* Crypto;
  return base64urlEncode(crypto.randomBytes(32));
});

/** Responses that carry sign-in state are never cached, and never leak the URL they came from. */
const noStore = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.setHeaders(response, { "cache-control": "no-store", "referrer-policy": "no-referrer" });

const authHandlers = (options: AppOptions) => {
  const policy = browserPolicy(options);
  const lifetimes = sessionPolicy(options);
  const oidc = options.oidc ? makeOidcClient(options.oidc) : undefined;
  const noOidc = () => Effect.fail(new NotFound({ code: "not_found", message: "OIDC sign-in is not configured" }));
  const untrusted = () => forbidden("Cross-origin request refused: untrusted Origin");

  /** Replaces any session the browser holds with a new one for `account`. */
  const startSession = (account: Parameters<typeof createSession>[0], method: "oidc" | "dev") =>
    Effect.gen(function* () {
      const previous = yield* sessionCookie(policy);
      if (previous) yield* revokeSessionToken(previous);
      const { token, info } = yield* createSession(account, method, lifetimes);
      yield* setSessionCookie(policy, token);
      return info;
    });

  const clearLoginState = HttpEffect.appendPreResponseHandler((_req, response) =>
    Effect.orDie(
      HttpServerResponse.setCookie(response, loginStateCookieName(policy), "", loginStateCookieOptions(policy, 0)),
    ),
  );

  return HttpApiBuilder.group(GlanisApi, "auth", (h) =>
    h.handleAll({
      providers: () => Effect.succeed({ devLogin: options.dev, oidc: oidc !== undefined }),
      devLogin: ({ payload }) =>
        toHandler(
          Effect.gen(function* () {
            if (!options.dev) return yield* notFound("Route");
            // Login CSRF: only the web app's own origin may plant a session.
            if (!(yield* checkOrigin(policy))) return yield* untrusted();
            const account = yield* devClinicianById(payload.clinicianId);
            if (!account) return yield* notFound("Development account");
            const info = yield* startSession(account, "dev");
            return yield* sessionView(
              {
                kind: "clinician",
                clinicianId: account.id,
                organizationId: account.organizationId,
                displayName: account.displayName,
                role: account.role,
              },
              info,
            );
          }),
        ),
      logout: () =>
        toHandler(
          Effect.gen(function* () {
            if (!(yield* checkOrigin(policy))) return yield* untrusted();
            const token = yield* sessionCookie(policy);
            // A page bound to its session ends only that one. It leaves the cookie alone: another tab
            // may have set a newer session under the same name, which a late deletion would wipe.
            const bound = (yield* HttpServerRequest.HttpServerRequest).headers[SESSION_BINDING_HEADER];
            if (bound !== undefined) {
              if (token) yield* revokeSessionToken(token, bound);
              return;
            }
            if (token) yield* revokeSessionToken(token);
            yield* clearSessionCookie(policy);
          }),
        ),
      oidcStart: () =>
        oidc === undefined
          ? noOidc()
          : toHandler(
              Effect.gen(function* () {
                const crypto = yield* Crypto;
                const [ref, state, nonce, codeVerifier] = [
                  yield* randomValue,
                  yield* randomValue,
                  yield* randomValue,
                  yield* randomValue,
                ];
                const location = yield* oidc
                  .authorizationUrl({ state, nonce, codeVerifier })
                  .pipe(
                    Effect.catchTag("OidcError", (e) =>
                      Effect.as(Effect.logError(`OIDC discovery failed (${e.reason}): ${e.message}`), undefined),
                    ),
                  );
                if (location === undefined) {
                  return noStore(
                    HttpServerResponse.redirect(failureRedirect(oidc.postLoginRedirect, "provider_unavailable")),
                  );
                }
                const now = yield* nowMillis;
                // The start is a same-origin navigation, so it still carries the session cookie; the
                // provider's cross-site redirect back will not.
                const previous = yield* sessionCookie(policy);
                yield* insertLoginState({
                  refHash: hashSecret(crypto, ref),
                  state,
                  nonce,
                  codeVerifier,
                  previousSessionHash: previous ? hashSecret(crypto, previous) : null,
                  createdAt: new Date(now).toISOString(),
                  expiresAt: new Date(now + LOGIN_STATE_TTL_SECONDS * 1000).toISOString(),
                });
                const response = yield* HttpServerResponse.setCookie(
                  HttpServerResponse.redirect(location, { status: 302 }),
                  loginStateCookieName(policy),
                  ref,
                  loginStateCookieOptions(policy, LOGIN_STATE_TTL_SECONDS),
                ).pipe(Effect.orDie);
                return noStore(response);
              }),
            ),
      oidcCallback: ({ query }) =>
        oidc === undefined
          ? noOidc()
          : toHandler(
              Effect.gen(function* () {
                const crypto = yield* Crypto;
                // The login-state cookie is single-use: it is deleted on every outcome.
                yield* clearLoginState;
                const fail = (code: string) =>
                  Effect.succeed(noStore(HttpServerResponse.redirect(failureRedirect(oidc.postLoginRedirect, code))));
                const ref = (yield* HttpServerRequest.HttpServerRequest).cookies[loginStateCookieName(policy)];
                if (!ref) return yield* fail("missing_state");
                const login = yield* consumeLoginState(hashSecret(crypto, ref));
                const now = yield* nowMillis;
                if (!login || Date.parse(login.expiresAt) <= now) return yield* fail("invalid_state");
                if (!query.state || !sameSecret(query.state, login.state)) return yield* fail("invalid_state");
                if (query.error !== undefined || !query.code) return yield* fail("provider_error");
                const identity = yield* oidc
                  .signIn(query.code, login.codeVerifier, login.nonce, Date.parse(login.createdAt))
                  .pipe(
                    Effect.catchTag("OidcError", (e) =>
                      Effect.as(
                        // Not the cause: it can quote the provider's response.
                        Effect.logWarning(`OIDC sign-in refused (${e.reason}): ${e.message}`),
                        undefined,
                      ),
                    ),
                  );
                if (!identity) return yield* fail("invalid_token");
                const account = yield* clinicianByOidcIdentity(identity.issuer, identity.subject);
                if (!account) return yield* fail("unknown_account");
                // The session the browser held when this sign-in began ends with it.
                if (login.previousSessionHash) yield* revokeSessionHash(login.previousSessionHash);
                yield* startSession(account, "oidc");
                return noStore(HttpServerResponse.redirect(oidc.postLoginRedirect, { status: 302 }));
              }),
            ),
    }),
  );
};

/** The web app's landing page, with an enumerated `signin_error` code (never free text). */
const failureRedirect = (base: string, code: string) => `${base}${base.includes("?") ? "&" : "?"}signin_error=${code}`;

const handlers = (options: AppOptions) =>
  Layer.mergeAll(
    encounterHandlers,
    schedulingHandlers({ openEncounter: openEncounterAtCheckIn }),
    authHandlers(options),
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
    HttpApiBuilder.group(GlanisApi, "practice", (h) =>
      h.handleAll({
        staff: () => admin((p) => toHandler(practice.staff(p))),
        updateStaff: ({ params, payload }) => admin((p) => toHandler(practice.updateStaff(p, params.id, payload))),
        exportAudit: () => admin((p) => toHandler(practice.exportAudit(p))),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "clinician", (h) =>
      h.handleAll({
        session: () =>
          asClinician((p) =>
            Effect.gen(function* () {
              const info = yield* CurrentClinicianSession;
              return yield* toHandler(sessionView(p, info));
            }),
          ),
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
          allowRoles(
            "physician",
            "nurse",
            "receptionist",
          )((p) =>
            toHandler(
              Effect.map(orgRead(p.organizationId, listPatients(p.organizationId)), (patients) => ({ patients })),
            ),
          ),
        registerPatient: ({ payload }) => registry((p) => toHandler(linking.registerPatient(p, payload))),
        editPatient: ({ params, payload }) =>
          registry((p) => toHandler(linking.editPatient(p, params.subject, payload))),
        issueLinkCode: ({ params }) => registry((p) => toHandler(linking.issueLinkCode(p, params.subject))),
        issueRelinkCode: ({ params }) => physician((p) => toHandler(linking.issueRelinkCode(p, params.subject))),
        revokeDevice: ({ params, payload }) =>
          physician((p) => toHandler(linking.revokeDeviceForPatient(p, params.subject, payload.linkGeneration))),
        createDraft: ({ params, payload }) =>
          careTeam((p) => toHandler(clinical.createDraft(p, params.subject, payload))),
        updateDraft: ({ params, payload }) =>
          careTeam((p) => toHandler(clinical.editDraft(p, params.draftId, payload))),
        signOffDraft: ({ params, payload }) =>
          physician((p) => toHandler(clinical.signOff(p, params.draftId, payload.expectedRevision))),
        chart: ({ params }) => careTeam((p) => toHandler(clinical.chart(p, params.subject))),
        createAccessRequest: ({ params, payload }) =>
          physician((p) => toHandler(consent.createAccessRequest(p, params.subject, payload))),
        openReceived: ({ params }) => careTeam((p) => toHandler(clinical.openReceived(p, params.versionId))),
      }),
    ),
    HttpApiBuilder.group(GlanisApi, "device", (h) =>
      h.handleAll({
        feed: ({ query }) =>
          asDevice((d) =>
            Effect.gen(function* () {
              const ifNoneMatch = (yield* HttpServerRequest.HttpServerRequest).headers["if-none-match"];
              const res = yield* toDeviceHandler(pullFeed(d, query.after ?? 0, ifNoneMatch));
              if (res.notModified) {
                return HttpServerResponse.empty({
                  status: 304,
                  headers: { etag: res.etag, "cache-control": "no-store" },
                });
              }
              yield* HttpEffect.appendPreResponseHandler((_req, response) =>
                Effect.succeed(HttpServerResponse.setHeader(response, "etag", res.etag)),
              );
              return { entries: res.entries, checkpoint: res.checkpoint };
            }),
          ),
        putManifest: ({ payload }) => asDevice((d) => toDeviceHandler(consent.putManifest(d, payload.manifest))),
        submitGrant: ({ payload }) => asDevice((d) => toDeviceHandler(consent.applyGrant(d, payload.grant))),
        submitRevocation: ({ payload }) => asDevice((d) => toDeviceHandler(consent.revokeGrant(d, payload.revocation))),
        submitDecline: ({ payload }) => asDevice((d) => toDeviceHandler(consent.declineRequest(d, payload.decline))),
        deliver: ({ payload }) =>
          asDevice((d) => toDeviceHandler(ingestDelivery(d, payload.grantId, payload.proofs, payload.bundles))),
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

/** The node's routes layer: depends only on `CoreServices` (`SqlClient | Crypto | OrgSigner | NodeIdentity`). */
export function createAppRoutes(options: AppOptions) {
  const cors = HttpRouter.middleware(corsMiddleware(browserPolicy(options), options.corsOrigin), { global: true });
  return HttpApiBuilder.layer(GlanisApi).pipe(
    Layer.provide(handlers(options)),
    Layer.provide([authLayers(options), RequestGateLive]),
    Layer.provide([NotFoundFallback, cors, NoStore, Compression, ConditionalEtag]),
  );
}
