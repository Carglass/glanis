import {
  AUDITED_READS,
  ClinicianAuth,
  CurrentClinician,
  CurrentDevice,
  CurrentReportSource,
  DeviceAuth,
  GlanisApi,
  NotFound,
  ReportSourceAuth,
  SESSION_BINDING_HEADER,
  Unauthorized,
} from "@glanis/api-contract";
import { base64urlEncode, Crypto } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { makeOidcClient, sameSecret } from "../auth/oidc";
import { forbidden, notFound, unauthorized } from "../errors";
import { getHostedOrganization } from "../repos/organizations";
import { clinicianByOidcIdentity, consumeLoginState, devClinicianById, insertLoginState } from "../repos/sessions";
import { authenticateClinician, authenticateDevice } from "../services/auth";
import { type ClinicianPrincipal, CurrentDeviceTokenHash, isoAt, nowMillis } from "../services/context";
import { authenticateReportSource } from "../services/external-reports";
import {
  authenticateSession,
  CurrentClinicianSession,
  createSession,
  revokeSessionHash,
  revokeSessionToken,
  type SessionInfo,
} from "../services/sessions";
import { hashSecret } from "../tokens";
import {
  checkOrigin,
  clearSessionCookie,
  isFromAnotherOrigin,
  isStateChanging,
  loginStateCookieName,
  loginStateCookieOptions,
  sessionCookie,
  setSessionCookie,
} from "./auth";
import { toHandler } from "./handler";
import { type AppOptions, browserPolicy, sessionPolicy } from "./options";

/** How long an OIDC authorization request may take, from start to callback. */
const LOGIN_STATE_TTL_SECONDS = 600;

const isUnauthorized = Schema.is(Unauthorized);

const toAuth = <A, R>(effect: Effect.Effect<A, Unauthorized | SqlError, R>): Effect.Effect<A, Unauthorized, R> =>
  Effect.catchIf(effect, (e): e is SqlError => !isUnauthorized(e), Effect.die);

const bearer = (credential: Redacted.Redacted<string>) => Redacted.value(credential) || undefined;

export const authLayers = (
  options: AppOptions,
): Layer.Layer<ClinicianAuth | DeviceAuth | ReportSourceAuth, never, SqlClient.SqlClient | Crypto> => {
  const policy = browserPolicy(options);
  const lifetimes = sessionPolicy(options);
  return Layer.mergeAll(
    Layer.effect(
      ClinicianAuth,
      Effect.gen(function* () {
        const services = yield* Effect.context<SqlClient.SqlClient | Crypto>();
        return {
          bearer: (httpEffect, { credential }) =>
            Effect.provideServiceEffect(
              httpEffect,
              CurrentClinician,
              toAuth(authenticateClinician(bearer(credential))).pipe(Effect.provide(services)),
            ),
          // Tried after the bearer token. The contract names the production cookie; a plain-HTTP
          // development node reads its unprefixed development cookie instead.
          session: (httpEffect, { credential, endpoint, group }) =>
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
                AUDITED_READS.has(`${group.identifier}.${endpoint.identifier}`) &&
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
    Layer.effect(
      ReportSourceAuth,
      Effect.gen(function* () {
        const services = yield* Effect.context<SqlClient.SqlClient | Crypto>();
        return {
          bearer: (httpEffect, { credential }) =>
            Effect.provideServiceEffect(
              httpEffect,
              CurrentReportSource,
              toAuth(authenticateReportSource(bearer(credential))).pipe(Effect.provide(services)),
            ),
        };
      }),
    ),
  );
};

export const sessionView = (p: ClinicianPrincipal, info: SessionInfo | undefined) =>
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
    idleTimeoutSeconds: info ? Math.round(info.idleMs / 1000) : null,
  }));

const randomValue = Effect.gen(function* () {
  const crypto = yield* Crypto;
  return base64urlEncode(crypto.randomBytes(32));
});

/** Responses that carry sign-in state are never cached, and never leak the URL they came from. */
const noStore = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.setHeaders(response, { "cache-control": "no-store", "referrer-policy": "no-referrer" });

export const authHandlers = (options: AppOptions) => {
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
      HttpServerResponse.expireCookie(response, loginStateCookieName(policy), loginStateCookieOptions(policy, 0)),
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
            if (token) yield* revokeSessionToken(token, bound);
            if (bound === undefined) yield* clearSessionCookie(policy);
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
                  createdAt: isoAt(now),
                  expiresAt: isoAt(now + LOGIN_STATE_TTL_SECONDS * 1000),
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
