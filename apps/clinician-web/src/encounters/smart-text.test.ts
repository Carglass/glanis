import { RecordId, Subject, VersionId } from "@glanis/domain";
import { describe, expect, it } from "vitest";
import { expandAll, expandAt, insertAt, type SmartSource } from "./smart-text";
import type { ActiveRecord } from "./wire";

const rec = (title: string, extra: Partial<ActiveRecord> = {}): ActiveRecord => ({
  recordId: RecordId.make(title),
  versionId: VersionId.make(title),
  category: "x",
  title,
  labels: [],
  signedOffAt: "2026-12-01T00:00:00Z",
  ...extra,
});

const src: SmartSource = {
  rooming: {
    chiefComplaint: "Cough",
    vitals: { systolicMmHg: 130, diastolicMmHg: 85 },
    medicationReconciliation: [],
    allergyReview: { state: "reviewed", items: [], added: [] },
  },
  summary: {
    subject: Subject.make("s1"),
    problems: [rec("Hypertension")],
    medications: [rec("Amlodipine 5 mg")],
    allergies: [],
    noKnownAllergies: true,
    latestVitals: null,
    recentResults: [rec("HbA1c", { text: "6.1 %", effectiveAt: "2026-11-20" })],
    retractions: [],
  },
};
const phrases = [{ trigger: ".normalexam", text: "Lungs clear. Heart regular." }];

describe("smart text", () => {
  it("expands the trigger before the caret and moves the caret past it", () => {
    const text = "Exam: .normalexam\nMore";
    const caret = "Exam: .normalexam".length;
    expect(expandAt(text, caret, phrases, src)).toEqual({
      text: "Exam: Lungs clear. Heart regular.\nMore",
      caret: "Exam: Lungs clear. Heart regular.".length,
    });
  });

  it("pulls live data for the built-in tokens, as the node does", () => {
    const at = (t: string) => expandAt(t, t.length, [], src)?.text;
    expect(at(".vitals")).toBe("BP 130/85 mmHg");
    expect(at(".problems")).toBe("- Hypertension");
    expect(at(".allergies")).toBe("No known allergies.");
    expect(at(".results")).toBe("- HbA1c 6.1 % (2026-11-20)");
    expect(at("CC: .cc")).toBe("CC: Cough");
  });

  it("leaves results still held for review out of .results", () => {
    const held = rec("Lipid panel", { releaseAt: "2026-12-20T00:00:00.000Z" });
    const with_ = (recentResults: ActiveRecord[]) => ({
      ...src,
      summary: src.summary && { ...src.summary, recentResults },
    });
    expect(expandAt(".results", 8, [], with_([held]))?.text).toBe("No recent results.");
    expect(expandAt(".results", 8, [], with_([held, rec("HbA1c")]))?.text).toBe("- HbA1c");
  });

  it("expands template default text, keeping unknown tokens", () => {
    expect(expandAll(".cc\n.vitals .nope", phrases, src)).toBe("Cough\nBP 130/85 mmHg .nope");
    expect(expandAll(".cc", phrases, { ...src, summary: undefined })).toBe(".cc");
  });

  it("inherits labels only from data that was inserted", () => {
    if (!src.summary) throw new Error("missing fixture");
    const labels: string[] = [];
    const data: SmartSource = {
      ...src,
      summary: { ...src.summary, smartLabels: { ".results": ["mental-health"], ".vitals": ["genetic"] } },
      inherit: (added) => labels.push(...added),
    };
    expandAt(".vitals", 7, [], data);
    expect(labels).toEqual([]);
    expandAt(".results", 8, [], data);
    expect(labels).toEqual(["mental-health"]);
  });

  it("tracks versions of inserted chart text even without sensitivity labels", () => {
    if (!src.summary) throw new Error("Missing fixture");
    const versions: string[] = [];
    const data: SmartSource = {
      ...src,
      summary: {
        ...src.summary,
        smartVersions: { ".problems": [VersionId.make("p1")], ".vitals": [VersionId.make("v1")] },
      },
      inherit: (_, ids) => versions.push(...ids),
    };
    expandAt(".vitals", 7, [], data);
    expandAt(".problems", 9, [], data);
    expect(versions).toEqual(["p1"]);
  });

  it("leaves Tab alone when the word is not a trigger", () => {
    expect(expandAt("version 1.2", 11, phrases, src)).toBeNull();
    expect(expandAt(".unknown", 8, phrases, src)).toBeNull();
    expect(expandAt("x.vitals", 8, phrases, src)).toBeNull();
  });

  it("inserts on a line of its own", () => {
    expect(insertAt("Plan", 4, "Follow up")).toEqual({ text: "Plan\nFollow up", caret: 14 });
    expect(insertAt("", 0, "A")).toEqual({ text: "A", caret: 1 });
    expect(insertAt("BeforeAfter", 6, "Result")).toEqual({ text: "Before\nResult\nAfter", caret: 13 });
    expect(insertAt("A\nB", 1, "X")).toEqual({ text: "A\nX\nB", caret: 3 });
  });
});
