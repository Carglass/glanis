import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical";
import { type CryptoShape, isSignedBy, type Signed } from "./crypto";
import { IsoDateTime, KeyId, OrganizationId, PublicKey, Subject } from "./primitives";

/** Signed by the organization: "subject X at organization O is bound to key K_O". */
export const LinkStatement = Schema.Struct({
  type: Schema.Literal("link-statement"),
  organizationId: OrganizationId,
  subject: Subject,
  patientKey: PublicKey,
  issuedAt: IsoDateTime,
});
export type LinkStatement = typeof LinkStatement.Type;

/**
 * Dual-signed organization key rotation statement: signed by both the
 * outgoing active key and the incoming successor key to prove possession and chain trust.
 */
export const OrgKeyRotation = Schema.Struct({
  type: Schema.Literal("org-key-rotation"),
  organizationId: OrganizationId,
  newKeyId: KeyId,
  newPublicKey: PublicKey,
  validFrom: IsoDateTime,
});
export type OrgKeyRotation = typeof OrgKeyRotation.Type;

export function verifyOrgKeyRotation(
  crypto: CryptoShape,
  rotation: Signed<OrgKeyRotation>,
  oldPublicKey: PublicKey,
): boolean {
  try {
    if (crypto.keyIdOf(rotation.body.newPublicKey) !== rotation.body.newKeyId) return false;
  } catch {
    return false;
  }
  return isSignedBy(crypto, rotation, oldPublicKey) && isSignedBy(crypto, rotation, rotation.body.newPublicKey);
}

/** Key status as the organization's directory reports it. */
export const OrgKeyStatus = Schema.Literals(["active", "retired", "revoked"]);
export type OrgKeyStatus = typeof OrgKeyStatus.Type;

export interface ChainedOrgKey {
  readonly keyId: KeyId;
  readonly publicKey: PublicKey;
  readonly status: OrgKeyStatus;
  /** The rotation statement that introduced this key; `null` for the pinned key. */
  readonly rotation: Signed<OrgKeyRotation> | null;
}

export class OrgKeyChainError extends Data.TaggedError("OrgKeyChainError")<{
  readonly reason: "fork" | "wrong-organization";
  readonly message: string;
}> {
  constructor(reason: "fork" | "wrong-organization", message: string) {
    super({ reason, message });
  }
}

/**
 * Follows an organization's key-rotation chain from the key the patient pinned at link time.
 * A successor is accepted only through a rotation statement signed by
 * the current chain key and by the successor itself; a key never reached that way is never trusted.
 *
 * - The last key reached is the active one; every earlier one is retired (still valid to verify).
 * - A key the directory reports as revoked is revoked, and the chain is not followed past it:
 *   a stolen key could sign a rotation, so trust after a compromise needs a re-link whose code names the
 *   new key (`relinkCodeNamesKey`).
 * - Two different successors of one key (a fork) fail closed.
 *
 * Revocation is unsigned on purpose: it only ever removes trust.
 */
export function followOrgKeyChain(
  crypto: CryptoShape,
  organizationId: OrganizationId,
  pinned: PublicKey,
  rotations: readonly Signed<OrgKeyRotation>[],
  revokedKeyIds: ReadonlySet<string> = new Set(),
): ChainedOrgKey[] {
  const chain: { keyId: KeyId; publicKey: PublicKey; rotation: Signed<OrgKeyRotation> | null }[] = [
    { keyId: crypto.keyIdOf(pinned), publicKey: pinned, rotation: null },
  ];
  const seen = new Set<string>([chain[0]?.keyId as string]);
  while (true) {
    const current = chain.at(-1) as (typeof chain)[number];
    if (revokedKeyIds.has(current.keyId)) break;
    const successors = new Map<string, Signed<OrgKeyRotation>>();
    for (const r of rotations) {
      if (r.body.organizationId !== organizationId) continue;
      if (r.body.newKeyId === current.keyId) continue;
      if (!verifyOrgKeyRotation(crypto, r, current.publicKey)) continue;
      if (seen.has(r.body.newKeyId)) {
        throw new OrgKeyChainError(
          "fork",
          `Key ${current.keyId} of ${organizationId} signed a return rotation to already-seen key ${r.body.newKeyId}`,
        );
      }
      successors.set(r.body.newKeyId, r);
    }
    if (successors.size === 0) break;
    if (successors.size > 1) {
      throw new OrgKeyChainError("fork", `Key ${current.keyId} of ${organizationId} has more than one successor`);
    }
    const [next] = [...successors.values()] as [Signed<OrgKeyRotation>];
    seen.add(next.body.newKeyId);
    chain.push({ keyId: next.body.newKeyId, publicKey: next.body.newPublicKey, rotation: next });
  }
  return chain.map((k, i) => ({
    ...k,
    status: revokedKeyIds.has(k.keyId) ? "revoked" : i === chain.length - 1 ? "active" : "retired",
  }));
}

