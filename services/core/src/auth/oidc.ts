import { createHash, timingSafeEqual } from "node:crypto";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as JoseError from "effect/jose/JoseError";
import type * as Jwk from "effect/jose/Jwk";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/**
 * The node as an OpenID Connect confidential client for the clinician web app (ADR-0008 §5):
 * authorization code flow with PKCE (`S256`), `state` and `nonce`, client authentication with
 * `client_secret_basic`, and ID-token verification against the provider's JWKS. No token the
 * provider issues ever leaves the node: the browser gets only the node's own session cookie.
 *
 * PKCE `S256` and the provider's JWS algorithms are fixed by RFC 7636 and the identity provider,
 * not by Glanis: they protect sign-in at the provider boundary, not Glanis objects, which stay on
 * the CNSA 2.0 suite of ADR-0009.
 */
export interface OidcOptions {
  /** The provider's issuer identifier, exactly as its discovery document states it. */
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The registered redirect URI: the web app's origin followed by `/v1/auth/oidc/callback`. */
  readonly redirectUri: string;
  /** Where the browser lands after the callback. Never taken from the request. Defaults to `/`. */
  readonly postLoginRedirect?: string;
  /** Space-separated scopes. Defaults to `openid`. */
  readonly scopes?: string;
  /** Accepted ID-token algorithms. Defaults to the asymmetric algorithms providers use. */
  readonly algorithms?: ReadonlyArray<Jwk.AsymmetricAlgorithm>;
  /** Allows `http:` provider endpoints. Development and tests only. */
  readonly allowInsecureHttp?: boolean;
  /** A `fetch` for the provider's endpoints (tests). */
  readonly fetch?: typeof globalThis.fetch;
}

export class OidcError extends Data.TaggedError("OidcError")<{
  readonly reason: "discovery" | "token" | "id_token";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface OidcIdentity {
  readonly issuer: string;
  readonly subject: string;
}

export interface OidcClient {
  readonly postLoginRedirect: string;
  readonly authorizationUrl: (request: {
    readonly state: string;
    readonly nonce: string;
    readonly codeVerifier: string;
  }) => Effect.Effect<string, OidcError>;
  /**
   * Exchanges the code (with the PKCE verifier) and verifies the ID token against `nonce`. Its
   * `auth_time` must show the user authenticated at or after `authenticatedSince` (epoch
   * milliseconds, when the sign-in started): an authentication the provider really performed.
   */
  readonly signIn: (
    code: string,
    codeVerifier: string,
    nonce: string,
    authenticatedSince: number,
  ) => Effect.Effect<OidcIdentity, OidcError>;
}

/**
 * Clock skew allowed between the node and the provider when comparing `auth_time`. Small: a
 * provider session that predates the sign-in by more than this does not count as authenticating.
 */
const AUTH_TIME_SKEW_MS = 10_000;

const DEFAULT_ALGORITHMS: ReadonlyArray<Jwk.AsymmetricAlgorithm> = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
];

const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT = Duration.seconds(10);
const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30 * 1000;

const Discovery = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  code_challenge_methods_supported: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Discovery = typeof Discovery.Type;

const TokenResponse = Schema.Struct({ id_token: Schema.String, token_type: Schema.String });

const IdTokenClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String.check(Schema.isMinLength(1)),
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
  nonce: Schema.String,
  azp: Schema.optionalKey(Schema.String),
  auth_time: Schema.optionalKey(Schema.Number),
});

/** The PKCE `S256` challenge of a verifier (RFC 7636 §4.2). */
export const pkceChallenge = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** `client_secret_basic`: both parts are form-encoded before Base64 (RFC 6749 §2.3.1). */
const basicCredentials = (id: string, secret: string) => {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
  return `Basic ${Buffer.from(`${enc(id)}:${enc(secret)}`).toString("base64")}`;
};

