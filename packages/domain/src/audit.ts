import { hashCanonical, isSignedBy, type PublicKey, type Signed } from "./crypto";
import type { OrganizationId, Subject } from "./records";

export const AUDIT_EVENT_TYPES = [
  "patient-registered",
  "link-code-issued",
  "patient-linked",
  "record-signed-off",
  "chart-viewed",
  "record-accessed",
  "access-denied",
  "manifest-updated",
  "request-created",
  "request-declined",
  "grant-applied",
  "grant-revoked",
  "grant-expired",
  "grant-replaced",
  "records-delivered",
  "delivery-rejected",
  "record-sealed",
  "record-deleted",
  "record-unsealed",
  "feed-pulled",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

/** Events the patient sees in their app (ADR-0003 §8). Sync pulls stay on the node. */
export const PATIENT_VISIBLE_EVENTS: ReadonlySet<AuditEventType> = new Set(
  AUDIT_EVENT_TYPES.filter((t) => t !== "feed-pulled" && t !== "patient-registered"),
);

export interface AuditActor {
  kind: "clinician" | "patient" | "system";
  id: string;
}

export interface AuditEventInput {
  type: AuditEventType;
  at: string;
  actor: AuditActor;
  subject: Subject | null;
  details: Record<string, unknown>;
}

/** One entry of an organization's append-only, hash-chained audit log (ADR-0002 §5). */
export interface AuditEvent extends AuditEventInput {
  organizationId: OrganizationId;
  seq: number;
  prevHash: string;
  hash: string;
}

export const GENESIS_HASH = "0".repeat(64);

function eventHash(e: Omit<AuditEvent, "hash">): string {
  return hashCanonical(e);
}

export function appendAuditEvent(
  organizationId: OrganizationId,
  previous: Pick<AuditEvent, "seq" | "hash"> | null,
  input: AuditEventInput,
): AuditEvent {
  const unhashed = {
    type: input.type,
    at: input.at,
    actor: input.actor,
    subject: input.subject,
    details: input.details,
    organizationId,
    seq: previous ? previous.seq + 1 : 1,
    prevHash: previous ? previous.hash : GENESIS_HASH,
  };
  return { ...unhashed, hash: eventHash(unhashed) };
}

/** Index of the first event that breaks the chain, or -1 when the whole log verifies. */
export function findChainBreak(events: readonly AuditEvent[]): number {
  let prev: AuditEvent | null = null;
  for (const [i, e] of events.entries()) {
    const { hash, ...rest } = e;
    const expectedSeq = prev ? prev.seq + 1 : 1;
    const expectedPrev = prev ? prev.hash : GENESIS_HASH;
    if (e.seq !== expectedSeq || e.prevHash !== expectedPrev || eventHash(rest) !== hash) return i;
    prev = e;
  }
  return -1;
}

/** Signed by the organization and kept by the patient's device as evidence (ADR-0002 §5). */
export interface AuditCheckpoint {
  type: "audit-checkpoint";
  organizationId: OrganizationId;
  seq: number;
  head: string;
  at: string;
}

/** Does `events` agree with a checkpoint the patient kept, signed by the organization? */
export function matchesCheckpoint(
  events: readonly AuditEvent[],
  checkpoint: Signed<AuditCheckpoint>,
  organizationKey: PublicKey,
): boolean {
  const cp = checkpoint.body;
  if (!isSignedBy(checkpoint, organizationKey)) return false;
  if (events.some((e) => e.organizationId !== cp.organizationId) || findChainBreak(events) !== -1) return false;
  if (cp.seq === 0) return cp.head === GENESIS_HASH;
  return events.find((x) => x.seq === cp.seq)?.hash === cp.head;
}
