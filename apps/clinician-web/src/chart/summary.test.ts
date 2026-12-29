import type { Chart } from "@glanis/api-contract";
import { describe, expect, it } from "vite-plus/test";
import { currentRecords, receivedByCategory, uncoveredCategories } from "./summary";

const NOW = Date.parse("2026-12-01T12:00:00Z");

// Only the fields these rules read; the rest of a chart is irrelevant to them.
const chart = (over: Partial<Record<keyof Chart, unknown>>) =>
  ({ grants: [], requests: [], manifest: null, received: [], records: [], recordStatuses: [], ...over }) as Chart;

const grant = (categories: string[], status: string, expiresAt: string) => ({ categories, status, expiresAt });
const record = (versionId: string, previousVersionId?: string) => ({
  header: { body: { versionId, ...(previousVersionId ? { previousVersionId } : {}) } },
});

describe("uncoveredCategories", () => {
  it("lists manifest categories no live grant or pending request covers", () => {
    const c = chart({
      manifest: { categories: ["medications", "results", "allergies", "imaging"], issuedAt: "2026-11-01T00:00:00Z" },
      grants: [
        grant(["medications"], "active", "2026-12-31T00:00:00Z"),
        // Expired by the clock even though the row still says active.
        grant(["results"], "active", "2026-11-30T00:00:00Z"),
        grant(["imaging"], "revoked", "2026-12-31T00:00:00Z"),
      ],
      requests: [{ categories: ["allergies"], status: "pending" }],
    });
    expect(uncoveredCategories(c, NOW)).toEqual(["results", "imaging"]);
  });

  it("is empty without a manifest", () => {
    expect(uncoveredCategories(chart({}), NOW)).toEqual([]);
  });
});

describe("receivedByCategory", () => {
  it("groups received records by category, newest first", () => {
    const r = (versionId: string, recordId: string, category: string, signedOffAt: string) => ({
      versionId,
      recordId,
      category,
      signedOffAt,
    });
    const groups = receivedByCategory([
      r("a", "r1", "medications", "2026-01-01T00:00:00Z"),
      r("b", "r2", "allergies", "2026-03-01T00:00:00Z"),
      r("c", "r3", "medications", "2026-02-01T00:00:00Z"),
      // A newer version of r1 replaces it.
      r("d", "r1", "medications", "2026-04-01T00:00:00Z"),
    ] as unknown as Chart["received"]);
    expect(groups.map(([cat, rows]) => [cat, rows.map((x) => x.versionId)])).toEqual([
      ["medications", ["d", "c"]],
      ["allergies", ["b"]],
    ]);
  });
});

describe("currentRecords", () => {
  it("hides superseded versions and versions marked entered in error", () => {
    const records = [record("v1"), record("v2", "v1"), record("v3"), record("v4")] as unknown as Chart["records"];
    const statuses = [{ status: "entered-in-error", versionId: "v3" }] as unknown as Chart["recordStatuses"];
    expect(currentRecords(records, statuses).map((r) => r.header.body.versionId)).toEqual(["v2", "v4"]);
  });
});
