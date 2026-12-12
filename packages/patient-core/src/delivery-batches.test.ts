import { describe, expect, it } from "vitest";
import { deliveryBatches, filterDeliveryBatch, packDeliveryBatches } from "./delivery-batches";

describe("delivery batches", () => {
  it("bounds each request by record count and by serialized size", () => {
    const small = Array.from({ length: 1201 }, (_, i) => ({ i }));
    expect(deliveryBatches(small).map((b) => b.length)).toEqual([500, 500, 201]);

    // 600-byte bundles under a 2000-byte budget: three per request.
    const large = Array.from({ length: 7 }, () => ({ text: "x".repeat(589) }));
    expect(deliveryBatches(large, 2000).map((b) => b.length)).toEqual([3, 3, 1]);

    // A bundle larger than the budget still goes, alone.
    expect(deliveryBatches([{ a: 1 }, { text: "x".repeat(5000) }, { b: 2 }], 2000).map((b) => b.length)).toEqual([
      1, 1, 1,
    ]);
  });

  it("deduplicates shared (sourceLink, binding) proofs per batch in packDeliveryBatches", () => {
    const proofA = { sourceLink: { body: { id: "a" } }, binding: { body: { id: "a" } } };
    const proofB = { sourceLink: { body: { id: "b" } }, binding: { body: { id: "b" } } };
    const makeBundle = (i: number, proof: typeof proofA) =>
      ({
        version: {
          header: { body: { versionId: `v-${i}`, organizationId: proof.sourceLink.body.id } },
          content: { title: `R${i}` },
        },
        sourceLink: proof.sourceLink,
        binding: proof.binding,
        labelAssertions: [],
        restrictions: [],
      }) as never;
    const packed = packDeliveryBatches([
      makeBundle(1, proofA),
      makeBundle(2, proofA),
      makeBundle(3, proofB),
      makeBundle(4, proofA),
    ]);
    expect(packed).toHaveLength(1);
    const batch = packed[0];
    expect(batch?.proofs).toHaveLength(2);
    expect(batch?.bundles.map((b) => b.proofIndex)).toEqual([0, 0, 1, 0]);
    if (!batch) throw new Error("Expected a packed batch");
    const filtered = filterDeliveryBatch(batch, (item) => item.proofIndex === 1);
    expect(filtered.proofs).toEqual([proofB]);
    expect(filtered.bundles).toEqual([{ ...batch.bundles[2], proofIndex: 0 }]);
    expect(filterDeliveryBatch(batch, () => false)).toEqual({ proofs: [], bundles: [] });
    // Empty labelAssertions and restrictions are omitted from wire items.
    const first = batch?.bundles[0] as object | undefined;
    expect(first).toBeDefined();
    expect("labelAssertions" in (first ?? {})).toBe(false);
    expect("restrictions" in (first ?? {})).toBe(false);
  });
});