export const makeOidcClient = (options: OidcOptions): OidcClient => {
  const fail = (reason: OidcError["reason"], message: string, cause?: unknown) =>
    new OidcError({ reason, message, ...(cause === undefined ? {} : { cause }) });
  const checkEndpoint = (url: string, what: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return Effect.fail(fail("discovery", `${what} is not a URL`));
    }
    const ok = parsed.protocol === "https:" || (options.allowInsecureHttp === true && parsed.protocol === "http:");
    return ok ? Effect.succeed(parsed) : Effect.fail(fail("discovery", `${what} must use HTTPS`));
  };

  // Redirects are refused: the HTTPS check covers the configured URL only, and a redirect could
  // carry the code and PKCE verifier (form fields) to another, possibly plain-HTTP, endpoint.
  // The client reads `RequestInit` from the requesting fiber, so it is provided alongside the client.
  const httpLayer = Layer.mergeAll(
    options.fetch === undefined
      ? FetchHttpClient.layer
      : FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, options.fetch))),
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
  );
  const cryptoLayer = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

  /** Cancels an unconsumed fetch response body so sockets are released promptly. */
  const cancelBody = (response: HttpClientResponse.HttpClientResponse) =>
    Effect.sync(() => {
      const web = HttpClientResponse.toWeb(response);
      if (Option.isSome(web)) void web.value.body?.cancel().catch(() => {});
    });

  /** Reads at most `MAX_RESPONSE_BYTES` from the response stream, aborting before buffering more. */
  const readBoundedText = (response: HttpClientResponse.HttpClientResponse, reason: OidcError["reason"]) =>
    Effect.gen(function* () {
      const contentLength = response.headers["content-length"];
      if (contentLength !== undefined) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
          yield* cancelBody(response);
          return yield* fail(reason, "Provider response is too large");
        }
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      yield* Stream.runForEach(response.stream, (chunk) => {
        total += chunk.byteLength;
        if (total > MAX_RESPONSE_BYTES) return Effect.fail(fail(reason, "Provider response is too large"));
        chunks.push(chunk);
        return Effect.void;
      });
      return Buffer.concat(chunks, total).toString("utf8");
    });

  /** Sends a request and reads a bounded JSON body; any non-200 answer is a failure. */
  const fetchJson = (request: HttpClientRequest.HttpClientRequest, reason: OidcError["reason"]) =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(HttpClientRequest.acceptJson(request));
      if (response.status !== 200) {
        yield* cancelBody(response);
        return yield* fail(reason, `Provider answered HTTP ${response.status}`);
      }
      const text = yield* readBoundedText(response, reason);
      try {
        return JSON.parse(text) as unknown;
      } catch (cause) {
        return yield* fail(reason, "Provider response is not JSON", cause);
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.fail(fail(reason, "Provider request timed out")),
      }),
      Effect.catchTag("HttpClientError", (cause) => Effect.fail(fail(reason, "Provider request failed", cause))),
      Effect.provide(httpLayer),
    );

  let discovery: Discovery | undefined;
  const discover: Effect.Effect<Discovery, OidcError> = Effect.suspend(() => {
    if (discovery) return Effect.succeed(discovery);
    return Effect.gen(function* () {
      yield* checkEndpoint(options.issuer, "The issuer");
      const url = `${options.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
      const raw = yield* fetchJson(HttpClientRequest.get(url), "discovery");
      const doc = yield* Schema.decodeUnknownEffect(Discovery)(raw).pipe(
        Effect.mapError((cause) => fail("discovery", "Invalid discovery document", cause)),
      );
      // OIDC Discovery §4.3: the document must name exactly the configured issuer.
      if (doc.issuer !== options.issuer) return yield* fail("discovery", "Discovery document names another issuer");
      yield* checkEndpoint(doc.authorization_endpoint, "The authorization endpoint");
      yield* checkEndpoint(doc.token_endpoint, "The token endpoint");
      yield* checkEndpoint(doc.jwks_uri, "The JWKS URI");
      if (doc.code_challenge_methods_supported && !doc.code_challenge_methods_supported.includes("S256")) {
        return yield* fail("discovery", "The provider does not support PKCE S256");
      }
      discovery = doc;
      return doc;
    });
  });

  // The provider's signing keys, refetched when stale or when a token names a key not seen yet.
  let keys: { jwks: Jwks.Jwks["Service"]; fetchedAt: number } | undefined;
  const loadKeys = (jwksUri: string) =>
    Effect.gen(function* () {
      const raw = yield* fetchJson(HttpClientRequest.get(jwksUri), "id_token");
      const keySet = yield* Schema.decodeUnknownEffect(Jwks.KeySet)(raw).pipe(
        Effect.mapError((cause) => fail("id_token", "Invalid JWKS document", cause)),
      );
      const jwks = yield* Jwks.makeLocal(keySet);
      keys = { jwks, fetchedAt: Date.now() };
      return jwks;
    });
  const unavailable = (e: OidcError) =>
    new JoseError.JoseError({ reason: new JoseError.KeySetUnavailable({ description: e.message, cause: e }) });
  const jwksService = (jwksUri: string): Jwks.Jwks["Service"] => {
    const load = Effect.mapError(loadKeys(jwksUri), unavailable);
    return {
      resolve: (selection) =>
        Effect.gen(function* () {
          const current = keys && Date.now() - keys.fetchedAt < JWKS_TTL_MS ? keys.jwks : yield* load;
          return yield* current
            .resolve(selection)
            .pipe(
              Effect.catch((error) =>
                keys && Date.now() - keys.fetchedAt >= JWKS_REFETCH_COOLDOWN_MS
                  ? Effect.flatMap(load, (fresh) => fresh.resolve(selection))
                  : Effect.fail(error),
              ),
            );
        }),
    };
  };

  const algorithms = options.algorithms ?? DEFAULT_ALGORITHMS;

  return {
    postLoginRedirect: options.postLoginRedirect ?? "/",
    authorizationUrl: ({ state, nonce, codeVerifier }) =>
      Effect.map(discover, (doc) => {
        const url = new URL(doc.authorization_endpoint);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("client_id", options.clientId);
        url.searchParams.set("redirect_uri", options.redirectUri);
        url.searchParams.set("scope", options.scopes ?? "openid");
        url.searchParams.set("state", state);
        url.searchParams.set("nonce", nonce);
        url.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
        url.searchParams.set("code_challenge_method", "S256");
        // Every sign-in authenticates afresh: on a shared workstation an open provider session must
        // not sign the next person in, nor unlock a locked workspace.
        url.searchParams.set("prompt", "login");
        url.searchParams.set("max_age", "0");
        return url.toString();
      }),
    signIn: (code, codeVerifier, nonce, authenticatedSince) =>
      Effect.gen(function* () {
        const doc = yield* discover;
        const raw = yield* fetchJson(
          HttpClientRequest.post(doc.token_endpoint).pipe(
            HttpClientRequest.setHeader("authorization", basicCredentials(options.clientId, options.clientSecret)),
            HttpClientRequest.bodyUrlParams({
              grant_type: "authorization_code",
              code,
              redirect_uri: options.redirectUri,
              code_verifier: codeVerifier,
            }),
          ),
          "token",
        );
        const tokens = yield* Schema.decodeUnknownEffect(TokenResponse)(raw).pipe(
          Effect.mapError((cause) => fail("token", "Invalid token response", cause)),
        );
        if (tokens.token_type.toLowerCase() !== "bearer") return yield* fail("token", "Unexpected token type");
        // The access token, and any refresh token, are dropped here: no provider token leaves the node.
        const verified = yield* Jwt.verifyWithKeySet(IdTokenClaims, tokens.id_token, {
          issuer: options.issuer,
          audience: options.clientId,
          algorithms,
          requiredClaims: ["iss", "sub", "aud", "exp", "iat"],
          clockTolerance: Duration.seconds(60),
          maxTokenAge: Duration.minutes(10),
        }).pipe(
          Effect.provideService(Jwks.Jwks, jwksService(doc.jwks_uri)),
          Effect.provide(cryptoLayer),
          Effect.mapError((cause) => fail("id_token", "ID token verification failed", cause)),
        );
        const claims = verified.claims;
        // OIDC Core §3.1.3.7: with several audiences, the authorized party must be this client.
        if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== options.clientId) {
          return yield* fail("id_token", "ID token is not authorized for this client");
        }
        if (claims.azp !== undefined && claims.azp !== options.clientId) {
          return yield* fail("id_token", "ID token is not authorized for this client");
        }
        if (!sameSecret(claims.nonce, nonce)) return yield* fail("id_token", "ID token nonce does not match");
        // `prompt=login`/`max_age=0` are requests a provider may ignore (an existing SSO session);
        // `auth_time` is what proves it authenticated the user (OIDC Core §3.1.2.1).
        if (claims.auth_time === undefined) return yield* fail("id_token", "ID token has no auth_time");
        if (claims.auth_time * 1000 < authenticatedSince - AUTH_TIME_SKEW_MS) {
          return yield* fail("id_token", "The provider did not authenticate the user afresh");
        }
        return { issuer: claims.iss, subject: claims.sub };
      }),
  };
};

export { sameSecret };
