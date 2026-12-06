import type { CryptoShape, NodeId } from "@glanis/domain";
import type { Clock } from "../clock";
import type { Database, Queryable } from "../db/database";

export interface NodeDeps {
  db: Database;
  clock: Clock;
  nodeId: NodeId;
  /** `CryptoNodeLive`'s instance (ADR-0008 §3). */
  crypto: CryptoShape;
}

export type { ClinicianPrincipal, DevicePrincipal } from "@glanis/api-contract";

export const nowIso = (deps: NodeDeps) => deps.clock.now().toISOString();

/**
 * Runs `fn` in a transaction that first locks the organization's audit head.
 * Every transaction that writes audit events, feed entries or holdings for an
 * organization takes this lock first, so they serialize per organization and
 * always acquire row locks in the same order (no deadlocks between, say, a read
 * that seals-on-access and a revocation that deletes).
 */
export function orgTransaction<T>(
  deps: NodeDeps,
  organizationId: string,
  fn: (tx: Queryable) => Promise<T>,
): Promise<T> {
  return deps.db.transaction(async (tx) => {
    await tx.query("SELECT 1 FROM audit_heads WHERE organization_id = $1 FOR UPDATE", [organizationId]);
    return fn(tx);
  });
}
