import {
  BadRequest,
  DEFAULT_BODY_LIMIT,
  DELIVERY_BODY_LIMIT,
  DOCUMENTATION_BODY_LIMIT,
  PayloadTooLarge,
  RequestGate,
  UnsupportedMediaType,
} from "@glanis/api-contract";
import { CanonicalizationError, parseJson } from "@glanis/domain";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Stream from "effect/Stream";
import { decompressRequestBody } from "./compression";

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
export const RequestGateLive = Layer.succeed(RequestGate, (httpEffect, { endpoint }) =>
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
