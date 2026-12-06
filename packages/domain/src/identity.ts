import * as Schema from "effect/Schema";
import { type CryptoShape, isSignedBy, type Signed } from "./crypto";
import { IsoDateTime, OrganizationId, PublicKey, Subject } from "./primitives";

/** Signed by the organization: "subject X at organization O is bound to key K_O" (ADR-0002 §6). */
export const LinkStatement = Schema.Struct({
  type: Schema.Literal("link-statement"),
  organizationId: OrganizationId,
  subject: Subject,
  patientKey: PublicKey,
  issuedAt: IsoDateTime,
});
export type LinkStatement = typeof LinkStatement.Type;

export const BindingParty = Schema.Struct({
  organizationId: OrganizationId,
  subject: Subject,
  patientKey: PublicKey,
});
export type BindingParty = typeof BindingParty.Type;

/**
 * Signed with both K_source and K_target: subject X at the source organization
 * and the patient at the target organization are the same person (ADR-0002 §6).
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
  expected: { organizationId: OrganizationId; subject?: Subject },
): boolean {
  return (
    link.body.organizationId === expected.organizationId &&
    (expected.subject === undefined || link.body.subject === expected.subject) &&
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
