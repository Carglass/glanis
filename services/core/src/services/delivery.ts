import { type DeliveryBundle, evaluateGrant } from "@glanis/domain";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getGrant } from "../repos/consent";
import { getReceived, insertDisclosure, insertReceived, listReceived } from "../repos/received";
import { type DevicePrincipal, type NodeDeps, nowIso } from "./context";
import { nodeEvaluationContext } from "./evaluation-context";
import { reconcileHoldings } from "./retention";

/**
 * Ingests records the patient app delivers under a grant (ADR-0003 §6). The
 * node verifies every signature chain and re-runs `grantCovers` itself rather
 * than trusting the app's filtering. Accepted records are stored with their
 * labels and restrictions, and recorded as disclosed, in one transaction.
 */
export async function ingestDelivery(
  deps: NodeDeps,
  device: DevicePrincipal,
  grantId: string,
  bundles: DeliveryBundle[],
) {
  const at = nowIso(deps);
  return deps.db.transaction(async (tx) => {
    const stored = await getGrant(tx, device.organizationId, grantId, { lock: true });
    if (!stored || stored.grant.body.patientRef !== device.subject) throw notFound("Grant");
    if (stored.status !== "active") throw conflict(`Grant is ${stored.status}`);

    const held = await listReceived(tx, device.organizationId, device.subject);
    const { ctx } = await nodeEvaluationContext(tx, device.organizationId, device.subject, at, [
      ...held.map((h) => h.bundle),
      ...bundles,
    ]);

    const accepted: string[] = [];
    const rejected: { versionId: string; reasons: string[] }[] = [];
    let resealedCandidate = false;
    for (const bundle of bundles) {
      const versionId = bundle.version.header.body.versionId;
      const evaluation = evaluateGrant(stored.grant, bundle, ctx, "delivery");
      if (!evaluation.covered) {
        rejected.push({ versionId, reasons: evaluation.reasons });
        continue;
      }
      const existing = await getReceived(tx, device.organizationId, versionId);
      if (!existing) {
        await insertReceived(tx, device.organizationId, device.subject, bundle, at);
      } else if (existing.state === "sealed") {
        resealedCandidate = true;
      }
      await insertDisclosure(tx, device.organizationId, grantId, versionId, at);
      accepted.push(versionId);
    }

    const actor = { kind: "patient" as const, id: device.subject };
    if (accepted.length) {
      await appendAudit(tx, device.organizationId, {
        type: "records-delivered",
        at,
        actor,
        subject: device.subject,
        details: { grantId, versionIds: accepted },
      });
    }
    if (rejected.length) {
      await appendAudit(tx, device.organizationId, {
        type: "delivery-rejected",
        at,
        actor,
        subject: device.subject,
        details: { grantId, rejected },
      });
    }
    if (resealedCandidate) {
      await reconcileHoldings(tx, device.organizationId, device.subject, at, actor, { grantId, reason: "redelivery" });
    }
    return { accepted, rejected };
  });
}
