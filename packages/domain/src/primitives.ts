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
    Schema.makeFilter((s: string) => (s.length === chars && isBase64url(s)) || `expected base64url (${chars})`),
  );

/** An opaque identifier: 1–200 characters. */
export const Identifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const OrganizationId = Identifier.pipe(Schema.brand("OrganizationId"));
export type OrganizationId = typeof OrganizationId.Type;
export const ClinicianId = Identifier.pipe(Schema.brand("ClinicianId"));
export type ClinicianId = typeof ClinicianId.Type;
export const NodeId = Identifier.pipe(Schema.brand("NodeId"));
export type NodeId = typeof NodeId.Type;
/** An organization's pseudonymous identifier for a patient (ADR-0002 §6). */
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

const RFC_3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * An RFC 3339 date-time that names a real instant. `Date.parse` alone is not
 * enough: it rolls "2026-02-30" over to March and accepts 24:00.
 */
export function isIsoDateTime(text: string): boolean {
  const m = RFC_3339.exec(text);
  if (!m) return false;
  // A "Z" offset leaves the last two groups unmatched: they count as 0.
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = m.slice(1).map((g) => Number(g ?? 0));
  const date = new Date(0);
  date.setUTCFullYear(year as number, month as number, 0); // the last day of `month`
  return (
    (month as number) >= 1 &&
    (month as number) <= 12 &&
    (day as number) >= 1 &&
    (day as number) <= date.getUTCDate() &&
    (hour as number) <= 23 &&
    (minute as number) <= 59 &&
    (second as number) <= 59 &&
    (offsetHour as number) <= 23 &&
    (offsetMinute as number) <= 59
  );
}

/** RFC 3339 date-time with an explicit offset, as produced by `Date.prototype.toISOString`. */
export const IsoDateTime = Schema.String.check(
  Schema.makeFilter((s: string) => isIsoDateTime(s) || "expected an RFC 3339 date-time"),
);

/** Raw FIPS 204 ML-DSA-87 public key (2592 bytes), base64url (ADR-0009 §2). */
export const PublicKey = base64url(3456).pipe(Schema.brand("PublicKey"));
export type PublicKey = typeof PublicKey.Type;
/** `base64url(SHA-384("glanis/keyid/v1" ‖ 0 ‖ alg ‖ 0 ‖ publicKey))` (ADR-0009 §3). */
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
