import { describe, expect, it } from "vitest";
import { runConformance } from "../conformance/runner";
import { makeCryptoNoble } from "./crypto-noble";

describe("golden conformance vectors", () => {
  it("pass on CryptoNobleLive", () => {
    const report = runConformance(makeCryptoNoble());
    expect(report.failed).toEqual([]);
    expect(report.passed).toBeGreaterThan(100);
  });
});
