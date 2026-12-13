import {
  type AuditActor,
  type AuditEventInput,
  type Crypto,
  disclosureKeys,
  type OrganizationId,
  type RecordVersionHeader,
  type Subject,
  verifiedGrantCovers,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { appendAuditBatch } from "../repos/audit";
import type { StoredGrant } from "../repos/consent";
import {
  deleteReceivedBatch,
  insertDisclosuresBatch,
  listReceivedHeaders,
  type ReceivedHeader,
  receivedStatusKeys,
  setReceivedStateBatch,
  type VerifiedAttachmentBodies,
} from "../repos/received";
import { nodeVerifiedEvaluationContext, toVerifiedHeldHeader } from "./evaluation-context";

export interface HoldingChanges {
  sealed: string[];
  deleted: string[];
  unsealed: string[];
}

export interface ReconcilePreload {
  readonly linkVerified?: boolean;
  readonly held?: ReceivedHeader[];
  readonly grants?: StoredGrant[];
  readonly attachments?: VerifiedAttachmentBodies;
  readonly withdrawn?: ReadonlySet<string>;
}

/**
 * Re-evaluates every received version held for a patient against the active
 * grants with ZERO signature verification inside the org lock.
 *
 * Reads only lightweight headers (skipping record content, sourceLink, binding, and signatures)
 * and batches all disclosure inserts, state updates, deletes, and audit events.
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
  preload: ReconcilePreload = {},
): Effect.Effect<HoldingChanges, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const held = preload.held ?? (yield* listReceivedHeaders(organizationId, subject));
    const changes: HoldingChanges = { sealed: [], deleted: [], unsealed: [] };
    if (held.length === 0) return changes;
    const { ctx, grants } = yield* nodeVerifiedEvaluationContext(organizationId, subject, now, held, [], {
      ...(preload.linkVerified !== undefined ? { linkVerified: preload.linkVerified } : {}),
      ...(preload.grants !== undefined ? { grants: preload.grants } : {}),
      ...(preload.attachments !== undefined ? { attachments: preload.attachments } : {}),
    });
    const withdrawn = preload.withdrawn ?? (yield* receivedStatusKeys(organizationId, subject));
    const active = grants.filter((g) => g.status === "active");

    const disclosures: { grantId: string; header: RecordVersionHeader }[] = [];
    const toUnseal: string[] = [];
    const toSeal: string[] = [];
    const toDelete: string[] = [];
    const auditInputs: AuditEventInput[] = [];

    for (const h of held) {
      const verifiedBundle = toVerifiedHeldHeader(h.headerBody);
      const covering = disclosureKeys(h.headerBody).some((key) => withdrawn.has(key))
        ? []
        : active.filter((g) => verifiedGrantCovers(g.grant, verifiedBundle, ctx, "held"));
      const covered = covering.length > 0;
      // The disclosure record names every grant a held version is available under, including
      // versions carried over to a replacement or unsealed by a new grant.
      for (const g of covering) disclosures.push({ grantId: g.grant.body.id, header: h.headerBody });
      const details = { versionId: h.versionId, recordId: h.recordId, category: h.category, ...cause };
      if (covered && h.state === "sealed") {
        toUnseal.push(h.versionId);
        auditInputs.push({ type: "record-unsealed", at: now, actor, subject, details });
        changes.unsealed.push(h.versionId);
      } else if (!covered && h.state === "active") {
        if (h.firstAccessedAt) {
          toSeal.push(h.versionId);
          auditInputs.push({ type: "record-sealed", at: now, actor, subject, details });
          changes.sealed.push(h.versionId);
        } else {
          toDelete.push(h.versionId);
          auditInputs.push({ type: "record-deleted", at: now, actor, subject, details });
          changes.deleted.push(h.versionId);
        }
      }
    }

    yield* insertDisclosuresBatch(organizationId, disclosures, now);
    yield* setReceivedStateBatch(organizationId, toUnseal, "active");
    yield* setReceivedStateBatch(organizationId, toSeal, "sealed");
    yield* deleteReceivedBatch(organizationId, toDelete);
    yield* appendAuditBatch(organizationId, auditInputs);
    return changes;
  });
