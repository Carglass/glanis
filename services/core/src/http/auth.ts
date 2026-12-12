import {
  DEV_LOGIN_STATE_COOKIE,
  DEV_SESSION_COOKIE,
  LOGIN_STATE_COOKIE,
  SESSION_BINDING_HEADER,
  SESSION_COOKIE,
} from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Browser-facing cookie and origin policy for the clinician BFF.
 *
 * `secure` is true everywhere except a development node served over plain HTTP: there the cookies
 * drop `Secure` (and with it the `__Host-` / `__Secure-` name prefixes) so a local browser keeps them.
 */
export interface BrowserPolicy {
  readonly secure: boolean;
  /** Origins trusted for credentialed CORS and for cookie-authenticated state changes. */
  readonly webOrigins: ReadonlyArray<string>;
  /** Development nodes also trust an `Origin` that equals the request's own host (same-origin via a dev proxy). */
  readonly dev: boolean;
}

export const sessionCookieName = (p: BrowserPolicy) => (p.secure ? SESSION_COOKIE : DEV_SESSION_COOKIE);
export const loginStateCookieName = (p: BrowserPolicy) => (p.secure ? LOGIN_STATE_COOKIE : DEV_LOGIN_STATE_COOKIE);

/** The session token the browser presented, if any. */
export const sessionCookie = (
  p: BrowserPolicy,
): Effect.Effect<string | undefined, never, HttpServerRequest.HttpServerRequest> =>
  Effect.map(HttpServerRequest.HttpServerRequest, (r) => r.cookies[sessionCookieName(p)] || undefined);

const sessionCookieOptions = (p: BrowserPolicy) =>
  ({ httpOnly: true, secure: p.secure, sameSite: "strict", path: "/" }) as const;

/** `HttpOnly; SameSite=Strict; Path=/` and `Secure` outside plain-HTTP development. A browser-session cookie. */
export const setSessionCookie = (p: BrowserPolicy, token: string) =>
  HttpEffect.appendPreResponseHandler((_req, response) =>
    Effect.orDie(HttpServerResponse.setCookie(response, sessionCookieName(p), token, sessionCookieOptions(p))),
  );

export const clearSessionCookie = (p: BrowserPolicy) =>
  HttpEffect.appendPreResponseHandler((_req, response) =>
    Effect.orDie(
      HttpServerResponse.setCookie(response, sessionCookieName(p), "", {
        ...sessionCookieOptions(p),
        maxAge: 0,
        expires: new Date(0),
      }),
    ),
  );

/**
 * The login-state cookie: `SameSite=Lax` (the provider's redirect back is cross-site) and `Path=/`, as
 * the `__Host-` prefix requires. It holds only a one-use random reference to the server-side state.
 */
export const loginStateCookieOptions = (p: BrowserPolicy, maxAgeSeconds: number) =>
  ({
    httpOnly: true,
    secure: p.secure,
    sameSite: "lax",
    path: "/",
    maxAge: `${maxAgeSeconds} seconds`,
    ...(maxAgeSeconds === 0 ? { expires: new Date(0) } : {}),
  }) as const;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const isStateChanging = (method: string) => !SAFE_METHODS.has(method.toUpperCase());

/**
 * Whether the browser says the request comes from another origin (`Sec-Fetch-Site: same-site` or
 * `cross-site`). Same-origin requests, user navigations (`none`) and non-browser callers (no header)
 * are not.
 */
export const isFromAnotherOrigin = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const site = request.headers["sec-fetch-site"];
  return site === "same-site" || site === "cross-site";
};

/**
 * Whether the request's `Origin` is one the node trusts: an exact match with a configured web
 * origin, or, on a development node only, the request's own `Host` (the web app's dev server
 * proxying `/v1` to the node keeps the browser's `Host`). A missing `Origin` is never trusted.
 */
export const isTrustedOrigin = (p: BrowserPolicy, request: HttpServerRequest.HttpServerRequest): boolean => {
  const origin = request.headers.origin;
  if (!origin || origin === "null") return false;
  if (p.webOrigins.includes(origin)) return true;
  if (p.dev) {
    const host = request.headers.host;
    if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true;
  }
  return false;
};

/** Logs and reports whether a state-changing cookie request carries a trusted `Origin`. */
export const checkOrigin = (p: BrowserPolicy) =>
  Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
    isTrustedOrigin(p, request)
      ? Effect.succeed(true)
      : Effect.as(Effect.logWarning(`refused a cookie-authenticated ${request.method} with untrusted Origin`), false),
  );

// Match the whole authority, including the Host retained by the Vite proxy. Arbitrary
// names resolving to a loopback address must not authorize access to the seeded node.
const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const localOrigin = (origin: string) =>
  /^https?:\/\//i.test(origin) && localHost.test(origin.slice(origin.indexOf("//") + 2));

const ALLOWED_METHODS = "GET, POST, PUT, PATCH, OPTIONS";
const ALLOWED_HEADERS = `authorization,content-type,content-encoding,if-none-match,${SESSION_BINDING_HEADER}`;

/**
 * CORS for two kinds of caller:
 * - a trusted web origin gets credentialed CORS (its exact origin and `Allow-Credentials: true`), so a
 *   clinician web app on another origin can send its session cookie;
 * - other allowed origins (`corsOrigin`, possibly `*` on a development node, for the patient app's
 *   bearer calls) get plain CORS without credentials. `*` is never combined with credentials.
 */
export const corsMiddleware =
  (p: BrowserPolicy, corsOrigin: string | ReadonlyArray<string>) =>
  <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) => {
    const origins = typeof corsOrigin === "string" ? [corsOrigin] : corsOrigin;
    const any = origins.includes("*");
    const allowFor = (origin: string | undefined): Record<string, string> => {
      if (origin === undefined) return {};
      if (p.webOrigins.includes(origin)) {
        return { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" };
      }
      if (any && !p.dev) return { "access-control-allow-origin": "*" };
      if (any && localOrigin(origin)) return { "access-control-allow-origin": origin, vary: "Origin" };
      if (origins.includes(origin)) return { "access-control-allow-origin": origin, vary: "Origin" };
      return { vary: "Origin" };
    };
    return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      // In-process Fetch requests may omit Host. The HTTP listener requires it for HTTP/1.1.
      if (p.dev && request.headers.host !== undefined && !localHost.test(request.headers.host)) {
        return Effect.succeed(HttpServerResponse.empty({ status: 403 }));
      }
      const origin = request.headers.origin;
      const allow = allowFor(origin);
      if (request.method === "OPTIONS" && request.headers["access-control-request-method"] !== undefined) {
        return Effect.succeed(
          HttpServerResponse.empty({
            status: 204,
            headers:
              "access-control-allow-origin" in allow
                ? {
                    ...allow,
                    "access-control-allow-methods": ALLOWED_METHODS,
                    "access-control-allow-headers": ALLOWED_HEADERS,
                    "access-control-max-age": "600",
                  }
                : allow,
          }),
        );
      }
      return Effect.map(app, (response) => {
        const headers: Record<string, string> =
          "access-control-allow-origin" in allow ? { ...allow, "access-control-expose-headers": "ETag" } : allow;
        if (!("vary" in headers) || !response.headers.vary) return HttpServerResponse.setHeaders(response, headers);
        const existing = response.headers.vary;
        const merged = existing.split(",").some((p) => p.trim().toLowerCase() === "origin" || p.trim() === "*")
          ? existing
          : `${existing}, Origin`;
        return HttpServerResponse.setHeaders(response, { ...headers, vary: merged });
      });
    });
  };
