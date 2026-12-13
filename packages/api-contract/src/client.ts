import { parseJson } from "@glanis/domain";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { GlanisApi, SESSION_BINDING_HEADER } from "./api";
import { type ContractError, isContractError, statusOf } from "./errors";

/** One validated response cached in memory for conditional `If-None-Match` / `304` GETs. */
export interface ConditionalGetEntry {
  readonly etag: string;
  readonly body: Uint8Array;
  readonly contentType: string;
}

const MAX_CACHED_BODY_BYTES = 256 * 1024;

/**
 * Bounded in-memory LRU cache for conditional `GET` responses (`ETag` / `If-None-Match` -> `304`).
 * Scoped by auth identity + full URL so multiple clinics on one node never collide, and cleared
 * immediately when a wallet locks.
 */
export class ConditionalGetCache {
  private readonly entries = new Map<string, ConditionalGetEntry>();
  constructor(private readonly maxEntries = 64) {}

  get(key: string): ConditionalGetEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: ConditionalGetEntry): void {
    if (entry.body.byteLength > MAX_CACHED_BODY_BYTES) return;
    if (this.entries.has(key)) this.entries.delete(key);
    else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, entry);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** A clinician or device bearer token. */
  token?: string | undefined;
  fetch?: typeof fetch;
  /**
   * The fetch `credentials` mode. The clinician web app uses `"include"`, so the browser sends its
   * `HttpOnly` session cookie and the app never holds a token.
   */
  credentials?: "include" | "same-origin" | "omit";
  /** The cookie session id to bind each request to (`SESSION_BINDING_HEADER`), read per request. */
  sessionBinding?: () => string | null;
  /** Optional in-memory `ETag` / `304` cache for safe `GET` requests (cleared on wallet lock). */
  conditionalCache?: ConditionalGetCache;
  /** When true for a GET URL, omits `If-None-Match` so the server returns a fresh `200` response. */
  skipConditionalGet?: (url: string) => boolean;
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
 * Cached `(group, endpoints)` manifest of `ClientApi` so `makeClient` does not eagerly compile
 * Effect Schema codecs for all 79 endpoints up front (which blocks initial page load and wallet
 * boot). Each endpoint compiles once on its first call via `HttpApiClient.endpoint`.
 */
let cachedManifest: ReadonlyArray<readonly [group: string, endpoints: readonly string[]]> | undefined;
function getApiManifest(): ReadonlyArray<readonly [group: string, endpoints: readonly string[]]> {
  if (cachedManifest !== undefined) return cachedManifest;
  const byGroup = new Map<string, string[]>();
  HttpApi.reflect(ClientApi, {
    onGroup({ group }) {
      if (!group.topLevel && !byGroup.has(group.identifier)) byGroup.set(group.identifier, []);
    },
    onEndpoint({ group, endpoint }) {
      if (group.topLevel) return;
      let list = byGroup.get(group.identifier);
      if (!list) {
        list = [];
        byGroup.set(group.identifier, list);
      }
      list.push(endpoint.identifier);
    },
  });
  cachedManifest = [...byGroup.entries()];
  return cachedManifest;
}

/**
 * Every response body must be strict I-JSON before the contract decodes it: duplicate
 * member names and invalid UTF-8 are refused, never resolved last-wins or replaced with U+FFFD.
 * The bytes are cached on the response, so the decoder later reads the same body.
 */
