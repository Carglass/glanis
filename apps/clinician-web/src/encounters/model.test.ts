import type { NoteTemplate, RoomingInput } from "@glanis/api-contract";
import { computeBmi, MAX_NOTE_SECTIONS, MedicationReconciliationItem, signOffBlockers } from "@glanis/api-contract";
import { RecordId, VersionId } from "@glanis/domain";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { put } from "../clinical/optional";
import {
  addDiagnosis,
  ageBand,
  allergyReviewConsistent,
  applyTemplate,
  availableActions,
  capabilitiesFor,
  documentationEditable,
  EMPTY_DOCUMENTATION,
  formatAge,
  isStopping,
  makePrimary,
  parseVital,
  pendingOutputs,
  reconciliationItem,
  removeDiagnosis,
  reviewAllergy,
  roomingGaps,
  sameJson,
  setNoKnownAllergies,
  startFrom,
  templateFits,
  toggleStop,
  vitalInput,
  vitalScale,
  vitalShown,
} from "./model";

const rid = (id: string) => RecordId.make(id);

const soap: NoteTemplate = {
  id: "builtin-soap",
  name: "SOAP",
  visitType: null,
  sections: [
    { key: "subjective", title: "Subjective", required: true, defaultText: "" },
    { key: "objective", title: "Objective", required: false, defaultText: ".vitals" },
    { key: "assessment", title: "Assessment", required: true, defaultText: "" },
    { key: "plan", title: "Plan", required: false, defaultText: "" },
  ],
  phrases: [],
  builtin: true,
  updatedAt: null,
};

const rooming: RoomingInput = {
  chiefComplaint: "Cough",
  vitals: { systolicMmHg: 120, diastolicMmHg: 80, heartRateBpm: 70 },
  medicationReconciliation: [],
  allergyReview: { state: "reviewed", items: [], added: [{ title: "Penicillin" }] },
};

const icd = (code: string, title = code) => ({
  code: { system: "http://hl7.org/fhir/sid/icd-10", code, display: title },
  title,
  addToProblemList: false,
});

describe("roles and lifecycle", () => {
  it("follows the contract's role table", () => {
    expect(capabilitiesFor("receptionist")).toMatchObject({ viewTracker: false, viewEncounter: false });
    expect(capabilitiesFor("admin")).toMatchObject({ viewTracker: true, viewEncounter: false, sign: false });
    expect(capabilitiesFor("nurse")).toMatchObject({ room: true, document: false, sign: false });
    expect(capabilitiesFor("physician")).toMatchObject({ room: true, document: true, sign: true, addendum: true });
    expect(capabilitiesFor("billing")).toMatchObject({ viewTracker: false, cancelIn: [] });
  });

  it("offers each action only in its status and to its roles", () => {
    const nurse = capabilitiesFor("nurse");
    const doc = capabilitiesFor("physician");
    expect(availableActions("arrived", nurse)).toEqual(["completeRooming", "cancel"]);
    expect(availableActions("roomed", nurse)).toEqual(["cancel"]);
    expect(availableActions("in_progress", nurse)).toEqual([]);
    expect(availableActions("roomed", doc)).toEqual(["startVisit", "cancel"]);
    expect(availableActions("in_progress", doc)).toEqual(["sign", "cancel"]);
    expect(availableActions("signed", doc)).toEqual(["addendum"]);
    expect(availableActions("cancelled", doc)).toEqual([]);
    expect(documentationEditable("signed", doc)).toBe(false);
    expect(documentationEditable("in_progress", doc)).toBe(true);
    expect(documentationEditable("in_progress", nurse)).toBe(false);
  });
});

describe("vitals", () => {
  it("holds each invalid prefix locally until it can be encoded", () => {
    expect(["1", "12", "12.", "120", ""].map((text) => vitalInput("systolicMmHg", text))).toEqual([
      "range",
      "range",
      "invalid",
      120,
      undefined,
    ]);
  });
  it("takes US customary entry and stores metric at full precision", () => {
    expect(vitalInput("temperatureC", "98.6", "us-customary")).toBeCloseTo(37, 10);
    expect(vitalInput("heightCm", "70", "us-customary")).toBe(177.8);
    expect(vitalInput("weightKg", "180", "us-customary")).toBeCloseTo(81.6466266, 6);
    // 98.6 is a plausible °F but not a °C.
    expect(vitalInput("temperatureC", "98.6", "metric")).toBe("range");
    // Unconverted vitals read the same in both systems.
    expect(vitalInput("heartRateBpm", "72", "us-customary")).toBe(72);
  });
  it("shows stored vitals in the clinic's units without touching what is stored", () => {
    expect(vitalShown("heightCm", 180, "us-customary")).toBe("70.9");
    expect(vitalShown("heightCm", 180.25, "metric")).toBe("180.25");
    expect(vitalScale("temperatureC", "us-customary")).toEqual({ min: "77", max: "113", unit: "°F" });
    expect(vitalScale("systolicMmHg", "us-customary")).toEqual({ min: "40", max: "300", unit: null });
  });
  it("computes BMI to one decimal only with height and weight", () => {
    expect(computeBmi(180, 81)).toBe(25);
    expect(computeBmi(165, 70)).toBe(25.7);
    expect(computeBmi(165, undefined)).toBeNull();
  });

  it("parses inputs and clears keys instead of storing undefined", () => {
    expect(parseVital(" 37,5 ")).toBe(37.5);
    expect(parseVital("")).toBeUndefined();
    expect(parseVital("12a")).toBe("invalid");
    expect(Object.keys(put({ heightCm: 170, weightKg: 60 }, "weightKg", undefined))).toEqual(["heightCm"]);
  });
});

