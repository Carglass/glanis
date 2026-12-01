import { signCanonical, verifyCanonical } from './crypto.js';

export type NodeId = string;
export type OrganizationId = string;
export type ClinicianId = string;
export type SubjectId = string;
export type IsoTimestamp = string;

export interface Clinician {
  id: ClinicianId;
  organizationId: OrganizationId;
  name: string;
  role: string;
}

/**
 * ADR-0003 §1: Organization is a first-class domain type with a defined care team.
 */
export interface Organization {
  id: OrganizationId;
  nodeId: NodeId;
  name: string;
  signingKeyId: string;
  publicKeyHex: string;
  careTeam: Clinician[];
}

/**
 * ADR-0002 §6: Organization signs a link statement binding its pseudonymous subject
 * to the patient's org-specific public key (K_O).
 */
export interface LinkStatement {
  organizationId: OrganizationId;
  subject: SubjectId;
  patientPublicKeyHex: string;
  issuedAt: IsoTimestamp;
  signingKeyId: string;
  organizationSignature: string;
}

export type UnsignedLinkStatement = Omit<LinkStatement, 'organizationSignature'>;

/**
 * ADR-0002 §6: Dual-signed delivery binding proving that sourceSubject at sourceOrg
 * and targetSubject at targetOrg are the same patient. Signed by both K_A and K_B.
 */
export interface DeliveryBinding {
  sourceOrganizationId: OrganizationId;
  sourceSubject: SubjectId;
  sourcePatientPublicKeyHex: string;
  targetOrganizationId: OrganizationId;
  targetSubject: SubjectId;
  targetPatientPublicKeyHex: string;
  issuedAt: IsoTimestamp;
  sourceSignature: string;
  targetSignature: string;
}

export type UnsignedDeliveryBinding = Omit<DeliveryBinding, 'sourceSignature' | 'targetSignature'>;

const LINK_STATEMENT_TAG = 'glanis:link-statement:v1';
const DELIVERY_BINDING_TAG = 'glanis:delivery-binding:v1';

export function signLinkStatement(
  unsigned: UnsignedLinkStatement,
  organizationPrivateKeyHex: string,
): LinkStatement {
  return {
    ...unsigned,
    organizationSignature: signCanonical(LINK_STATEMENT_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifyLinkStatement(
  statement: LinkStatement,
  organizationPublicKeyHex: string,
  expectedSigningKeyId?: string,
): boolean {
  if (expectedSigningKeyId && statement.signingKeyId !== expectedSigningKeyId) {
    return false;
  }
  const { organizationSignature, ...unsigned } = statement;
  return verifyCanonical(LINK_STATEMENT_TAG, unsigned, organizationSignature, organizationPublicKeyHex);
}

export function signDeliveryBinding(
  unsigned: UnsignedDeliveryBinding,
  sourcePatientPrivateKeyHex: string,
  targetPatientPrivateKeyHex: string,
): DeliveryBinding {
  return {
    ...unsigned,
    sourceSignature: signCanonical(DELIVERY_BINDING_TAG, unsigned, sourcePatientPrivateKeyHex),
    targetSignature: signCanonical(DELIVERY_BINDING_TAG, unsigned, targetPatientPrivateKeyHex),
  };
}

export function verifyDeliveryBinding(binding: DeliveryBinding): boolean {
  const { sourceSignature, targetSignature, ...unsigned } = binding;
  const sourceValid = verifyCanonical(
    DELIVERY_BINDING_TAG,
    unsigned,
    sourceSignature,
    binding.sourcePatientPublicKeyHex,
  );
  if (!sourceValid) return false;
  return verifyCanonical(
    DELIVERY_BINDING_TAG,
    unsigned,
    targetSignature,
    binding.targetPatientPublicKeyHex,
  );
}
