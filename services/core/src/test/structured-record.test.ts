import { CODE_SYSTEMS, OrganizationId } from "@glanis/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAudit } from "../repos/audit";
import { orgRead } from "../services/context";
import { STARTER_CATALOG } from "../terminology/catalog";
import { catalogProvider, rank } from "../terminology/search";
import { startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const physician = () => t.clinician("dev-brandt");
const nurse = () => t.clinician("dev-moreau");
const admin = () => t.clinician("dev-admin");
const desk = () => t.clinician("dev-desk");

/** A registered patient with a walk-in visit, roomed with `rooming` and ready for documentation. */
async function roomedVisit(rooming: Record<string, unknown> = {}) {
  const { subject } = await desk().clinician.registerPatient({
    payload: { displayName: "Ines Coded", birthDate: "1975-03-14" },
  });
  const type = await admin().scheduling.createAppointmentType({
    payload: { name: "Visit", active: true, durationMinutes: 20, patientBookable: false, noteTemplateId: null },
  });
  const { encounterId } = await desk().scheduling.walkIn({
    payload: {
      submissionId: crypto.randomUUID(),
      subject,
      appointmentTypeId: type.id,
      clinicianId: "clin-brandt" as never,
      reasonForVisit: "Review",
    },
  });
  const params = { encounterId };
  const arrived = await nurse().encounters.get({ params });
  const saved = await nurse().encounters.saveRooming({
    params,
    payload: {
      expectedRevision: arrived.revision,
      rooming: {
        chiefComplaint: "Review",
        vitals: { temperatureC: 37, weightKg: 68.0388555, heightCm: 177.8 },
        medicationReconciliation: [],
        allergyReview: { state: "not-reviewed", items: [], added: [] },
        ...rooming,
      },
    },
  });
  const roomed = await nurse().encounters.completeRooming({ params, payload: { expectedRevision: saved.revision } });
  return { subject, params, roomed };
}

const signDraft = async (subject: string, payload: { category: string; labels?: string[]; content: object }) => {
  const c = physician().clinician;
  const d = await c.createDraft({
    params: { subject: subject as never },
    payload: { clientDraftId: globalThis.crypto.randomUUID(), labels: [], ...payload } as never,
  });
  return c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
};

describe("terminology search", () => {
  it("searches the code systems of the clinic's region and ranks exact codes first", async () => {
    const eu = await physician().terminology.search({ params: { domain: "condition" }, query: { q: "diabetes" } });
    expect(new Set(eu.concepts.map((c) => c.system))).toEqual(new Set([CODE_SYSTEMS.icd10, CODE_SYSTEMS.snomed]));
    expect(eu.concepts[0]?.system).toBe(CODE_SYSTEMS.icd10);

    await admin().terminology.putClinicalSettings({
      payload: { terminologyRegion: "us", unitSystem: "us-customary", resultRelease: "immediate", resultHoldDays: 3 },
    });
    const us = await physician().terminology.search({ params: { domain: "condition" }, query: { q: "J45.909" } });
    expect(us.concepts[0]).toMatchObject({ system: CODE_SYSTEMS.icd10cm, code: "J45.909", display: "Asthma" });
    const meds = await physician().terminology.search({ params: { domain: "medication" }, query: { q: "metf" } });
    expect(meds.concepts).toEqual([
      { system: CODE_SYSTEMS.rxnorm, code: "6809", display: "Metformin", allergenCategory: "medication" },
    ]);
    const allergens = await nurse().terminology.search({ params: { domain: "substance" }, query: { q: "peanut" } });
    expect(allergens.concepts[0]).toMatchObject({ code: "256349002", allergenCategory: "food" });
    const labs = await nurse().terminology.search({ params: { domain: "lab" }, query: { q: "hba1c" } });
    expect(labs.concepts[0]).toMatchObject({ system: CODE_SYSTEMS.loinc, code: "4548-4", unit: "%" });
  });

  it("is for clinical staff only", async () => {
    await expect(
      desk().terminology.search({ params: { domain: "condition" }, query: { q: "asthma" } }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("matches every query word as a word prefix, and only matching entries", () => {
    const provider = catalogProvider(STARTER_CATALOG);
    expect(provider.search("eu", "condition", "high blood").map((c) => c.display)).toContain("Essential hypertension");
    expect(provider.search("eu", "condition", "zzzz")).toEqual([]);
    const entry = { system: "s", code: "E11.9", display: "Type 2 diabetes mellitus", synonyms: [], domains: [] };
    expect(rank(entry, "e119")).toBe(100);
    expect(rank(entry, "E11")).toBe(80);
    expect(rank(entry, "type 2")).toBe(60);
    expect(rank(entry, "diab mell")).toBe(40);
  });
});

describe("clinical settings", () => {
  it("defaults to the international baseline in metric, and only an admin changes them", async () => {
    expect(await desk().terminology.clinicalSettings()).toEqual({
      terminologyRegion: "eu",
      unitSystem: "metric",
      resultRelease: "immediate",
      resultHoldDays: 3,
      updatedAt: null,
    });
    await expect(
      physician().terminology.putClinicalSettings({
        payload: { terminologyRegion: "us", unitSystem: "metric", resultRelease: "immediate", resultHoldDays: 3 },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const saved = await admin().terminology.putClinicalSettings({
      payload: {
        terminologyRegion: "us",
        unitSystem: "us-customary",
        resultRelease: "clinician-review",
        resultHoldDays: 5,
      },
    });
    expect(await nurse().terminology.clinicalSettings()).toEqual(saved);
    const audit = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    expect(audit.at(-1)).toMatchObject({
      type: "clinical-settings-updated",
      details: {
        terminologyRegion: "us",
        unitSystem: "us-customary",
        resultRelease: "clinician-review",
        resultHoldDays: 5,
      },
    });
  });
});

describe("structured sign-off", () => {
  it("publishes coded, structured, individually labelled records from a visit", async () => {
    await admin().terminology.putClinicalSettings({
      payload: { terminologyRegion: "us", unitSystem: "us-customary", resultRelease: "immediate", resultHoldDays: 3 },
    });
    const { subject } = await roomedVisit();
    const med = await signDraft(subject, {
      category: "medications",
      content: {
        title: "Sertraline",
        code: { system: CODE_SYSTEMS.rxnorm, code: "36437" },
        clinicalStatus: "active",
        medication: { status: "active", source: "external", prescriber: "Dr Outside" },
      },
    });
    const problem = await signDraft(subject, {
      category: "conditions",
      content: { title: "Migraine", code: { system: CODE_SYSTEMS.icd10cm, code: "G43.909" }, clinicalStatus: "active" },
    });
    // A later visit, so reconciliation can name the records signed above.
    const { params, roomed } = await (async () => {
      const type = await admin().scheduling.createAppointmentType({
        payload: { name: "Follow-up", active: true, durationMinutes: 20, patientBookable: false, noteTemplateId: null },
      });
      const { encounterId } = await desk().scheduling.walkIn({
        payload: {
          submissionId: crypto.randomUUID(),
          subject,
          appointmentTypeId: type.id,
          clinicianId: "clin-brandt" as never,
          reasonForVisit: "Mood",
        },
      });
      const p = { encounterId };
      const arrived = await nurse().encounters.get({ params: p });
      const saved = await nurse().encounters.saveRooming({
        params: p,
        payload: {
          expectedRevision: arrived.revision,
          rooming: {
            chiefComplaint: "Mood",
            vitals: { temperatureC: 37 },
            medicationReconciliation: [
              {
                recordId: med.header.body.recordId,
                versionId: med.header.body.versionId,
                title: "Sertraline",
                status: "not-taking-as-prescribed",
                note: "Skips doses",
              },
            ],
            allergyReview: {
              state: "reviewed",
              items: [],
              added: [
                {
                  title: "Peanut",
                  code: { system: CODE_SYSTEMS.snomed, code: "256349002" },
                  type: "allergy",
                  category: "food",
                  criticality: "high",
                  reaction: "Anaphylaxis",
                  severity: "severe",
                },
              ],
            },
          },
        },
      });
      return {
        params: p,
        roomed: await nurse().encounters.completeRooming({ params: p, payload: { expectedRevision: saved.revision } }),
      };
    })();
    const draft = await physician().encounters.saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: {
          ...roomed.documentation,
          sections: roomed.documentation.sections.map((s) => ({ ...s, text: s.text || "Reviewed" })),
          diagnoses: [
            {
              code: { system: CODE_SYSTEMS.icd10cm, code: "F32.9", display: "Depression" },
              title: "Depression",
              primary: true,
              addToProblemList: true,
              onsetAt: "2026-01-10",
              labels: ["mental-health"],
            },
            {
              code: { system: CODE_SYSTEMS.icd10cm, code: "I10", display: "Essential hypertension" },
              title: "Essential hypertension",
              primary: false,
              addToProblemList: true,
            },
          ],
          problemUpdates: [
            {
              recordId: problem.header.body.recordId,
              versionId: problem.header.body.versionId,
              clinicalStatus: "resolved",
            },
          ],
          medicationChanges: [
            {
              action: "start",
              title: "Lisinopril",
              code: { system: CODE_SYSTEMS.rxnorm, code: "29046" },
              dose: { value: 10, unit: "mg" },
              route: { system: CODE_SYSTEMS.snomed, code: "26643006", display: "Oral" },
              frequency: { system: CODE_SYSTEMS.timing, code: "QD", display: "Once daily" },
              instructions: "Take in the morning",
            },
            // Long instructions fit the published dosage text (2,000 characters).
            { action: "start", title: "Herbal tea blend", instructions: "Steep for five minutes. ".repeat(70) },
          ],
          procedures: [{ title: "ECG", code: { system: CODE_SYSTEMS.snomed, code: "29303009" } }],
          orders: [
            {
              kind: "lab",
              title: "Basic metabolic panel - Serum or Plasma",
              code: { system: CODE_SYSTEMS.loinc, code: "24321-2" },
              instructions: "Fasting",
            },
            {
              kind: "prescription",
              title: "Amlodipine",
              code: { system: CODE_SYSTEMS.rxnorm, code: "17767" },
              instructions: "5 mg once daily",
            },
            { kind: "lab", title: "HIV screen", instructions: "Consented", labels: ["hiv-sti"] },
            // Prescription instructions become the medication's dosage text, up to the order's 2,000.
            { kind: "prescription", title: "Prednisolone taper", instructions: "Taper as written. ".repeat(80) },
          ],
        },
      },
    });
    const chart = await physician().encounters.clinicalSummary({ params: { subject } });
    const reviewedVersions = [...chart.allergies, ...chart.problems, ...chart.medications].map((r) => r.versionId);
    const signed = await physician().encounters.sign({
      params,
      payload: { expectedRevision: draft.revision, reviewedVersions },
    });
    const by = (category: string) => signed.published.filter((v) => v.header.body.category === category);
    const depression = by("conditions").find((v) => v.content.title === "Depression");
    const hypertension = by("conditions").find((v) => v.content.title === "Essential hypertension");
    // Item labels stay on their own record; the visit note carries every label of the visit.
    expect(depression?.header.body.labels).toEqual(["mental-health"]);
    expect(depression?.content.onsetAt).toBe("2026-01-10");
    expect(hypertension?.header.body.labels).toEqual([]);
    expect(by("encounters")[0]?.header.body.labels).toContain("mental-health");
    // Vitals stay canonical with no text in the signer's units; the note shows the clinic's unit system.
    expect(by("vitals")[0]?.content.components?.[0]).toMatchObject({ value: 37, unit: "Cel" });
    expect(by("vitals")[0]?.content.text).toBeUndefined();
    expect(by("encounters")[0]?.content.text).toContain("Temp 98.6 °F");
    const migraine = by("conditions").find((v) => v.content.title === "Migraine");
    expect(migraine?.content).toMatchObject({ clinicalStatus: "resolved", resolvedAt: roomed.arrivedAt });
    const meds = by("medications");
    expect(meds.find((v) => v.content.title === "Lisinopril")?.content).toMatchObject({
      clinicalStatus: "active",
      text: "Take in the morning",
      medication: {
        status: "active",
        source: "prescribed",
        prescriber: "Dr. Lucas Brandt",
        startedAt: roomed.arrivedAt,
        dosage: { dose: { value: 10, unit: "mg" }, text: "Take in the morning", frequency: { code: "QD" } },
      },
    });
    const tea = meds.find((v) => v.content.title === "Herbal tea blend")?.content;
    expect(tea?.code).toBeUndefined();
    expect(tea?.medication?.dosage?.text).toHaveLength(1680);
    expect(meds.find((v) => v.content.title === "Sertraline")?.content).toMatchObject({
      clinicalStatus: "active",
      medication: { status: "not-taking", source: "external", prescriber: "Dr Outside", statusReason: "Skips doses" },
    });
    expect(by("allergies")[0]?.content).toMatchObject({
      title: "Peanut",
      allergy: { type: "allergy", category: "food", criticality: "high", reaction: "Anaphylaxis", severity: "severe" },
    });
    expect(by("allergies")[0]?.content.text).toBeUndefined();
    expect(by("procedures")[0]?.content).toMatchObject({ title: "ECG", performer: "Dr. Lucas Brandt" });
    // Coded orders publish their code: the prescription as a coded medication, the lab on the care plan.
    expect(meds.find((v) => v.content.title === "Amlodipine")?.content.code).toEqual({
      system: CODE_SYSTEMS.rxnorm,
      code: "17767",
    });
    expect(by("care-plan").find((v) => v.content.order?.kind === "lab")?.content.code?.code).toBe("24321-2");
    // An order keeps its own labels on its record, and the note carries them too.
    const hiv = by("care-plan").find((v) => v.content.title === "HIV screen");
    expect(hiv?.header.body.labels).toEqual(["hiv-sti"]);
    expect(hiv?.content.order).toEqual({ kind: "lab", title: "HIV screen", instructions: "Consented" });
    expect(by("encounters")[0]?.header.body.labels).toContain("hiv-sti");
    expect(meds.find((v) => v.content.title === "Prednisolone taper")?.content.medication?.dosage?.text).toHaveLength(
      1440,
    );

    const summary = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(summary.medications.find((m) => m.title === "Sertraline")?.medication?.status).toBe("not-taking");
    expect(summary.problems.find((p) => p.title === "Depression")?.labels).toEqual(["mental-health"]);
  });

  it("refuses to sign a visit whose generated records the record format rejects", async () => {
    const { params, roomed } = await roomedVisit();
    const draft = await physician().encounters.saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: {
          ...roomed.documentation,
          sections: roomed.documentation.sections.map((s) => ({ ...s, text: s.text || "Reviewed" })),
          diagnoses: [
            {
              code: { system: CODE_SYSTEMS.icd10cm, code: "I10" },
              title: "Hypertension",
              primary: true,
              addToProblemList: false,
            },
          ],
          // A valid RFC 3339 time whose fractional seconds overrun the record's 40-character date.
          procedures: [{ title: "ECG", performedAt: "2026-02-28T12:00:00.12345678901234567890Z" }],
        },
      },
    });
    await expect(
      physician().encounters.sign({ params, payload: { expectedRevision: draft.revision, reviewedVersions: [] } }),
    ).rejects.toMatchObject({ status: 422, details: { missing: ["invalid-record"] } });
  });

  it("refuses a draft or correction whose structured fields do not fit its category", async () => {
    const { subject } = await roomedVisit();
    await expect(
      signDraft(subject, {
        category: "conditions",
        content: { title: "Asthma", medication: { status: "active", source: "prescribed" } },
      }),
    ).rejects.toMatchObject({ status: 422, details: { issues: ["medication-not-for-conditions"] } });
    const med = await signDraft(subject, {
      category: "medications",
      content: { title: "Metformin", clinicalStatus: "active", medication: { status: "active", source: "prescribed" } },
    });
    await expect(
      physician().encounters.correctRecord({
        params: { recordId: med.header.body.recordId },
        payload: {
          expectedVersionId: med.header.body.versionId,
          labels: [],
          reason: "status",
          content: { ...med.content, clinicalStatus: "inactive" },
        },
      }),
    ).rejects.toMatchObject({ status: 422, details: { issues: ["medication-status-mismatch"] } });
  });

  it("summarizes results and imaging together, flagging abnormal observations", async () => {
    const { subject } = await roomedVisit();
    await signDraft(subject, {
      category: "results",
      content: {
        title: "HbA1c",
        effectiveAt: "2026-03-01",
        observations: [
          {
            name: "Hemoglobin A1c",
            code: { system: CODE_SYSTEMS.loinc, code: "4548-4" },
            value: 8.1,
            unit: "%",
            referenceRange: { high: 5.7 },
          },
        ],
      },
    });
    await signDraft(subject, {
      category: "imaging",
      content: {
        title: "Chest X-ray",
        effectiveAt: "2026-03-02",
        text: "No acute findings.",
        imaging: { modality: { system: CODE_SYSTEMS.dicom, code: "DX" }, bodySite: "Chest", reportStatus: "final" },
      },
    });
    const summary = await nurse().encounters.clinicalSummary({ params: { subject } });
    expect(summary.recentResults.map((r) => [r.title, r.abnormal])).toEqual([
      ["Chest X-ray", undefined],
      ["HbA1c", true],
    ]);
  });
});