describe("rooming", () => {
  it("encodes a new reconciliation and one whose optional note was cleared", () => {
    const med = { recordId: rid("m1"), versionId: VersionId.make("v1"), title: "Medication" };
    const encode = Schema.encodeSync(MedicationReconciliationItem);
    const item = reconciliationItem(med, "stopped", "Stopped yesterday");
    expect(encode(reconciliationItem(med, "taking"))).toEqual({ ...med, status: "taking" });
    expect(encode(reconciliationItem(item, item.status, ""))).toEqual({ ...med, status: "stopped" });
  });
  it("lists gaps: chief complaint, vitals, unreconciled medications, allergy review", () => {
    expect(roomingGaps(rooming, { medications: [], allergies: [] })).toEqual([]);
    const bare: RoomingInput = {
      chiefComplaint: " ",
      vitals: { systolicMmHg: 80, diastolicMmHg: 90 },
      medicationReconciliation: [
        { recordId: rid("m1"), versionId: VersionId.make("v1"), title: "Metformin", status: "taking" },
      ],
      allergyReview: { state: "not-reviewed", items: [], added: [] },
    };
    const medications = [{ recordId: rid("m1") }, { recordId: rid("m2") }];
    expect(roomingGaps(bare, { medications, allergies: [] })).toEqual([
      "chiefComplaint",
      "vitalsInvalid",
      "vitalsMissing",
      "medications",
      "allergies",
    ]);
  });

  it("makes No Known Allergies exclusive with listed allergies", () => {
    const chart = [{ recordId: rid("a1"), versionId: VersionId.make("v2"), title: "Latex" }];
    const nka = setNoKnownAllergies(rooming.allergyReview, true, chart);
    expect(nka).toEqual({
      state: "no-known-allergies",
      items: [{ recordId: "a1", versionId: "v2", title: "Latex", status: "resolved" }],
      added: [],
    });
    expect(allergyReviewConsistent(nka)).toBe(true);
    expect(allergyReviewConsistent({ ...nka, added: [{ title: "Peanut" }] })).toBe(false);
    const confirmed = reviewAllergy(nka, chart[0] as (typeof chart)[0], "confirmed");
    expect(confirmed.state).toBe("reviewed");
    expect(setNoKnownAllergies(nka, false, chart).items[0]?.status).toBe("confirmed");
  });
});

describe("allergy review", () => {
  const chart = {
    medications: [],
    allergies: [
      { recordId: rid("a1"), versionId: VersionId.make("v1"), title: "Penicillin" },
      { recordId: rid("a2"), versionId: VersionId.make("v2"), title: "Latex" },
    ],
  };
  const [penicillin, latex] = chart.allergies as [(typeof chart.allergies)[number], (typeof chart.allergies)[number]];
  const gaps = (allergyReview: RoomingInput["allergyReview"], on = chart) =>
    roomingGaps({ ...rooming, allergyReview }, on);
  const none = { state: "not-reviewed", items: [], added: [] } as const;

  it("is done only once every chart allergy has an answer", () => {
    const one = reviewAllergy(none, penicillin, "confirmed");
    expect(one.items.map((i) => i.recordId)).toEqual(["a1"]);
    expect(gaps(one)).toEqual(["allergies"]);
    expect(gaps({ ...none, state: "reviewed", added: [{ title: "Peanut" }] })).toEqual(["allergies"]);
    expect(gaps(reviewAllergy(one, latex, "resolved"))).toEqual([]);
    expect(gaps(setNoKnownAllergies(none, true, chart.allergies))).toEqual([]);
  });

  it("asks again for an allergy amended or added since its review", () => {
    const amended = { ...chart, allergies: [penicillin, { ...latex, versionId: VersionId.make("v3") }] };
    const all = reviewAllergy(reviewAllergy(none, penicillin, "confirmed"), latex, "confirmed");
    expect(gaps(all, amended)).toEqual(["allergies"]);
    expect(gaps(setNoKnownAllergies(none, true, [penicillin]))).toEqual(["allergies"]);
  });

  it("needs No Known Allergies or a new allergy when the chart lists none", () => {
    const empty = { medications: [], allergies: [] };
    const nka = setNoKnownAllergies(none, true, []);
    expect(gaps(none, empty)).toEqual(["allergies"]);
    expect(gaps(nka, empty)).toEqual([]);
    expect(gaps(setNoKnownAllergies(nka, false, []), empty)).toEqual(["allergies"]);
    expect(gaps({ ...none, state: "reviewed", added: [{ title: "Peanut" }] }, empty)).toEqual([]);
  });
});

