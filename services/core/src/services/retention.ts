import {
  type AuditActor,
  type Crypto,
  disclosureKeys,
  type OrganizationId,
  type Subject,
  verifiedGrantCovers,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { appendAudit } from "../repos/audit";
import {
  deleteReceived,
  insertDisclosure,
  listReceived,
  receivedStatusKeys,
  setReceivedState,
} from "../repos/received";
import { nodeVerifiedEvaluationContext, toVerifiedHeldBundle } from "./evaluation-context";

export interface HoldingChanges {
  sealed: string[];
  deleted: string[];
  unsealed: string[];
}

/**
 * Re-evaluates every received version held for a patient against the active
 * grants with ZERO signature verification inside the org lock.
 *
 * - not covered and never accessed -> deleted;
 * - not covered and accessed -> sealed (hidden from clinical views, kept for retention);
 * - sealed and covered again -> unsealed.
 */
export const reconcileHoldings = (
  organizationId: OrganizationId,
  subject: Subject,
  now: string,
  actor: AuditActor,
  cause: { readonly grantId?: string; readonly reason: string },
): Effect.Effect<HoldingChanges, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const held = yield* listReceived(organizationId, subject);
    const changes: HoldingChanges = { sealed: [], deleted: [], unsealed: [] };
    if (held.length === 0) return changes;
    const { ctx, grants } = yield* nodeVerifiedEvaluationContext(
      organizationId,
      subject,
      now,
      held.map((h) => h.bundle),
    );
    const withdrawn = yield* receivedStatusKeys(organizationId, subject);
    const active = grants.filter((g) => g.status === "active");
    for (const h of held) {
      const verifiedBundle = toVerifiedHeldBundle(h.bundle);
      const covering = disclosureKeys(h.bundle.version.header.body).some((key) => withdrawn.has(key))
        ? []
        : active.filter((g) => verifiedGrantCovers(g.grant, verifiedBundle, ctx, "held"));
      const covered = covering.length > 0;
      // The disclosure record names every grant a held version is available under, including
      // versions carried over to a replacement or unsealed by a new grant.
      for (const g of covering)
        yield* insertDisclosure(organizationId, g.grant.body.id, h.bundle.version.header.body, now);
      const details = { versionId: h.versionId, recordId: h.recordId, category: h.category, ...cause };
      if (covered && h.state === "sealed") {
        yield* setReceivedState(organizationId, h.versionId, "active");
        yield* appendAudit(organizationId, { type: "record-unsealed", at: now, actor, subject, details });
        changes.unsealed.push(h.versionId);
      } else if (!covered && h.state === "active") {
        if (h.firstAccessedAt) {
          yield* setReceivedState(organizationId, h.versionId, "sealed");
          yield* appendAudit(organizationId, { type: "record-sealed", at: now, actor, subject, details });
          changes.sealed.push(h.versionId);
        } else {
          yield* deleteReceived(organizationId, h.versionId);
          yield* appendAudit(organizationId, { type: "record-deleted", at: now, actor, subject, details });
          changes.deleted.push(h.versionId);
        }
      }
    }
    return changes;
  });
