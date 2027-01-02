import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical";
import { type CryptoShape, digest, isSignedBy, type Signed } from "./crypto";
import { base64urlEncode, bytesEqual } from "./encoding";
import { Digest, IsoDateTime, OrganizationId, type PublicKey, Subject } from "./primitives";

export const AUDIT_EVENT_TYPES = [
  "clinician-signed-in",
  "clinician-session-revoked",
  "patient-registered",
  "patient-updated",
  "staff-updated",
  "audit-exported",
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
  "record-status-received",
  "delivery-rejected",
  "record-sealed",
  "record-deleted",
  "record-unsealed",
  "feed-pulled",
  "org-key-rotated",
  "org-key-revoked",
  "org-key-replaced",
  "relink-code-issued",
  "patient-key-rotated",
  "device-revoked",
  // Clinic day & encounters.
  "encounter-opened",
  "encounter-roomed",
  "encounter-documentation-reset",
  "encounter-signed",
  "encounter-cancelled",
  "encounter-addendum-added",
  "record-corrected",
  "record-correction-reason",
  "record-retracted",
  "note-template-updated",
  "clinical-settings-updated",
  "result-released",
  "result-hold-set",
  "result-hold-lifted",
  // External reports.
  "report-source-added",
  "report-source-revoked",
  "report-filed",
  "report-held",
  "held-report-viewed",
  "report-resolved",
  "result-acknowledged",
  "follow-up-opened",
  "follow-up-closed",
  "patient-contact-recorded",
  // Laboratory orders.
  "lab-order-placed",
  "lab-order-cancelled",
  "lab-order-sent",
  "lab-order-answered",
  "lab-orders-flagged",
  "lab-requisition-issued",
  "lab-order-reconciled",
] as const;
export const AuditEventType = Schema.Literals(AUDIT_EVENT_TYPES);
export type AuditEventType = typeof AuditEventType.Type;

/** Events the patient sees in their app. Sync pulls and org admin events stay on the node. */
export const PATIENT_VISIBLE_EVENTS: ReadonlySet<AuditEventType> = new Set(
  AUDIT_EVENT_TYPES.filter(
    (t) =>
      t !== "clinician-signed-in" &&
      t !== "clinician-session-revoked" &&
      t !== "feed-pulled" &&
      t !== "staff-updated" &&
      t !== "audit-exported" &&
      t !== "record-correction-reason" &&
      t !== "patient-registered" &&
      t !== "org-key-rotated" &&
      t !== "org-key-revoked" &&
      t !== "org-key-replaced" &&
      t !== "note-template-updated" &&
      t !== "clinical-settings-updated" &&
      // Its reason may be that knowing would harm the patient. `result-released` tells them once it ends.
      t !== "result-hold-set" &&
      t !== "result-hold-lifted" &&
      t !== "report-source-added" &&
      t !== "report-source-revoked" &&
      t !== "report-held" &&
      t !== "held-report-viewed" &&
      t !== "report-resolved" &&
      // The clinic's own work. What comes of it for the patient is the signed note.
      t !== "follow-up-opened" &&
      t !== "follow-up-closed" &&
      t !== "patient-contact-recorded" &&
      t !== "lab-order-answered" &&
      t !== "lab-orders-flagged" &&
      t !== "lab-order-reconciled",
  ),
);

export const AuditActor = Schema.Struct({
  kind: Schema.Literals(["clinician", "patient", "system"]),
  id: Schema.String,
});
export type AuditActor = typeof AuditActor.Type;

export const AuditEventInput = Schema.Struct({
  type: AuditEventType,
  at: IsoDateTime,
  actor: AuditActor,
  subject: Schema.NullOr(Subject),
  details: Schema.Record(Schema.String, Schema.Unknown),
});
export type AuditEventInput = typeof AuditEventInput.Type;

/** One entry of an organization's append-only, hash-chained audit log. */
export const AuditEvent = Schema.Struct({
  ...AuditEventInput.fields,
  organizationId: OrganizationId,
  seq: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  prevHash: Digest,
  hash: Digest,
});
export type AuditEvent = typeof AuditEvent.Type;

/** The `prevHash` of an organization's first event: 48 zero bytes. */
export const GENESIS_HASH = "A".repeat(64) as Digest;

export function auditEventPreimage(e: Omit<AuditEvent, "hash">): Uint8Array {
  return canonicalBytes(e);
}

function eventHash(crypto: CryptoShape, e: Omit<AuditEvent, "hash">): Digest {
  return digest(crypto, auditEventPreimage(e));
}

export function appendAuditEvent(
  crypto: CryptoShape,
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
  return { ...unhashed, hash: eventHash(crypto, unhashed) };
}

/** Index of the first event that breaks the chain, or -1 when the whole log verifies. */
export function findChainBreak(crypto: CryptoShape, events: readonly AuditEvent[]): number {
  let prev: AuditEvent | null = null;
  for (const [i, e] of events.entries()) {
    const { hash, ...rest } = e;
    const expectedSeq = prev ? prev.seq + 1 : 1;
    const expectedPrev = prev ? prev.hash : GENESIS_HASH;
    if (e.seq !== expectedSeq || e.prevHash !== expectedPrev) return i;
    try {
      if (eventHash(crypto, rest) !== hash) return i;
    } catch {
      return i;
    }
    prev = e;
  }
  return -1;
}

export interface StoredAuditRow {
  readonly event: AuditEvent;
  readonly preimageBytes: Uint8Array;
  readonly hashBytes: Uint8Array;
}

/**
 * Verifies an organization's audit chain directly against stored canonical `preimageBytes`
 * and 48-byte `hashBytes` without re-serializing `jsonb`.
 * Returns index of first break, or -1 when valid.
 */
export function findStoredAuditChainBreak(crypto: CryptoShape, rows: readonly StoredAuditRow[]): number {
  let prev: AuditEvent | null = null;
  for (const [i, row] of rows.entries()) {
    const e = row.event;
    const expectedSeq = prev ? prev.seq + 1 : 1;
    const expectedPrev = prev ? prev.hash : GENESIS_HASH;
    if (e.seq !== expectedSeq || e.prevHash !== expectedPrev) return i;
    const computed = crypto.hash(row.preimageBytes);
    if (!bytesEqual(computed, row.hashBytes)) return i;
    if (base64urlEncode(row.hashBytes) !== e.hash) return i;
    prev = e;
  }
  return -1;
}

/** Signed by the organization and kept by the patient's device as evidence. */
export const AuditCheckpoint = Schema.Struct({
  type: Schema.Literal("audit-checkpoint"),
  organizationId: OrganizationId,
  seq: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  head: Digest,
  at: IsoDateTime,
});
export type AuditCheckpoint = typeof AuditCheckpoint.Type;

/** Does `events` agree with a checkpoint the patient kept, signed by the organization? */
export function matchesCheckpoint(
  crypto: CryptoShape,
  events: readonly AuditEvent[],
  checkpoint: Signed<AuditCheckpoint>,
  organizationKey: PublicKey,
): boolean {
  const cp = checkpoint.body;
  if (!isSignedBy(crypto, checkpoint, organizationKey)) return false;
  if (events.some((e) => e.organizationId !== cp.organizationId) || findChainBreak(crypto, events) !== -1) return false;
  if (cp.seq === 0) return cp.head === GENESIS_HASH;
  return events.find((x) => x.seq === cp.seq)?.hash === cp.head;
}
