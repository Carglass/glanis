import { type DeliveryBundle, evaluateGrant, hashCanonical, isSignedBy } from "@glanis/domain";
import { conflict, notFound } from "../errors";
import { appendAudit } from "../repos/audit";
import { getGrant } from "../repos/consent";
import { getReceived, insertDisclosure, insertReceived, listReceived, updateReceivedBundle } from "../repos/received";
import { expireDue } from "./consent";
import { type DevicePrincipal, type NodeDeps, nowIso, orgTransaction } from "./context";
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
  return orgTransaction(deps, device.organizationId, async (tx) => {
    // Clock read under the organization lock, and overdue expiries processed first (ADR-0003 §7).
    const at = nowIso(deps);
    await expireDue(tx, device.organizationId, device.subject, at);
    const stored = await getGrant(tx, device.organizationId, grantId, { lock: true });
    if (!stored || stored.grant.body.patientRef !== device.subject) throw notFound("Grant");
    if (stored.status !== "active") throw conflict(`Grant is ${stored.status}`);

    const held = await listReceived(tx, device.organizationId, device.subject);
    const { ctx: base } = await nodeEvaluationContext(
      tx,
      device.organizationId,
      device.subject,
      at,
      held.map((h) => h.bundle),
    );
    // Other versions in the batch can show this one is superseded (they are signature-checked).
    const knownVersions = [...base.knownVersions, ...bundles.map((b) => b.version)];

    const accepted: string[] = [];
    const rejected: { versionId: string; reasons: string[] }[] = [];
    let reconcile = false;
    for (const bundle of attachVerified(bundles, device, base.organizationKeys)) {
      const ctx = {
        ...base,
        knownVersions,
        labelAssertions: [...base.labelAssertions, ...bundle.labelAssertions],
        restrictions: [...base.restrictions, ...bundle.restrictions],
      };
      const versionId = bundle.version.header.body.versionId;
      const existing = await getReceived(tx, device.organizationId, versionId);
      if (existing && existing.subject !== device.subject) {
        rejected.push({ versionId, reasons: ["version-held-for-another-patient"] });
        continue;
      }
      if (existing) {
        // Already held: keep every verified label and restriction seen so far, whether or not this
        // redelivery is accepted, and re-evaluate holdings afterwards.
        const merged = mergeAttachments(existing.bundle, bundle);
        if (merged !== existing.bundle) {
          await updateReceivedBundle(tx, device.organizationId, versionId, merged);
          reconcile = true;
        }
        if (existing.state === "sealed") reconcile = true;
      }
      const evaluation = evaluateGrant(stored.grant, bundle, ctx, "delivery");
      if (!evaluation.covered) {
        rejected.push({ versionId, reasons: evaluation.reasons });
        continue;
      }
      if (!existing) await insertReceived(tx, device.organizationId, device.subject, bundle, at);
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
    if (reconcile) {
      await reconcileHoldings(tx, device.organizationId, device.subject, at, actor, { grantId, reason: "redelivery" });
    }
    return { accepted, rejected };
  });
}

/**
 * Re-attaches every verified assertion in the batch to the version it is about,
 * so a record is judged with all valid labels and restrictions the node has seen
 * and exactly those are stored with it. Unverifiable attachments are dropped.
 */
function attachVerified(
  bundles: readonly DeliveryBundle[],
  device: DevicePrincipal,
  organizationKeys: Readonly<Record<string, string>>,
): DeliveryBundle[] {
  const labels = bundles.flatMap((b) => b.labelAssertions);
  const restrictions = bundles.flatMap((b) => b.restrictions);
  // De-duplicated by the signed content itself (see `unique`), never by one of several signatures.
  return bundles.map((bundle) => {
    const h = bundle.version.header.body;
    return {
      ...bundle,
      labelAssertions: unique(
        labels.filter(
          (a) =>
            a.body.organizationId === h.organizationId &&
            a.body.recordId === h.recordId &&
            a.body.versionId === h.versionId &&
            isSignedBy(a, organizationKeys[h.organizationId]),
        ),
      ),
      restrictions: unique(
        restrictions.filter(
          (r) =>
            r.body.organizationId === device.organizationId &&
            r.body.patientRef === device.subject &&
            r.body.recordId === h.recordId &&
            isSignedBy(r, device.patientKey),
        ),
      ),
    };
  });
}

const unique = <T extends { body: object }>(xs: T[]) => [
  ...new Map(xs.map((x) => [hashCanonical(x.body), x])).values(),
];

/** The stored bundle with any newly verified attachments added; the same object if nothing is new. */
function mergeAttachments(stored: DeliveryBundle, incoming: DeliveryBundle): DeliveryBundle {
  const labelAssertions = unique([...stored.labelAssertions, ...incoming.labelAssertions]);
  const restrictions = unique([...stored.restrictions, ...incoming.restrictions]);
  if (labelAssertions.length === stored.labelAssertions.length && restrictions.length === stored.restrictions.length) {
    return stored;
  }
  return { ...stored, labelAssertions, restrictions };
}
