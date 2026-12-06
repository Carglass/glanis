import {
  type AuditEvent,
  type AuditEventInput,
  appendAuditEvent,
  type CryptoShape,
  type Digest,
  GENESIS_HASH,
  type OrganizationId,
  PATIENT_VISIBLE_EVENTS,
} from "@glanis/domain";
import type { Queryable } from "../db/database";
import { appendFeed } from "./feed";
import { json } from "./rows";

export async function initAuditHead(tx: Queryable, organizationId: string): Promise<void> {
  await tx.query("INSERT INTO audit_heads (organization_id, seq, head) VALUES ($1, 0, $2)", [
    organizationId,
    GENESIS_HASH,
  ]);
}

/**
 * Appends to the organization's hash-chained log. The head row is locked, so
 * concurrent appends serialize and the chain stays gap-free. Events about a
 * patient that the patient may see are pushed to their feed in the same transaction.
 */
export async function appendAudit(
  crypto: CryptoShape,
  tx: Queryable,
  organizationId: OrganizationId,
  input: AuditEventInput,
): Promise<AuditEvent> {
  const [head] = await tx.query<{ seq: number; head: Digest }>(
    "SELECT seq, head FROM audit_heads WHERE organization_id = $1 FOR UPDATE",
    [organizationId],
  );
  if (!head) throw new Error(`no audit head for organization ${organizationId}`);
  const previous = head.seq === 0 ? null : { seq: Number(head.seq), hash: head.head };
  const event = appendAuditEvent(crypto, organizationId, previous, input);
  await tx.query("INSERT INTO audit_events (organization_id, seq, event, subject, hash) VALUES ($1, $2, $3, $4, $5)", [
    organizationId,
    event.seq,
    json(event),
    event.subject,
    event.hash,
  ]);
  await tx.query("UPDATE audit_heads SET seq = $2, head = $3 WHERE organization_id = $1", [
    organizationId,
    event.seq,
    event.hash,
  ]);
  if (event.subject && PATIENT_VISIBLE_EVENTS.has(event.type)) {
    await appendFeed(tx, organizationId, event.subject, "audit-event", event, input.at);
  }
  return event;
}

export async function auditHead(q: Queryable, organizationId: string): Promise<{ seq: number; head: Digest }> {
  const [row] = await q.query<{ seq: number; head: Digest }>(
    "SELECT seq, head FROM audit_heads WHERE organization_id = $1",
    [organizationId],
  );
  if (!row) throw new Error(`no audit head for organization ${organizationId}`);
  return { seq: Number(row.seq), head: row.head };
}

export async function listAudit(q: Queryable, organizationId: string): Promise<AuditEvent[]> {
  const rows = await q.query<{ event: AuditEvent }>(
    "SELECT event FROM audit_events WHERE organization_id = $1 ORDER BY seq",
    [organizationId],
  );
  return rows.map((r) => r.event);
}
