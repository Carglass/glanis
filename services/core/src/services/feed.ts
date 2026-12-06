import { type AuditCheckpoint, type Signed, sign } from "@glanis/domain";
import { appendAudit, auditHead } from "../repos/audit";
import { readFeed } from "../repos/feed";
import { getHostedOrganization } from "../repos/organizations";
import { type DevicePrincipal, type NodeDeps, nowIso, orgTransaction } from "./context";

/**
 * A device pulls its feed from a cursor. The pull itself is audited (kept on
 * the node only) and every batch carries a checkpoint of the organization's
 * audit chain, signed by the organization (ADR-0002 §5).
 */
export async function pullFeed(deps: NodeDeps, device: DevicePrincipal, after: number) {
  return orgTransaction(deps, device.organizationId, async (tx) => {
    // Read under the organization lock: the checkpoint time orders against every grant application.
    const at = nowIso(deps);
    const entries = await readFeed(tx, device.organizationId, device.subject, after);
    await appendAudit(deps.crypto, tx, device.organizationId, {
      type: "feed-pulled",
      at,
      actor: { kind: "patient", id: device.subject },
      subject: device.subject,
      details: { after, count: entries.length },
    });
    const head = await auditHead(tx, device.organizationId);
    const org = await getHostedOrganization(tx, device.organizationId);
    const checkpoint: Signed<AuditCheckpoint> = sign(
      deps.crypto,
      { type: "audit-checkpoint", organizationId: org.id, seq: head.seq, head: head.head, at },
      org.seed,
    );
    return { entries, checkpoint };
  });
}