/** Keys that may verify an organization's signatures: active and retired, never revoked. */
export function trustedOrgKeys(chain: readonly ChainedOrgKey[]): PublicKey[] {
  return chain.filter((k) => k.status !== "revoked").map((k) => k.publicKey);
}

/** Symbols of one-time codes, without the ones people misread (I, L, O, 0, 1). */
export const ONE_TIME_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const KEY_FINGERPRINT_LENGTH = 10;

/**
 * A re-link code: a one-time secret, then a fingerprint of the organization's current key. The patient
 * receives the code in person, so it authenticates a key that no trusted rotation introduces.
 *
 * The fingerprint also covers the secret: nobody can search for a colliding key before the code is used,
 * which is what makes 10 symbols (48 bits) enough.
 */
export function relinkCodeFor(
  crypto: CryptoShape,
  secret: string,
  organizationId: OrganizationId,
  organizationKey: PublicKey,
): string {
  const hash = crypto.hash(canonicalBytes({ type: "glanis/v2/relink-code", secret, organizationId, organizationKey }));
  const fingerprint = [...hash.slice(0, KEY_FINGERPRINT_LENGTH)].map(
    (b) => ONE_TIME_CODE_ALPHABET[b % ONE_TIME_CODE_ALPHABET.length],
  );
  return secret + fingerprint.join("");
}

/** Whether a re-link code was issued for this organization while `organizationKey` was its current key. */
export function relinkCodeNamesKey(
  crypto: CryptoShape,
  code: string,
  organizationId: OrganizationId,
  organizationKey: PublicKey,
): boolean {
  const secret = code.slice(0, -KEY_FINGERPRINT_LENGTH);
  return secret.length > 0 && relinkCodeFor(crypto, secret, organizationId, organizationKey) === code;
}

/**
 * Transfers a patient's authority at an organization to a fresh key K'_O after device loss.
 * Always signed by `newPublicKey` (proof of possession); may also carry a
 * historical signature by the old key restored from a backup, which is evidence only.
 */
export const PatientKeyRotation = Schema.Struct({
  type: Schema.Literal("patient-key-rotation"),
  organizationId: OrganizationId,
  subject: Subject,
  linkGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  oldKeyId: KeyId,
  newPublicKey: PublicKey,
  issuedAt: IsoDateTime,
});
export type PatientKeyRotation = typeof PatientKeyRotation.Type;

export function verifyPatientKeyRotation(crypto: CryptoShape, rotation: Signed<PatientKeyRotation>): boolean {
  return isSignedBy(crypto, rotation, rotation.body.newPublicKey);
}

/**
 * Remote kill: revokes the device credentials of one link generation at once. It only
 * ever removes authority, so a key restored from a backup may sign it before any new device is set up.
 */
export const DeviceRevocation = Schema.Struct({
  type: Schema.Literal("device-revocation"),
  organizationId: OrganizationId,
  subject: Subject,
  linkGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  issuedAt: IsoDateTime,
});
export type DeviceRevocation = typeof DeviceRevocation.Type;

export const BindingParty = Schema.Struct({
  organizationId: OrganizationId,
  subject: Subject,
  patientKey: PublicKey,
});
export type BindingParty = typeof BindingParty.Type;

/**
 * Signed with both K_source and K_target: subject X at the source organization
 * and the patient at the target organization are the same person.
 */
export const DeliveryBinding = Schema.Struct({
  type: Schema.Literal("delivery-binding"),
  source: BindingParty,
  target: BindingParty,
  issuedAt: IsoDateTime,
});
export type DeliveryBinding = typeof DeliveryBinding.Type;

export function verifyLinkStatement(
  crypto: CryptoShape,
  link: Signed<LinkStatement>,
  organizationKey: PublicKey | undefined,
  expected: { organizationId: OrganizationId; subject: Subject },
): boolean {
  return (
    link.body.organizationId === expected.organizationId &&
    link.body.subject === expected.subject &&
    isSignedBy(crypto, link, organizationKey)
  );
}

function sameParty(a: BindingParty, b: BindingParty): boolean {
  return a.organizationId === b.organizationId && a.subject === b.subject && a.patientKey === b.patientKey;
}

export function verifyDeliveryBinding(
  crypto: CryptoShape,
  binding: Signed<DeliveryBinding>,
  source: BindingParty,
  target: BindingParty,
): boolean {
  return (
    sameParty(binding.body.source, source) &&
    sameParty(binding.body.target, target) &&
    isSignedBy(crypto, binding, source.patientKey) &&
    isSignedBy(crypto, binding, target.patientKey)
  );
}
