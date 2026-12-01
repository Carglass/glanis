import { canonicalJson, sha256Hex, signCanonical, verifyCanonical } from './crypto.js';
import type { IsoTimestamp, NodeId, OrganizationId, SubjectId } from './identity.js';

export type AuditEventType =
  | 'patient-linked'
  | 'manifest-updated'
  | 'record-signed-off'
  | 'access-requested'
  | 'access-request-declined'
  | 'grant-applied'
  | 'grant-replaced'
  | 'grant-revoked'
  | 'record-delivered'
  | 'record-delivery-rejected'
  | 'record-updated'
  | 'record-accessed'
  | 'access-denied'
  | 'record-sealed'
  | 'record-unsealed'
  | 'record-deleted'
  | 'record-purged'
  | 'medico-legal-access'
  | 'sync-pulled';

export interface AuditActor {
  kind: 'clinician' | 'patient' | 'system';
  id: string;
  name?: string;
}

export interface AuditEvent {
  seq: number;
  id: string;
  timestamp: IsoTimestamp;
  nodeId: NodeId;
  organizationId: OrganizationId;
  patientRef?: SubjectId;
  actor: AuditActor;
  type: AuditEventType;
  details: Record<string, unknown>;
  previousHash: string;
  hash: string;
}

export type UnhashedAuditEvent = Omit<AuditEvent, 'hash'>;

/**
 * ADR-0002 §5: Organization-signed checkpoint of the audit chain head,
 * delivered to the patient's device with each feed batch.
 */
export interface AuditCheckpoint {
  nodeId: NodeId;
  organizationId: OrganizationId;
  seq: number;
  chainHeadHash: string;
  timestamp: IsoTimestamp;
  signingKeyId: string;
  signature: string;
}

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

const CHECKPOINT_TAG = 'glanis:audit-checkpoint:v1';

export function computeAuditEventHash(event: UnhashedAuditEvent): string {
  return sha256Hex(canonicalJson(event));
}

export function createAuditEvent(event: UnhashedAuditEvent): AuditEvent {
  return {
    ...event,
    hash: computeAuditEventHash(event),
  };
}

export function verifyAuditChain(events: readonly AuditEvent[]): {
  valid: boolean;
  brokenAtSeq?: number;
  reason?: string;
} {
  let expectedPrev = GENESIS_AUDIT_HASH;
  let expectedSeq = 1;
  for (const ev of events) {
    if (ev.seq !== expectedSeq) {
      return {
        valid: false,
        brokenAtSeq: ev.seq,
        reason: `Expected seq ${expectedSeq}, got ${ev.seq}`,
      };
    }
    if (ev.previousHash !== expectedPrev) {
      return {
        valid: false,
        brokenAtSeq: ev.seq,
        reason: `previousHash mismatch at seq ${ev.seq}`,
      };
    }
    const { hash, ...unhashed } = ev;
    const recomputed = computeAuditEventHash(unhashed);
    if (hash !== recomputed) {
      return {
        valid: false,
        brokenAtSeq: ev.seq,
        reason: `hash mismatch at seq ${ev.seq}`,
      };
    }
    expectedPrev = hash;
    expectedSeq += 1;
  }
  return { valid: true };
}

export function signAuditCheckpoint(
  unsigned: Omit<AuditCheckpoint, 'signature'>,
  organizationPrivateKeyHex: string,
): AuditCheckpoint {
  return {
    ...unsigned,
    signature: signCanonical(CHECKPOINT_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifyAuditCheckpoint(
  checkpoint: AuditCheckpoint,
  organizationPublicKeyHex: string,
): boolean {
  const { signature, ...unsigned } = checkpoint;
  return verifyCanonical(CHECKPOINT_TAG, unsigned, signature, organizationPublicKeyHex);
}

export function verifyCheckpointAgainstLog(
  checkpoint: AuditCheckpoint,
  events: readonly AuditEvent[],
): boolean {
  if (checkpoint.seq === 0) {
    return checkpoint.chainHeadHash === GENESIS_AUDIT_HASH;
  }
  const target = events.find((e) => e.seq === checkpoint.seq);
  if (!target) return false;
  return target.hash === checkpoint.chainHeadHash;
}
