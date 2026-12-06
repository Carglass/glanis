import type { ClinicianId, CryptoShape, NodeId, OrganizationId, PublicKey, Subject } from "@glanis/domain";
import type { Clock } from "../clock";
import type { Database, Queryable } from "../db/database";

export interface NodeDeps {
  db: Database;
  clock: Clock;
  nodeId: NodeId;
  /** `CryptoNodeLive`'s instance (ADR-0008 §3). */
  crypto: CryptoShape;
}

/** The authenticated caller of a clinician route. */
export interface ClinicianPrincipal {
  kind: "clinician";
  clinicianId: ClinicianId;
  organizationId: OrganizationId;
  displayName: string;
  role: string;
}

/** The authenticated caller of a device route: one linked (organization, subject). */
export interface DevicePrincipal {
  kind: "device";
  organizationId: OrganizationId;
  subject: Subject;
  patientKey: PublicKey;
}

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
