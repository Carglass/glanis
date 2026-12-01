import { signCanonical, verifyCanonical } from './crypto.js';
import type { ClinicianId, IsoTimestamp, OrganizationId, SubjectId } from './identity.js';
import type { CategoryId, SensitivityLabel } from './taxonomy.js';

export type RequestId = string;
export type GrantId = string;

export const PURPOSE_CODES = [
  'treatment',
  'medication-review',
  'specialist-referral',
  'continuity-of-care',
  'second-opinion',
  'other',
] as const;

export type AccessRequestPurposeCode = (typeof PURPOSE_CODES)[number];

export interface AccessPurpose {
  code: AccessRequestPurposeCode;
  text: string;
}

/**
 * ADR-0003 §3: Discovery manifest published by the patient app to a linked org.
 * Lists only categories held from other orgs — no content, counts, or dates.
 */
export interface DiscoveryManifest {
  organizationId: OrganizationId;
  patientRef: SubjectId;
  categories: CategoryId[];
  taxonomyVersion: string;
  updatedAt: IsoTimestamp;
  patientSignature: string;
}

export type UnsignedDiscoveryManifest = Omit<DiscoveryManifest, 'patientSignature'>;

/**
 * ADR-0003 §4: Clinician access request (targeted categories or open request).
 */
export interface AccessRequest {
  id: RequestId;
  organizationId: OrganizationId;
  patientRef: SubjectId;
  clinicianId: ClinicianId;
  clinicianName: string;
  clinicianRole: string;
  kind: 'targeted' | 'open';
  categories: CategoryId[];
  requestedSensitive: SensitivityLabel[];
  purpose: AccessPurpose;
  requestedDurationDays: number;
  createdAt: IsoTimestamp;
  status: 'pending' | 'approved' | 'partially-approved' | 'declined';
  decisionGrantId?: GrantId;
  decidedAt?: IsoTimestamp;
}

export interface GrantGrantee {
  organizationId: OrganizationId;
  clinicianId?: ClinicianId;
}

/**
 * ADR-0003 §5: Immutable patient-signed consent grant.
 */
export interface Grant {
  id: GrantId;
  patientRef: SubjectId;
  grantee: GrantGrantee;
  categories: CategoryId[];
  taxonomyVersion: string;
  includeSensitive: SensitivityLabel[];
  purpose: AccessPurpose;
  issuedAt: IsoTimestamp;
  expiresAt: IsoTimestamp;
  replaces?: GrantId;
  sourceRequestId?: RequestId;
  patientSignature: string;
}

export type UnsignedGrant = Omit<Grant, 'patientSignature'>;

/**
 * ADR-0003 §5: Separate patient-signed revocation object.
 */
export interface Revocation {
  grantId: GrantId;
  patientRef: SubjectId;
  issuedAt: IsoTimestamp;
  patientSignature: string;
}

export type UnsignedRevocation = Omit<Revocation, 'patientSignature'>;

export interface RequestDecline {
  requestId: RequestId;
  organizationId: OrganizationId;
  patientRef: SubjectId;
  issuedAt: IsoTimestamp;
  patientSignature: string;
}

export type UnsignedRequestDecline = Omit<RequestDecline, 'patientSignature'>;

const MANIFEST_TAG = 'glanis:discovery-manifest:v1';
const GRANT_TAG = 'glanis:grant:v1';
const REVOCATION_TAG = 'glanis:revocation:v1';
const DECLINE_TAG = 'glanis:request-decline:v1';

export function signDiscoveryManifest(
  unsigned: UnsignedDiscoveryManifest,
  patientPrivateKeyHex: string,
): DiscoveryManifest {
  return {
    ...unsigned,
    patientSignature: signCanonical(MANIFEST_TAG, unsigned, patientPrivateKeyHex),
  };
}

export function verifyDiscoveryManifest(
  manifest: DiscoveryManifest,
  patientPublicKeyHex: string,
): boolean {
  const { patientSignature, ...unsigned } = manifest;
  return verifyCanonical(MANIFEST_TAG, unsigned, patientSignature, patientPublicKeyHex);
}

export function signGrant(unsigned: UnsignedGrant, patientPrivateKeyHex: string): Grant {
  return {
    ...unsigned,
    patientSignature: signCanonical(GRANT_TAG, unsigned, patientPrivateKeyHex),
  };
}

export function verifyGrant(grant: Grant, patientPublicKeyHex: string): boolean {
  const { patientSignature, ...unsigned } = grant;
  return verifyCanonical(GRANT_TAG, unsigned, patientSignature, patientPublicKeyHex);
}

export function signRevocation(
  unsigned: UnsignedRevocation,
  patientPrivateKeyHex: string,
): Revocation {
  return {
    ...unsigned,
    patientSignature: signCanonical(REVOCATION_TAG, unsigned, patientPrivateKeyHex),
  };
}

export function verifyRevocation(
  revocation: Revocation,
  patientPublicKeyHex: string,
): boolean {
  const { patientSignature, ...unsigned } = revocation;
  return verifyCanonical(REVOCATION_TAG, unsigned, patientSignature, patientPublicKeyHex);
}

export function signRequestDecline(
  unsigned: UnsignedRequestDecline,
  patientPrivateKeyHex: string,
): RequestDecline {
  return {
    ...unsigned,
    patientSignature: signCanonical(DECLINE_TAG, unsigned, patientPrivateKeyHex),
  };
}

export function verifyRequestDecline(
  decline: RequestDecline,
  patientPublicKeyHex: string,
): boolean {
  const { patientSignature, ...unsigned } = decline;
  return verifyCanonical(DECLINE_TAG, unsigned, patientSignature, patientPublicKeyHex);
}