describe("documentation", () => {
  it("applies a template without dropping text", () => {
    const doc = {
      ...EMPTY_DOCUMENTATION,
      sections: [
        { key: "subjective", title: "S", text: "Cough for 3 days" },
        { key: "hpi", title: "HPI", text: "Started after travel" },
        { key: "empty", title: "Empty", text: "" },
      ],
    };
    const applied = applyTemplate(doc, soap);
    expect(applied.templateId).toBe("builtin-soap");
    expect(applied.sections.map((s) => s.key)).toEqual(["subjective", "objective", "assessment", "plan", "hpi"]);
    expect(applied.sections[0]?.text).toBe("Cough for 3 days");
  });

  it("refuses a template switch that would push written sections past the limit", () => {
    const full = {
      ...EMPTY_DOCUMENTATION,
      sections: Array.from({ length: MAX_NOTE_SECTIONS }, (_, i) => ({ key: `k${i}`, title: `K${i}`, text: "x" })),
    };
    const one: NoteTemplate = {
      ...soap,
      id: "one",
      sections: [{ key: "other", title: "Other", required: false, defaultText: "" }],
    };
    expect(templateFits(full, one)).toBe(false);
    expect(
      templateFits(full, { ...one, sections: [{ key: "k0", title: "K0", required: false, defaultText: "" }] }),
    ).toBe(true);
  });

  it("lays out a note rooming already seeded, keeping the seed and expanding the defaults", () => {
    const seeded = {
      ...EMPTY_DOCUMENTATION,
      templateId: "builtin-soap",
      sections: [{ key: "subjective", title: "Subjective", text: "Cough" }],
    };
    const applied = applyTemplate(seeded, soap, (t) => t.replace(".vitals", "BP 120/80 mmHg"));
    expect(applied.sections).toEqual([
      { key: "subjective", title: "Subjective", text: "Cough" },
      { key: "objective", title: "Objective", text: "BP 120/80 mmHg" },
      { key: "assessment", title: "Assessment", text: "" },
      { key: "plan", title: "Plan", text: "" },
    ]);
    expect(signOffBlockers(rooming, applied, soap)).toEqual(["diagnosis", "section:assessment"]);
  });

  it("keeps exactly one primary diagnosis", () => {
    let doc = addDiagnosis(EMPTY_DOCUMENTATION, icd("J20.9"));
    doc = addDiagnosis(doc, icd("R05"));
    doc = addDiagnosis(doc, icd("R05"));
    expect(doc.diagnoses.map((d) => d.primary)).toEqual([true, false]);
    doc = makePrimary(doc, 1);
    expect(doc.diagnoses.map((d) => d.primary)).toEqual([false, true]);
    doc = removeDiagnosis(doc, 1);
    expect(doc.diagnoses.map((d) => [d.code.code, d.primary])).toEqual([["J20.9", true]]);
  });

  it("computes the node's pre-sign missing keys", () => {
    const empty = applyTemplate(EMPTY_DOCUMENTATION, soap);
    expect(signOffBlockers({ ...rooming, chiefComplaint: "" }, empty, soap)).toEqual([
      "chief-complaint",
      "diagnosis",
      "section:subjective",
      "section:assessment",
    ]);
    const done = addDiagnosis(
      {
        ...empty,
        sections: empty.sections.map((s) => ({ ...s, text: ["subjective", "assessment"].includes(s.key) ? "x" : "" })),
      },
      icd("J20.9"),
    );
    expect(signOffBlockers(rooming, done, soap)).toEqual([]);
    const uncoded = addDiagnosis(done, { ...icd(""), code: { system: "", code: "" } });
    expect(signOffBlockers(rooming, { ...uncoded, diagnoses: uncoded.diagnoses.slice(1) }, soap)).toEqual([
      "diagnosis",
    ]);
  });

  it("previews what signing publishes", () => {
    const doc = {
      ...addDiagnosis(EMPTY_DOCUMENTATION, { ...icd("E11", "Type 2 diabetes"), addToProblemList: true }),
      medicationChanges: [{ action: "start" as const, title: "Metformin 500 mg" }],
      carePlan: "Recheck in 3 months",
      orders: [{ kind: "lab" as const, title: "Test order", instructions: "Once" }],
    };
    const out = pendingOutputs(rooming, doc, undefined).map((o) => `${o.category}: ${o.display}`);
    expect(out).toEqual([
      "encounters: Visit note",
      "vitals: BP 120/80 mmHg, HR 70 bpm",
      "conditions: New problem: Type 2 diabetes",
      "medications: Start: Metformin 500 mg",
      "allergies: New allergy: Penicillin",
      "care-plan: lab: Test order — Once",
      "care-plan: Care plan",
    ]);
  });

  it("labels each published item and gives the note the union of item labels", () => {
    const doc = {
      ...addDiagnosis(EMPTY_DOCUMENTATION, {
        ...icd("F41.1", "Generalized anxiety disorder"),
        addToProblemList: true,
        labels: ["mental-health" as const],
      }),
      medicationChanges: [{ action: "start" as const, title: "Naltrexone", labels: ["substance-use" as const] }],
      orders: [{ kind: "lab" as const, title: "HIV screen", instructions: "Consented", labels: ["hiv-sti" as const] }],
    };
    const labels = Object.fromEntries(
      pendingOutputs(rooming, doc, undefined).map((o) => [`${o.category}: ${o.display}`, o.labels]),
    );
    expect(labels["encounters: Visit note"]).toEqual(["mental-health", "substance-use", "hiv-sti"]);
    expect(labels["care-plan: lab: HIV screen — Consented"]).toEqual(["hiv-sti"]);
    expect(labels["conditions: New problem: Generalized anxiety disorder"]).toEqual(["mental-health"]);
    expect(labels["medications: Start: Naltrexone"]).toEqual(["substance-use"]);
    expect(labels["vitals: BP 120/80 mmHg, HR 70 bpm"]).toBeUndefined();
  });
});