const strictJson = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.flatMap(response.arrayBuffer, (buffer) => {
    if (buffer.byteLength === 0) return Effect.succeed(response);
    try {
      const parsed = parseJson(new Uint8Array(buffer));
      // Reuse the already-parsed JSON so Effect's schema decoder skips a redundant `JSON.parse`.
      const wrapped = Object.create(response, {
        json: { value: Effect.succeed(parsed), enumerable: true },
      }) as HttpClientResponse.HttpClientResponse;
      return Effect.succeed(wrapped);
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

const MIN_REQUEST_COMPRESS_BYTES = 1024;

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== "function") return null;
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writeDone = writer.write(copy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writeDone;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Compresses large JSON request payloads with gzip when the runtime supports Web `CompressionStream`
 * and the compressed form is smaller. Transparently skipped on runtimes without `CompressionStream`.
 */
const compressRequest = (
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientRequest.HttpClientRequest> => {
  if (
    request.body._tag !== "Uint8Array" ||
    request.headers["content-encoding"] !== undefined ||
    request.body.contentLength < MIN_REQUEST_COMPRESS_BYTES
  ) {
    return Effect.succeed(request);
  }
  const body = request.body;
  const raw = body.body;
  return Effect.promise(() => gzipBytes(raw).catch(() => null)).pipe(
    Effect.map((compressed) => {
      if (!compressed || compressed.byteLength >= raw.byteLength) return request;
      return request.pipe(
        HttpClientRequest.setBody(HttpBody.uint8Array(compressed, body.contentType)),
        HttpClientRequest.setHeader("content-encoding", "gzip"),
      );
    }),
  );
};

const requestFullUrl = (request: HttpClientRequest.HttpClientRequest): string =>
  Option.match(HttpClientRequest.toUrl(request), {
    onNone: () => request.url,
    onSome: (u) => u.toString(),
  });

/** Builds the generated client for one node and credential, compiling each endpoint lazily on first call. */
export const makeClient = (options: ClientOptions): Effect.Effect<GlanisClient> => {
  const cache = options.conditionalCache;
  const cacheScope = options.token ?? "";
  const cacheKeyFor = (url: string) => `${cacheScope}\u0000${url}`;
  const baseUrl = options.baseUrl.replace(/\/$/, "");

  const transformClient = (client: HttpClient.HttpClient) => {
    let c = client.pipe(
      HttpClient.mapRequest((request) =>
        options.token === undefined ? request : HttpClientRequest.bearerToken(request, options.token),
      ),
      HttpClient.mapRequest((request) => {
        const session = options.sessionBinding?.() ?? null;
        return session === null ? request : HttpClientRequest.setHeader(request, SESSION_BINDING_HEADER, session);
      }),
      HttpClient.mapRequestEffect(compressRequest),
    );
    if (cache) {
      const baseExecute = c.execute;
      c = HttpClient.makeWith<HttpClientError.HttpClientError, never, HttpClientError.HttpClientError, never>(
        (requestEffect) =>
          Effect.flatMap(requestEffect, (request) => {
            if (request.method !== "GET" || request.headers["if-none-match"] !== undefined) {
              return baseExecute(request).pipe(Effect.flatMap(strictJson));
            }
            const fullUrl = requestFullUrl(request);
            const key = cacheKeyFor(fullUrl);
            const skip = options.skipConditionalGet?.(fullUrl) ?? false;
            const cached = skip ? undefined : cache.get(key);
            const outgoing = cached ? HttpClientRequest.setHeader(request, "if-none-match", cached.etag) : request;
            return Effect.flatMap(baseExecute(outgoing), (response) => {
              if (response.status === 304 && cached) {
                const bodyCopy = new Uint8Array(cached.body.byteLength);
                bodyCopy.set(cached.body);
                const replay = HttpClientResponse.fromWeb(
                  request,
                  new Response(bodyCopy, {
                    status: 200,
                    headers: {
                      "content-type": cached.contentType,
                      etag: response.headers.etag ?? cached.etag,
                    },
                  }),
                );
                return Effect.succeed(replay);
              }
              return Effect.flatMap(strictJson(response), (validated) => {
                const etag = validated.headers.etag;
                if (validated.status === 200 && etag) {
                  return Effect.map(validated.arrayBuffer, (buf) => {
                    cache.set(key, {
                      etag,
                      body: new Uint8Array(buf),
                      contentType: validated.headers["content-type"] ?? "application/json",
                    });
                    return validated;
                  });
                }
                return Effect.succeed(validated);
              });
            });
          }),
        (req) => Effect.succeed(req),
      );
    } else {
      c = c.pipe(HttpClient.transformResponse(Effect.flatMap(strictJson)));
    }
    // Disable W3C/B3 trace header injection so cross-origin browser requests only send
    // headers allowed by the node's CORS preflight policy.
    return c.pipe(HttpClient.transformResponse(Effect.provideService(HttpClient.TracerPropagationEnabled, false)));
  };

  return Effect.gen(function* () {
    const rawHttpClient = yield* HttpClient.HttpClient;
    const services = yield* Effect.context<never>();
    const httpClient = transformClient(rawHttpClient);
    const client: Record<string, Record<string, (request?: unknown) => Effect.Effect<unknown, unknown>>> = {};
    for (const [groupId, endpoints] of getApiManifest()) {
      const groupObj: Record<string, (request?: unknown) => Effect.Effect<unknown, unknown>> = {};
      for (const endpointId of endpoints) {
        let compiled: ((request?: unknown) => Effect.Effect<unknown, unknown>) | undefined;
        groupObj[endpointId] = (request?: unknown) =>
          Effect.suspend(() => {
            if (compiled !== undefined) return compiled(request);
            return HttpApiClient.endpoint(ClientApi, {
              httpClient,
              baseUrl,
              group: groupId as never,
              endpoint: endpointId as never,
            }).pipe(
              Effect.provideContext(services),
              Effect.flatMap((fn) => {
                compiled = fn as (request?: unknown) => Effect.Effect<unknown, unknown>;
                return compiled(request);
              }),
            );
          });
      }
      client[groupId] = groupObj;
    }
    return client as unknown as GlanisClient;
  }).pipe(Effect.provide(httpLayer(options))) as Effect.Effect<GlanisClient>;
};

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
