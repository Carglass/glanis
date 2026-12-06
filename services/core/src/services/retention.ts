import { type AuditActor, type CryptoShape, grantCovers, type OrganizationId, type Subject } from "@glanis/domain";
import type { Queryable } from "../db/database";
import { appendAudit } from "../repos/audit";
import { deleteReceived, insertDisclosure, listReceived, setReceivedState } from "../repos/received";
import { nodeEvaluationContext } from "./evaluation-context";

export interface HoldingChanges {
  sealed: string[];
  deleted: string[];
  unsealed: string[];
}

/**
 * Re-evaluates every received version held for a patient against the active
 * grants (ADR-0003 §7). Runs inside the caller's transaction after any change
 * that can narrow or widen access: a grant applied or replaced, revoked, expired.
 *
 * - not covered and never accessed → deleted;
 * - not covered and accessed → sealed (hidden from clinical views, kept for retention);
 * - sealed and covered again → unsealed.
 */
export async function reconcileHoldings(
  crypto: CryptoShape,
  tx: Queryable,
  organizationId: OrganizationId,
  subject: Subject,
  now: string,
  actor: AuditActor,
  cause: { grantId: string; reason: string },
): Promise<HoldingChanges> {
  const held = await listReceived(tx, organizationId, subject);
  const changes: HoldingChanges = { sealed: [], deleted: [], unsealed: [] };
  if (held.length === 0) return changes;
  const { ctx, grants } = await nodeEvaluationContext(
    crypto,
    tx,
    organizationId,
    subject,
    now,
    held.map((h) => h.bundle),
  );
  const active = grants.filter((g) => g.status === "active");
  for (const h of held) {
    const covering = active.filter((g) => grantCovers(g.grant, h.bundle, ctx, "held"));
    const covered = covering.length > 0;
    // The disclosure record names every grant a held version is available under, including
    // versions carried over to a replacement or unsealed by a new grant (ADR-0003 §7).
    for (const g of covering) await insertDisclosure(tx, organizationId, g.grant.body.id, h.versionId, now);
    const details = { versionId: h.versionId, recordId: h.recordId, category: h.category, ...cause };
    if (covered && h.state === "sealed") {
      await setReceivedState(tx, organizationId, h.versionId, "active");
      await appendAudit(crypto, tx, organizationId, { type: "record-unsealed", at: now, actor, subject, details });
      changes.unsealed.push(h.versionId);
    } else if (!covered && h.state === "active") {
      if (h.firstAccessedAt) {
        await setReceivedState(tx, organizationId, h.versionId, "sealed");
        await appendAudit(crypto, tx, organizationId, { type: "record-sealed", at: now, actor, subject, details });
        changes.sealed.push(h.versionId);
      } else {
        await deleteReceived(tx, organizationId, h.versionId);
        await appendAudit(crypto, tx, organizationId, { type: "record-deleted", at: now, actor, subject, details });
        changes.deleted.push(h.versionId);
      }
    }
  }
  return changes;
}