describe("tracker", () => {
  it("bands and formats ages", () => {
    expect(ageBand(3600)).toBe("today");
    expect(ageBand(2 * 86_400)).toBe("overdue");
    expect(ageBand(4 * 86_400)).toBe("stale");
    expect(formatAge(12 * 60)).toBe("12m");
    expect(formatAge(65 * 60)).toBe("1h 05m");
    expect(formatAge(3 * 86_400 + 2 * 3600)).toBe("3d 2h");
  });

  it("compares JSON structurally, ignoring key order and undefined", () => {
    expect(sameJson({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1, d: undefined })).toBe(true);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });
});

it("replaces a stale medication stop only after reviewing the new version", () => {
  const med = {
    recordId: rid("m"),
    versionId: VersionId.make("v1"),
    category: "medications" as const,
    title: "Example",
  };
  const updated = { ...med, versionId: VersionId.make("v2") };
  const staged = toggleStop(EMPTY_DOCUMENTATION, med);
  expect(isStopping(staged, updated)).toBe(false);
  const replaced = toggleStop(staged, updated);
  expect(isStopping(replaced, updated)).toBe(true);
  expect(replaced.medicationChanges).toHaveLength(1);
  expect(toggleStop(replaced, updated).medicationChanges).toEqual([]);
});

describe("medication starts", () => {
  const draft = {
    title: "Metformin",
    code: { system: "http://www.nlm.nih.gov/research/umls/rxnorm", code: "6809", display: "Metformin" },
    dose: "500",
    unit: "mg",
    route: "26643006",
    frequency: "BID",
    asNeeded: false,
    instructions: " With meals ",
  };
  it("builds a coded start with structured dosage", () => {
    expect(startFrom(draft)).toEqual({
      action: "start",
      title: "Metformin",
      code: draft.code,
      dose: { value: 500, unit: "mg" },
      route: expect.objectContaining({ code: "26643006" }),
      frequency: expect.objectContaining({ code: "BID" }),
      instructions: "With meals",
    });
  });
  it("leaves out what was not entered and refuses a dose that is not a positive number", () => {
    const { code: _, ...uncoded } = draft;
    expect(startFrom({ ...uncoded, dose: "", route: "", frequency: "", instructions: "" })).toEqual({
      action: "start",
      title: "Metformin",
    });
    expect(startFrom({ ...draft, dose: "0" })).toBeNull();
    expect(startFrom({ ...draft, dose: "abc" })).toBeNull();
    expect(startFrom({ ...draft, dose: "2,5" })?.dose).toEqual({ value: 2.5, unit: "mg" });
    expect(startFrom({ ...draft, dose: "0,125" })?.dose).toEqual({ value: 0.125, unit: "mg" });
    // One thousand or one: the clinician must say which.
    expect(startFrom({ ...draft, dose: "1,000" })).toBeNull();
  });
});
