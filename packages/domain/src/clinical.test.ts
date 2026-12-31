import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  ClinicalDate,
  CODE_SYSTEMS,
  contentIssues,
  describeDosage,
  describeObservation,
  formatMeasurement,
  fromDisplay,
  interpretationOf,
  isAbnormal,
  isUncoded,
  LabObservation,
  medicationStatus,
  RecordContent,
  suggestLabels,
  toDisplay,
  unappliedSuggestions,
} from "./index";

const icd = (code: string) => ({ system: CODE_SYSTEMS.icd10cm, code });

describe("sensitivity label suggestions", () => {
  it("suggests labels from ICD-10 categories, ATC classes and listed concepts", () => {
    expect(suggestLabels([icd("F32.9")]).map((s) => s.label)).toEqual(["mental-health"]);
    expect(suggestLabels([icd("F10.20")]).map((s) => s.label)).toEqual(["substance-use"]);
    expect(suggestLabels([{ system: CODE_SYSTEMS.icd10, code: "B20" }]).map((s) => s.label)).toEqual(["hiv-sti"]);
    expect(suggestLabels([icd("O9A.211"), icd("Z30.011")]).map((s) => s.label)).toEqual([
      "sexual-reproductive-health",
      "sexual-reproductive-health",
    ]);
    expect(suggestLabels([{ system: CODE_SYSTEMS.atc, code: "N06AB06" }]).map((s) => s.label)).toEqual([
      "mental-health",
    ]);
    expect(suggestLabels([{ system: CODE_SYSTEMS.rxnorm, code: "1819" }]).map((s) => s.label)).toEqual([
      "substance-use",
    ]);
  });

  it("does not treat tobacco, ordinary conditions or unknown systems as sensitive", () => {
    expect(suggestLabels([icd("F17.210"), icd("I10"), { system: CODE_SYSTEMS.atc, code: "N07BA01" }])).toEqual([]);
    expect(suggestLabels([{ system: "urn:local", code: "F32" }, undefined])).toEqual([]);
    const inherited = [
      { system: CODE_SYSTEMS.loinc, code: "constructor" },
      { system: "constructor", code: "name" },
    ];
    expect(suggestLabels(inherited)).toEqual([]);
  });

  it("drops suggestions the clinician already chose", () => {
    expect(unappliedSuggestions([icd("F32.9"), icd("F10.20")], ["mental-health"]).map((s) => s.label)).toEqual([
      "substance-use",
    ]);
  });
});

describe("unit localization", () => {
  it("converts canonical measurements for US customary display and back without rounding", () => {
    expect(toDisplay(37, "Cel", "us-customary")).toEqual({ value: 98.6, unit: "[degF]" });
    expect(formatMeasurement(37, "Cel", "us-customary")).toBe("98.6 °F");
    expect(formatMeasurement(68.0388555, "kg", "us-customary")).toBe("150 lb");
    expect(formatMeasurement(177.8, "cm", "us-customary")).toBe("70 in");
    expect(formatMeasurement(37, "Cel", "metric")).toBe("37 °C");
    expect(formatMeasurement(97, "%", "us-customary")).toBe("97%");
    // A stored unit is free text: a name from Object.prototype is just an unknown unit.
    expect(formatMeasurement(2, "constructor", "us-customary")).toBe("2 constructor");
    const pounds = 154.3;
    expect(toDisplay(fromDisplay(pounds, "kg", "us-customary"), "kg", "us-customary").value).toBeCloseTo(pounds, 10);
  });

  it("leaves units without a US customary counterpart unchanged", () => {
    expect(toDisplay(120, "mm[Hg]", "us-customary")).toEqual({ value: 120, unit: "mm[Hg]" });
    expect(fromDisplay(120, "mm[Hg]", "us-customary")).toBe(120);
  });
});

