import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Computes a weak RFC 9110 ETag from the canonical JSON response bytes.
 * Weak ETags (`W/"..."`) remain valid across content-coding transforms (`br`/`gzip`/`deflate`).
 */
export function computeEtag(bytes: Uint8Array): string {
  const hash = createHash("sha256").update(bytes).digest("base64url").slice(0, 22);
  return `W/"${hash}"`;
}

/** What a feed ETag names: an audit position, and the organization key that signed its checkpoint. */
export interface FeedCheckpointTag {
  readonly seq: number;
  readonly head: string;
  readonly keyId: string;
}

/** The ETag of a feed read at a signed checkpoint. The patient wallet derives the same tag from the checkpoint it holds. */
export function feedCheckpointEtag({ seq, head, keyId }: FeedCheckpointTag): string {
  return `W/"${seq}:${head}:${keyId}"`;
}

const FEED_ETAG = /^(?:W\/)?"([1-9]\d{0,14}):([A-Za-z0-9_-]{64}):([A-Za-z0-9_-]{64})"$/;

/** Parses one feed ETag. Anything else (`*`, a list, another format) is `undefined` and gets a full read. */
export function parseFeedCheckpointEtag(ifNoneMatch: string | undefined): FeedCheckpointTag | undefined {
  const [, seq, head, keyId] = FEED_ETAG.exec(ifNoneMatch?.trim() ?? "") ?? [];
  return seq && head && keyId ? { seq: Number(seq), head, keyId } : undefined;
}

const stripWeak = (tag: string): string => (tag.startsWith("W/") || tag.startsWith("w/") ? tag.slice(2) : tag);

/** RFC 9110 §13.1.2 weak comparison for `If-None-Match`. */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = stripWeak(etag.trim());
  for (const raw of ifNoneMatch.split(",")) {
    const candidate = raw.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeak(candidate) === target) return true;
  }
  return false;
}

const ORG_KEYS_PATH = /^\/v1\/organizations\/[^/]+\/keys$/;

/**
 * Only non-mutating, non-audited read paths are eligible for generic ETag / 304 responses.
 * Audited clinician reads (`/chart`, `/received/:versionId`) are never eligible.
 * `/v1/feed` handles `If-None-Match` inside `pullFeed` to avoid write locks and signing altogether.
 */
function isConditionalGetEligible(url: string): boolean {
  const path = url.split("?")[0] ?? url;
  return (
    path === "/v1/directory" ||
    ORG_KEYS_PATH.test(path) ||
    path === "/v1/patient-scheduling/overview" ||
    path === "/v1/patient-scheduling/appointments" ||
    path === "/v1/patient-scheduling/slots"
  );
}

/**
 * Emits `ETag` and answers `304 Not Modified` for eligible cookie-less `GET` responses.
 * Runs inside `compressionMiddleware` so ETags hash the uncompressed representation and `304`
 * skips compression completely.
 */
export const etagMiddleware = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | HttpServerRequest.HttpServerRequest> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const response = yield* httpEffect;
    if (
      request.method !== "GET" ||
      request.headers.cookie !== undefined ||
      response.status !== 200 ||
      response.body._tag !== "Uint8Array" ||
      !isConditionalGetEligible(request.url)
    ) {
      return response;
    }
    const etag = response.headers.etag ?? computeEtag(response.body.body);
    if (etagMatches(request.headers["if-none-match"], etag)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { etag, "cache-control": response.headers["cache-control"] ?? "no-store" },
      });
    }
    return response.headers.etag ? response : HttpServerResponse.setHeader(response, "etag", etag);
  });
