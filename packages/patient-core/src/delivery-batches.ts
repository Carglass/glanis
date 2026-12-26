import { type DeliveryItem, type DeliverySourceProof, MAX_DELIVERY_BUNDLES } from "@glanis/api-contract";
import { type DeliveryBundle, utf8Encode } from "@glanis/domain";

interface DeliveryBatch {
  proofs: DeliverySourceProof[];
  bundles: DeliveryItem[];
}

/**
 * Bytes of bundles per request, well under the node's `DELIVERY_BODY_LIMIT`: each
 * bundle carries several ML-DSA-87 signatures and keys (~30 KB) on top of its
 * record, so a full batch of large records no longer fits in one request.
 */
const DELIVERY_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * Packs a list of `DeliveryBundle`s into wire batches bounded by count and by deduplicated
 * serialized size: each distinct `(sourceLink, binding)` proof is counted and sent once per batch
 * rather than once per record. A lone oversized record still goes alone.
 */
export function packDeliveryBatches(
  bundles: readonly DeliveryBundle[],
  maxBytes = DELIVERY_BATCH_BYTES,
): DeliveryBatch[] {
  const batches: DeliveryBatch[] = [];
  let proofs: DeliverySourceProof[] = [];
  let items: DeliveryItem[] = [];
  let bytes = 0;

  const measureProof = (p: DeliverySourceProof) => utf8Encode(JSON.stringify(p)).length;

  for (const bundle of bundles) {
    const proof: DeliverySourceProof = { sourceLink: bundle.sourceLink, binding: bundle.binding };
    const itemPayload: Omit<DeliveryItem, "proofIndex"> = {
      version: bundle.version,
      ...(bundle.labelAssertions.length > 0 ? { labelAssertions: bundle.labelAssertions } : {}),
      ...(bundle.restrictions.length > 0 ? { restrictions: bundle.restrictions } : {}),
    };
    const itemSize = utf8Encode(JSON.stringify(itemPayload)).length + 18; // + `"proofIndex":NNN,`
    let proofIndex = proofs.findIndex((p) => p.sourceLink === bundle.sourceLink && p.binding === bundle.binding);
    let proofSize = proofIndex === -1 ? measureProof(proof) : 0;
    if (items.length > 0 && (items.length === MAX_DELIVERY_BUNDLES || bytes + itemSize + proofSize > maxBytes)) {
      batches.push({ proofs, bundles: items });
      proofs = [];
      items = [];
      bytes = 0;
      proofIndex = -1;
      proofSize = measureProof(proof);
    }
    if (proofIndex === -1) {
      proofIndex = proofs.length;
      proofs.push(proof);
      bytes += proofSize;
    }
    items.push({ ...itemPayload, proofIndex });
    bytes += itemSize;
  }
  if (items.length > 0) batches.push({ proofs, bundles: items });
  return batches;
}

/** Remove proofs for records dropped before send and renumber the surviving references. */
export function filterDeliveryBatch(selected: DeliveryBatch, keep: (item: DeliveryItem) => boolean): DeliveryBatch {
  const keptProofs: DeliverySourceProof[] = [];
  const proofRemap = new Map<number, number>();
  const batch: DeliveryItem[] = [];
  for (const item of selected.bundles) {
    if (!keep(item)) continue;
    let nextIndex = proofRemap.get(item.proofIndex);
    if (nextIndex === undefined) {
      nextIndex = keptProofs.length;
      proofRemap.set(item.proofIndex, nextIndex);
      keptProofs.push(selected.proofs[item.proofIndex] as DeliverySourceProof);
    }
    batch.push(nextIndex === item.proofIndex ? item : { ...item, proofIndex: nextIndex });
  }
  return { proofs: keptProofs, bundles: batch };
}
