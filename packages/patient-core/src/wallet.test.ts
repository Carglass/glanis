import { describe, expect, it } from "vitest";
import { deliveryBatches } from "./wallet";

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
});
