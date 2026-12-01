import { isSignedBy, type PublicKey, type Signed } from "./crypto";
import type { OrganizationId, Subject } from "./records";

/** Signed by the organization: "subject X at organization O is bound to key K_O" (ADR-0002 §6). */
export interface LinkStatement {
  type: "link-statement";
  organizationId: OrganizationId;
  subject: Subject;
  patientKey: PublicKey;
  issuedAt: string;
}

export interface BindingParty {
  organizationId: OrganizationId;
  subject: Subject;
  patientKey: PublicKey;
}

/**
 * Signed with both K_source and K_target: subject X at the source organization
 * and the patient at the target organization are the same person (ADR-0002 §6).
 */
export interface DeliveryBinding {
  type: "delivery-binding";
  source: BindingParty;
  target: BindingParty;
  issuedAt: string;
}

export function verifyLinkStatement(
  link: Signed<LinkStatement>,
  organizationKey: PublicKey | undefined,
  expected: { organizationId: OrganizationId; subject?: Subject },
): boolean {
  return (
    link.body.organizationId === expected.organizationId &&
    (expected.subject === undefined || link.body.subject === expected.subject) &&
    isSignedBy(link, organizationKey)
  );
}

function sameParty(a: BindingParty, b: BindingParty): boolean {
  return a.organizationId === b.organizationId && a.subject === b.subject && a.patientKey === b.patientKey;
}

export function verifyDeliveryBinding(
  binding: Signed<DeliveryBinding>,
  source: BindingParty,
  target: BindingParty,
): boolean {
  return (
    sameParty(binding.body.source, source) &&
    sameParty(binding.body.target, target) &&
    isSignedBy(binding, source.patientKey) &&
    isSignedBy(binding, target.patientKey)
  );
}
