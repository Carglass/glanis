import { parseJson } from "@glanis/domain";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import { GlanisApi, SESSION_BINDING_HEADER } from "./api";
import { type ContractError, isContractError, statusOf } from "./errors";

export interface ClientOptions {
  baseUrl: string;
  /** A clinician or device bearer token. */
  token?: string;
  fetch?: typeof fetch;
  /**
   * The fetch `credentials` mode. The clinician web app uses `"include"`, so the browser sends its
   * `HttpOnly` session cookie and the app never holds a token (ADR-0008 §5).
   */
  credentials?: "include" | "same-origin" | "omit";
  /** The cookie session id to bind each request to (`SESSION_BINDING_HEADER`), read per request. */
  sessionBinding?: () => string | null;
}

/** The generated client: one Effect-returning method per endpoint, grouped as in the API. */
export type GlanisClient = HttpApiClient.ForApi<typeof GlanisApi>;

/**
 * The client decodes with the contract's strictness on both sides: a member the contract does not
 * name is an error, not silently dropped, because dropping it would change what a signature covers.
 */
const ClientApi = GlanisApi.annotate(HttpApi.SuccessParseOptions, { onExcessProperty: "error" }).annotate(
  HttpApi.ErrorParseOptions,
  { onExcessProperty: "error" },
);

/**
 * Every response body must be strict I-JSON before the contract decodes it (ADR-0009 §4): duplicate
 * member names and invalid UTF-8 are refused, never resolved last-wins or replaced with U+FFFD.
 * The bytes are cached on the response, so the decoder later reads the same body.
 */
const strictJson = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.flatMap(response.arrayBuffer, (buffer) => {
    if (buffer.byteLength === 0) return Effect.succeed(response);
    try {
      parseJson(new Uint8Array(buffer));
      return Effect.succeed(response);
    } catch (error) {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.DecodeError({
            request: response.request,
            response,
            description: `HTTP ${response.status} response is not I-JSON: ${(error as Error).message}`,
          }),
        }),
      );
    }
  });

const httpLayer = (options: ClientOptions) => {
  let layer = FetchHttpClient.layer;
  if (options.fetch !== undefined)
    layer = layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, options.fetch)));
  // A 307/308 must never forward a note, a link code or session headers to a redirect target.
  return layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.RequestInit, {
        redirect: "error",
        credentials: options.credentials ?? "omit",
      }),
    ),
  );
};

/** Builds the generated client for one node and credential. */
export const makeClient = (options: ClientOptions): Effect.Effect<GlanisClient> =>
  HttpApiClient.make(ClientApi, {
    baseUrl: options.baseUrl.replace(/\/$/, ""),
    transformClient: (client) =>
      client.pipe(
        HttpClient.mapRequest((request) =>
          options.token === undefined ? request : HttpClientRequest.bearerToken(request, options.token),
        ),
        HttpClient.mapRequest((request) => {
          const session = options.sessionBinding?.() ?? null;
          return session === null ? request : HttpClientRequest.setHeader(request, SESSION_BINDING_HEADER, session);
        }),
        HttpClient.transformResponse(Effect.flatMap(strictJson)),
        // Disable W3C/B3 trace header injection so cross-origin browser requests only send
        // headers allowed by the node's CORS preflight policy (authorization, content-type, x-glanis-session).
        HttpClient.transformResponse(Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
      ),
  }).pipe(Effect.provide(httpLayer(options))) as Effect.Effect<GlanisClient>;

/**
 * A failed call, as plain data for code outside Effect. `status` is the node's own answer when the
 * node refused the request with a contract error. Anything else (an unreachable node, a proxy's HTML
 * page, a body that is not the contract's) is a 502 `invalid_response` or a 503 `unreachable`, so a
 * caller never mistakes it for the node refusing: the patient wallet treats 4xx as final.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }

  static fromContractError(error: ContractError): ApiError {
    return new ApiError(statusOf(error), error.code, error.message, error.details);
  }
}

/** Maps any failure of a client call to an `ApiError`. Defects are rethrown as they are. */
export function toApiError(cause: Cause.Cause<unknown>): unknown {
  const failure = cause.reasons.find(Cause.isFailReason)?.error;
  if (failure === undefined) return Cause.squash(cause);
  if (isContractError(failure)) return ApiError.fromContractError(failure);
  if (HttpClientError.isHttpClientError(failure) && failure.reason._tag === "TransportError") {
    const cause = failure.reason.cause;
    const detail = cause instanceof Error && cause.message ? `${failure.message}: ${cause.message}` : failure.message;
    return new ApiError(503, "unreachable", detail);
  }
  const message = failure instanceof Error ? failure.message : String(failure);
  return new ApiError(502, "invalid_response", message);
}

/** Runs a client effect as a promise that rejects with an `ApiError`. */
export async function runCall<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw toApiError(exit.cause);
}

/** A generated method's decoded success: the generic method also offers raw-response modes. */
type Decoded<A> = Exclude<
  A,
  HttpClientResponse.HttpClientResponse | readonly [unknown, HttpClientResponse.HttpClientResponse]
>;

/** Strips raw-response options from the Promise wrapper so callers always receive decoded data. */
type DecodedRequest<Req> = Omit<Extract<Req, object>, "responseMode" | "sseOptions">;

type Promised<T> = {
  readonly [G in keyof T]: {
    readonly [E in keyof T[G]]: T[G][E] extends (request: infer Req) => Effect.Effect<infer A, infer _E, infer _R>
      ? keyof DecodedRequest<Req> extends never
        ? () => Promise<Decoded<A>>
        : (request: DecodedRequest<Req>) => Promise<Decoded<A>>
      : never;
  };
};

/** The generated client with promise-returning methods that reject with `ApiError`. */
export type Client = Promised<GlanisClient>;

/** Request and response types of one endpoint, for code that holds results in state. */
export type Request<G extends keyof Client, E extends keyof Client[G]> = Client[G][E] extends (
  ...args: infer Args
) => Promise<unknown>
  ? Args[0]
  : never;
export type Response<G extends keyof Client, E extends keyof Client[G]> = Client[G][E] extends (
  ...args: never[]
) => Promise<infer A>
  ? A
  : never;

const REQUEST_KEYS = ["params", "query", "headers", "payload"] as const;

/**
 * Forwards only the contract's request fields (reading each inherited/getter property once) and
 * never `responseMode` or `sseOptions`, whether the caller passed an object, instance, or callable.
 */
function sanitizeRequest(request: unknown): Record<string, unknown> | undefined {
  if (request == null || (typeof request !== "object" && typeof request !== "function")) return undefined;
  const r = request as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const key of REQUEST_KEYS) {
    if (key in r) {
      const value = r[key];
      if (value !== undefined) clean[key] = value;
    }
  }
  return clean;
}

/** A promise-based client for code outside Effect, such as the patient wallet and tests. */
export function createClient(options: ClientOptions): Client {
  const client = Effect.runSync(makeClient(options)) as unknown as Record<
    string,
    Record<string, (...args: unknown[]) => Effect.Effect<unknown, unknown>>
  >;
  const wrapped: Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>> = {};
  for (const [group, endpoints] of Object.entries(client)) {
    const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const [name, call] of Object.entries(endpoints)) {
      methods[name] = (request?: unknown) => runCall(call(sanitizeRequest(request)));
    }
    wrapped[group] = methods;
  }
  return wrapped as unknown as Client;
}
