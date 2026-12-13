import * as Schema from "effect/Schema";
import { isBase64url } from "./encoding";

/**
 * Branded identifiers and encoded values shared by every domain schema.
 * Brands keep, for example, a `RecordId` from being passed where a
 * `VersionId` is expected; they exist only at compile time.
 */

/** Canonical base64url of exactly `chars` characters: no padding, no non-zero trailing bits. */
const base64url = (chars: number) =>
  Schema.String.check(
    Schema.makeFilter((s: string) => (s.length === chars && isBase64url(s)) || `expected base64url (${chars})`, {
      toJsonSchema: () => ({ minLength: chars, maxLength: chars, pattern: "^[A-Za-z0-9_-]*$" }),
    }),
  );

/** An opaque identifier: 1–200 characters. */
export const Identifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const OrganizationId = Identifier.pipe(Schema.brand("OrganizationId"));
export type OrganizationId = typeof OrganizationId.Type;
export const ClinicianId = Identifier.pipe(Schema.brand("ClinicianId"));
export type ClinicianId = typeof ClinicianId.Type;
export const NodeId = Identifier.pipe(Schema.brand("NodeId"));
export type NodeId = typeof NodeId.Type;
/** An organization's pseudonymous identifier for a patient. */
export const Subject = Identifier.pipe(Schema.brand("Subject"));
export type Subject = typeof Subject.Type;
export const RecordId = Identifier.pipe(Schema.brand("RecordId"));
export type RecordId = typeof RecordId.Type;
export const VersionId = Identifier.pipe(Schema.brand("VersionId"));
export type VersionId = typeof VersionId.Type;
export const GrantId = Identifier.pipe(Schema.brand("GrantId"));
export type GrantId = typeof GrantId.Type;
export const RequestId = Identifier.pipe(Schema.brand("RequestId"));
export type RequestId = typeof RequestId.Type;
export const RestrictionId = Identifier.pipe(Schema.brand("RestrictionId"));
export type RestrictionId = typeof RestrictionId.Type;

const RFC_3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Real-world UTC offsets run from -12:00 to +14:00; PostgreSQL refuses some larger ones. */
const MAX_OFFSET_HOURS = 14;
const MAX_OFFSET_MINUTES = MAX_OFFSET_HOURS * 60;

/** OpenAPI / JSON Schema pattern derived from `MAX_OFFSET_HOURS` so the contract advertises the exact bound. */
const OFFSET_HOURS_BELOW_MAX = Array.from({ length: MAX_OFFSET_HOURS }, (_, h) => String(h).padStart(2, "0")).join("|");
const MAX_OFFSET_HOUR_STR = String(MAX_OFFSET_HOURS).padStart(2, "0");
export const ISO_DATE_TIME_PATTERN = `^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-](?:(?:${OFFSET_HOURS_BELOW_MAX}):[0-5]\\d|${MAX_OFFSET_HOUR_STR}:00))$`;

/**
 * A proleptic Gregorian calendar date that exists: years 0001–9999 (PostgreSQL has no year 0),
 * months 1–12, and a day the month really has. `Date.parse` alone rolls "2026-02-30" over to March.
 */
function isCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0); // the last day of `month`
  return day <= date.getUTCDate();
}

/**
 * An RFC 3339 date-time that names a real instant, with an offset no further than ±14:00 from UTC.
 * RFC 3339's grammar allows offsets up to ±23:59, which no zone uses and PostgreSQL may refuse.
 */
export function isIsoDateTime(text: string): boolean {
  const m = RFC_3339.exec(text);
  if (!m) return false;
  // A "Z" offset leaves the last two groups unmatched: they count as 0.
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = m.slice(1).map((g) => Number(g ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return (
    isCalendarDate(year, month, day) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetMinute <= 59 &&
    offsetHour * 60 + offsetMinute <= MAX_OFFSET_MINUTES
  );
}

/** A calendar date, `YYYY-MM-DD` (RFC 3339 `full-date`), that exists. */
export function isIsoDate(text: string): boolean {
  const m = CALENDAR_DATE.exec(text);
  if (!m) return false;
  const [year, month, day] = m.slice(1).map(Number) as [number, number, number];
  return isCalendarDate(year, month, day);
}

/** RFC 3339 date-time with an explicit offset, as produced by `Date.prototype.toISOString`. */
export const IsoDateTime = Schema.String.check(
  Schema.makeFilter((s: string) => isIsoDateTime(s) || "expected an RFC 3339 date-time", {
    toJsonSchema: () => ({ format: "date-time", pattern: ISO_DATE_TIME_PATTERN }),
  }),
);

/** RFC 3339 `full-date`, such as a birth date. */
export const IsoDate = Schema.String.check(
  Schema.makeFilter((s: string) => isIsoDate(s) || "expected an RFC 3339 full-date (YYYY-MM-DD)", {
    toJsonSchema: () => ({ format: "date" }),
  }),
);

/** A clinical date as entered: an RFC 3339 `full-date`, or a date-time when the time matters. */
export const ClinicalDate = Schema.String.check(
  Schema.makeFilter(
    (s: string) => isIsoDate(s) || isIsoDateTime(s) || "expected a date (YYYY-MM-DD) or an RFC 3339 date-time",
    { toJsonSchema: () => ({ pattern: `^\\d{4}-\\d{2}-\\d{2}$|${ISO_DATE_TIME_PATTERN}` }) },
  ),
);

/** Raw FIPS 204 ML-DSA-87 public key (2592 bytes), base64url. */
export const PublicKey = base64url(3456).pipe(Schema.brand("PublicKey"));
export type PublicKey = typeof PublicKey.Type;
/** `base64url(SHA-384("glanis/keyid/v1" ‖ 0 ‖ alg ‖ 0 ‖ publicKey))`. */
export const KeyId = base64url(64).pipe(Schema.brand("KeyId"));
export type KeyId = typeof KeyId.Type;
/** A SHA-384 digest (48 bytes), base64url: content hashes and audit-chain hashes. */
export const Digest = base64url(64).pipe(Schema.brand("Digest"));
export type Digest = typeof Digest.Type;
/** A 32-byte FIPS 204 ML-DSA-87 seed ξ, base64url. A secret: never on the wire. */
export const SigningSeed = base64url(43).pipe(Schema.brand("SigningSeed"));
export type SigningSeed = typeof SigningSeed.Type;
/** A 4627-byte ML-DSA-87 signature, base64url. */
export const SignatureValue = base64url(6170);