describe("structured record content", () => {
  it("shows recorded doses and results unrounded", () => {
    const dosed = (value: number, unit: string) =>
      describeDosage({ medication: { status: "active", source: "prescribed", dosage: { dose: { value, unit } } } });
    expect(dosed(0.0625, "mg")).toBe("0.0625 mg");
    expect(dosed(0.0004, "g")).toBe("0.0004 g");
    expect(describeObservation({ name: "Troponin", value: 0.0004, unit: "ug/L" })).toBe("Troponin 0.0004 ug/L");
    expect(describeObservation({ name: "Ratio", value: 1.23456 })).toBe("Ratio 1.23456");
  });

  it("accepts exactly one value per lab observation", () => {
    const is = Schema.is(LabObservation);
    expect(is({ name: "Glucose", value: 5.1, unit: "mmol/L" })).toBe(true);
    expect(is({ name: "HIV", valueCode: { system: CODE_SYSTEMS.snomed, code: "260385009" } })).toBe(true);
    expect(is({ name: "Glucose" })).toBe(false);
    expect(is({ name: "Glucose", value: 5.1, valueText: "five" })).toBe(false);
  });

  it("flags observations outside their reference range", () => {
    const glucose = { name: "Glucose", value: 7.2, unit: "mmol/L", referenceRange: { low: 3.9, high: 5.5 } };
    expect(interpretationOf(glucose)).toBe("high");
    expect(interpretationOf({ ...glucose, value: 5 })).toBe("normal");
    expect(interpretationOf({ ...glucose, interpretation: "critical-high" })).toBe("critical-high");
    expect(isAbnormal({ observations: [glucose] })).toBe(true);
    expect(isAbnormal({ observations: [{ ...glucose, value: 5 }] })).toBe(false);
    expect(describeObservation(glucose)).toBe("Glucose 7.2 mmol/L (3.9–5.5) H");
  });

  it("keeps structured fields in their category and medication status consistent", () => {
    const med: RecordContent = {
      title: "Metformin",
      clinicalStatus: "active",
      medication: { status: "active", source: "prescribed", dosage: { dose: { value: 500, unit: "mg" } } },
    };
    expect(Schema.is(RecordContent)(med)).toBe(true);
    expect(contentIssues("medications", med)).toEqual([]);
    expect(contentIssues("conditions", med)).toEqual(["medication-not-for-conditions"]);
    expect(contentIssues("medications", { ...med, clinicalStatus: "inactive" })).toEqual([
      "medication-status-mismatch",
    ]);
    // Not taking is still active: it stays on the medication list, flagged.
    const notTaking = { ...med, medication: { ...med.medication, status: "not-taking" } } as RecordContent;
    expect(contentIssues("medications", { ...notTaking, clinicalStatus: "resolved" })).toEqual([
      "medication-status-mismatch",
    ]);
    expect(
      contentIssues("conditions", { title: "Asthma", clinicalStatus: "active", resolvedAt: "2026-01-01" }),
    ).toEqual(["resolved-while-active"]);
    expect(
      contentIssues("results", { title: "Urine dip", observations: [{ name: "Protein", valueText: " " }] }),
    ).toEqual(["observation-without-value"]);
    expect(describeDosage(med)).toBe("500 mg");
    expect(medicationStatus({ clinicalStatus: "inactive" })).toBe("stopped");
    expect(medicationStatus(med)).toBe("active");
  });

  it("accepts clinical dates only as ISO dates or date-times", () => {
    const valid = Schema.is(ClinicalDate);
    expect(valid("2026-09-01")).toBe(true);
    expect(valid("2026-09-01T08:30:00.000Z")).toBe(true);
    // A mistyped year in a browser date field, an impossible day, and free text are refused.
    expect(valid("60901-02-02")).toBe(false);
    expect(valid("2026-02-30")).toBe(false);
    expect(valid("last spring")).toBe(false);
    expect(Schema.is(RecordContent)({ title: "Asthma", onsetAt: "2026-09-01" })).toBe(true);
    expect(Schema.is(RecordContent)({ title: "Asthma", onsetAt: "60901-02-02" })).toBe(false);
  });

  it("marks coded-category entries without a code as uncoded", () => {
    expect(isUncoded("medications", {})).toBe(true);
    expect(isUncoded("medications", { code: { system: CODE_SYSTEMS.rxnorm, code: "6809" } })).toBe(false);
    expect(isUncoded("encounters", {})).toBe(false);
    const order = { kind: "imaging", title: "Chest X-ray", instructions: "PA and lateral" } as const;
    expect(isUncoded("care-plan", { order })).toBe(true);
    expect(isUncoded("care-plan", { order, code: { system: CODE_SYSTEMS.snomed, code: "399208008" } })).toBe(false);
  });
});
