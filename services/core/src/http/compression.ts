import { promisify } from "node:util";
import { brotliCompress, deflate, gunzip, gzip, constants as zlibConstants, zstdCompress } from "node:zlib";
import { BadRequest, PayloadTooLarge, UnsupportedMediaType } from "@glanis/api-contract";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const zstdCompressAsync = promisify(zstdCompress);
const gunzipAsync = promisify(gunzip);

/** Responses smaller than this rarely shrink enough to justify compression overhead. */
const MIN_COMPRESS_BYTES = 512;

export type ContentEncoding = "zstd" | "br" | "gzip" | "deflate";

const ENCODING_PREFERENCE: readonly ContentEncoding[] = ["zstd", "br", "gzip", "deflate"];

/**
 * Parses an HTTP `Accept-Encoding` header (RFC 9110 §12.5.3) and picks the highest-priority
 * supported encoding, respecting `q=0` exclusions and client quality weights.
 */
export function negotiateEncoding(acceptEncoding: string | undefined): ContentEncoding | null {
  if (!acceptEncoding) return null;
  const weights = new Map<string, number>();
  let wildcard: number | undefined;
  for (const part of acceptEncoding.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawName, ...params] = trimmed.split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q" && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
      }
    }
    if (name === "*") wildcard = q;
    else weights.set(name === "x-gzip" ? "gzip" : name, q);
  }
  let best: ContentEncoding | null = null;
  let bestQ = 0;
  for (const candidate of ENCODING_PREFERENCE) {
    const q = weights.has(candidate) ? (weights.get(candidate) as number) : (wildcard ?? 0);
    if (q > bestQ) {
      bestQ = q;
      best = candidate;
    }
  }
  return bestQ > 0 ? best : null;
}

/** Appends a header token to a `Vary` header value without duplicating tokens. */
export function mergeVary(existing: string | undefined, token: string): string {
  if (!existing) return token;
  const parts = existing
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase() || p === "*")) return existing;
  return `${parts.join(", ")}, ${token}`;
}

async function compressBuffer(raw: Uint8Array, encoding: ContentEncoding): Promise<Uint8Array> {
  switch (encoding) {
    case "zstd":
      return await zstdCompressAsync(raw, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 },
      });
    case "br":
      return await brotliAsync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
        },
      });
    case "gzip":
      return await gzipAsync(raw, { level: 6 });
    case "deflate":
      return await deflateAsync(raw, { level: 6 });
  }
}

/**
 * Decompresses a `Content-Encoding: gzip` request body with a strict upper bound
 * on the decompressed byte count (`maxBytes`) to defend against decompression bombs.
 */
export function decompressRequestBody(
  body: Uint8Array,
  rawHeader: string | undefined,
  maxBytes: number,
): Effect.Effect<Uint8Array, BadRequest | PayloadTooLarge | UnsupportedMediaType> {
  if (!rawHeader) return Effect.succeed(body);
  const encoding = rawHeader.trim().toLowerCase();
  if (!encoding || encoding === "identity") return Effect.succeed(body);
  if (encoding !== "gzip" && encoding !== "x-gzip") {
    return Effect.fail(
      new UnsupportedMediaType({
        code: "unsupported_media_type",
        message: `Unsupported content-encoding: ${encoding}`,
      }),
    );
  }
  if (body.byteLength === 0) return Effect.succeed(body);
  return Effect.tryPromise({
    try: async () => {
      const out = await gunzipAsync(body, { maxOutputLength: maxBytes });
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    },
    catch: (error: unknown) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        return new PayloadTooLarge({
          code: "payload_too_large",
          message: `Decompressed request body exceeds ${maxBytes} bytes`,
        });
      }
      return new BadRequest({
        code: "bad_request",
        message: "Invalid compressed request body",
        details: [] as never,
      });
    },
  });
}

/**
 * Compresses responses (`br`, `gzip`, `deflate`) for cookie-less requests (bearer / public API,
 * including all Patient App traffic). Cookie-authenticated browser requests are intentionally left
 * uncompressed to avoid BREACH side-channel exposure.
 */
export const compressionMiddleware = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const response = yield* httpEffect;
    // Skip HEAD, empty/redirect/not-modified, already-encoded, or cookie-authenticated requests (BREACH).
    if (
      request.method === "HEAD" ||
      request.headers.cookie !== undefined ||
      response.status < 200 ||
      response.status === 204 ||
      response.status === 304 ||
      response.headers["content-encoding"] !== undefined ||
      response.body._tag !== "Uint8Array"
    ) {
      return response;
    }
    const raw = response.body.body;
    if (raw.byteLength < MIN_COMPRESS_BYTES) return response;
    const encoding = negotiateEncoding(request.headers["accept-encoding"]);
    const vary = mergeVary(response.headers.vary, "Accept-Encoding");
    if (!encoding) return HttpServerResponse.setHeader(response, "vary", vary);
    const compressed = yield* Effect.promise(() => compressBuffer(raw, encoding));
    if (compressed.byteLength >= raw.byteLength) {
      return HttpServerResponse.setHeader(response, "vary", vary);
    }
    return HttpServerResponse.setHeaders(
      HttpServerResponse.setBody(response, HttpBody.uint8Array(compressed, response.body.contentType)),
      { "content-encoding": encoding, vary },
    );
  });
