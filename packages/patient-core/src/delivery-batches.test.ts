import { describe, expect, it } from "vite-plus/test";
import { filterDeliveryBatch, packDeliveryBatches } from "./delivery-batches";

const proofA = { sourceLink: { body: { id: "a" } }, binding: { body: { id: "a" } } };
const proofB = { sourceLink: { body: { id: "b" } }, binding: { body: { id: "b" } } };
const makeBundle = (i: number, proof = proofA, title = `R${i}`) =>
  ({
    version: {
      header: { body: { versionId: `v-${i}`, organizationId: proof.sourceLink.body.id } },
      content: { title },
    },
    sourceLink: proof.sourceLink,
    binding: proof.binding,
    labelAssertions: [],
    restrictions: [],
  }) as never;

describe("delivery batches", () => {
  it("bounds each request by record count and by serialized size", () => {
    const sizes = (bundles: ReturnType<typeof makeBundle>[], maxBytes?: number) =>
      packDeliveryBatches(bundles, maxBytes).map((b) => b.bundles.length);
    expect(sizes(Array.from({ length: 1201 }, (_, i) => makeBundle(i)))).toEqual([500, 500, 201]);

    // Bundles of about 600 bytes under a 2000-byte budget: three per request.
    const large = Array.from({ length: 7 }, (_, i) => makeBundle(i, proofA, "x".repeat(480)));
    expect(sizes(large, 2000)).toEqual([3, 3, 1]);

    // A bundle larger than the budget still goes, alone.
    expect(sizes([makeBundle(1), makeBundle(2, proofA, "x".repeat(5000)), makeBundle(3)], 2000)).toEqual([1, 1, 1]);
  });

  it("deduplicates shared (sourceLink, binding) proofs per batch in packDeliveryBatches", () => {
    const packed = packDeliveryBatches([
      makeBundle(1, proofA),
      makeBundle(2, proofA),
      makeBundle(3, proofB),
      makeBundle(4, proofA),
    ]);
    expect(packed).toHaveLength(1);
    const [batch] = packed;
    if (!batch) throw new Error("Expected a packed batch");
    expect(batch.proofs).toHaveLength(2);
    expect(batch.bundles.map((b) => b.proofIndex)).toEqual([0, 0, 1, 0]);
    const filtered = filterDeliveryBatch(batch, (item) => item.proofIndex === 1);
    expect(filtered.proofs).toEqual([proofB]);
    expect(filtered.bundles).toEqual([{ ...batch.bundles[2], proofIndex: 0 }]);
    expect(filterDeliveryBatch(batch, () => false)).toEqual({ proofs: [], bundles: [] });
    // Empty labelAssertions and restrictions are omitted from wire items.
    expect(batch.bundles[0]).not.toHaveProperty("labelAssertions");
    expect(batch.bundles[0]).not.toHaveProperty("restrictions");
  });
});
