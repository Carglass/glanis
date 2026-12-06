import * as Schema from "effect/Schema";

/**
 * The node's error responses (ADR-0008 §4). Each is a tagged error at one HTTP status, so the
 * OpenAPI document, the server and the generated client agree on every refusal the node makes:
 *
 * ```json
 * { "_tag": "NotFound", "code": "not_found", "message": "Patient not found" }
 * ```
 *
 * `code` refines `_tag` where one status has several meanings (an unknown record and an expired
 * link code are both 404s). `details` is optional structured context, such as schema issues.
 */
const fields = <const Code extends string>(...codes: readonly [Code, ...Code[]]) => ({
  code: Schema.Literals(codes),
  message: Schema.String,
  details: Schema.optionalKey(Schema.Json),
});

/** The request is not I-JSON or does not match the contract (ADR-0009 §4). */
export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", fields("bad_request"), {
  httpApiStatus: 400,
}) {}

/** No credential, or one the node does not know. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", fields("unauthorized"), {
  httpApiStatus: 401,
}) {}

/** The caller is known but may not do this. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", fields("forbidden"), {
  httpApiStatus: 403,
}) {}

/** Nothing the caller may see exists here, or the link code is invalid or expired. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", fields("not_found", "invalid_link_code"), {
  httpApiStatus: 404,
}) {}

/** The request conflicts with the current state, such as an already-linked patient. */
export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", fields("conflict"), {
  httpApiStatus: 409,
}) {}

/** The request body exceeds the endpoint's limit. */
export class PayloadTooLarge extends Schema.TaggedError<PayloadTooLarge>()(
  "PayloadTooLarge",
  fields("payload_too_large"),
  { httpApiStatus: 413 },
) {}

/** The request's `Content-Type` is not `application/json`. */
export class UnsupportedMediaType extends Schema.TaggedError<UnsupportedMediaType>()(
  "UnsupportedMediaType",
  fields("unsupported_media_type"),
  { httpApiStatus: 415 },
) {}

/** Well-formed but refused: a bad signature, a widened grant, an unknown taxonomy version. */
export class Invalid extends Schema.TaggedError<Invalid>()("Invalid", fields("invalid"), {
  httpApiStatus: 422,
}) {}

/** Every error a handler may answer with, besides the authentication and request-shape errors. */
export const DomainErrors = [Forbidden, NotFound, Conflict, Invalid] as const;

export type ContractError =
  | BadRequest
  | Unauthorized
  | Forbidden
  | NotFound
  | Conflict
  | PayloadTooLarge
  | UnsupportedMediaType
  | Invalid;

const STATUS: Readonly<Record<ContractError["_tag"], number>> = {
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  PayloadTooLarge: 413,
  UnsupportedMediaType: 415,
  Invalid: 422,
};

/** The HTTP status a contract error is sent with. */
export const statusOf = (error: ContractError): number => STATUS[error._tag];

export const isContractError = (u: unknown): u is ContractError =>
  u instanceof BadRequest ||
  u instanceof Unauthorized ||
  u instanceof Forbidden ||
  u instanceof NotFound ||
  u instanceof Conflict ||
  u instanceof PayloadTooLarge ||
  u instanceof UnsupportedMediaType ||
  u instanceof Invalid;
