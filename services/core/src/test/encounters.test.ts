import type { DocumentationInput, RoomingInput } from "@glanis/api-contract";
import { ClinicianId, findChainBreak, OrganizationId, Subject, VersionId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coreCrypto } from "../crypto/node";
import { listAudit } from "../repos/audit";
import { readFeed } from "../repos/feed";
import { signOff } from "../services/clinical";
import { nowIso, orgRead, orgTransaction } from "../services/context";
import { retractRecord } from "../services/encounters/amendments";
import { openEncounterAtCheckIn } from "../services/encounters/check-in";
import { signEncounter } from "../services/encounters/signing";
import {
  cancel as cancelAppointment,
  checkIn as checkInAppointment,
  markNoShow,
  reschedule,
  walkIn,
} from "../services/scheduling";
import { openMemoryWallet, runAdminPostgresSql, startTestNode, type TestNode } from "./testing";

const ORG = OrganizationId.make("org-northside");

let t: TestNode;
beforeEach(async () => {
  t = await startTestNode();
});
afterEach(() => t.close());

const physician = () => t.clinician("dev-brandt").encounters;
const nurse = () => t.clinician("dev-moreau").encounters;
const desk = () => t.clinician("dev-desk").encounters;
const admin = () => t.clinician("dev-admin").encounters;

const checkIn = (
  subject: string,
  opts: { appointmentId?: string | null; visitType?: string | null; reason?: string | null } = {},
) =>
  t.node.runEffect(
    orgTransaction(
      ORG,
      Effect.flatMap(nowIso, (at) =>
        openEncounterAtCheckIn({
          organizationId: ORG,
          subject: Subject.make(subject),
          appointmentId: opts.appointmentId === undefined ? `appt-${subject}` : opts.appointmentId,
          clinicianId: ClinicianId.make("clin-brandt"),
          visitType: opts.visitType ?? null,
          reasonForVisit: opts.reason ?? null,
          source: "front-desk",
          actor: { kind: "clinician", id: "clin-desk" },
          at,
        }),
      ),
    ),
  );

/** A Northside patient with an active medication, an allergy and a problem signed before the visit. */
async function patientWithHistory(displayName = "Maya Lind") {
  const c = t.clinician("dev-brandt").clinician;
  const patient = await c.registerPatient({ payload: { displayName, birthDate: "1980-04-02" } });
  const records: Record<string, string> = {};
  for (const [category, title] of [
    ["medications", "Lisinopril 10 mg"],
    ["medications", "Atorvastatin 20 mg"],
    ["allergies", "Penicillin"],
    ["conditions", "Hypertension"],
  ] as const) {
    const d = await c.createDraft({
      params: { subject: patient.subject },
      payload: {
        clientDraftId: globalThis.crypto.randomUUID(),
        category,
        labels: title === "Atorvastatin 20 mg" ? ["mental-health"] : [],
        content: { title, clinicalStatus: "active", ...(category === "medications" ? { text: "Daily" } : {}) },
      },
    });
    const v = await c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    records[title] = v.header.body.recordId;
  }
  return { subject: patient.subject, records };
}

const auditTypes = async () =>
  (await t.node.runEffect(orgRead(ORG, listAudit(ORG)))).map((e) => ({ type: e.type, details: e.details }));

const documentation = (overrides: Partial<DocumentationInput> = {}): DocumentationInput => ({
  templateId: "builtin-soap",
  sections: [
    { key: "subjective", title: "Subjective", text: "Cough for 3 days." },
    { key: "objective", title: "Objective", text: "Lungs clear." },
    { key: "assessment", title: "Assessment", text: "Viral bronchitis." },
    { key: "plan", title: "Plan", text: "Supportive care." },
  ],
  diagnoses: [
    {
      code: { system: "http://hl7.org/fhir/sid/icd-10", code: "J20.9", display: "Acute bronchitis" },
      title: "Acute bronchitis",
      primary: true,
      addToProblemList: true,
    },
  ],
  problemUpdates: [],
  medicationChanges: [],
  procedures: [],
  carePlan: "Fluids, rest, return if fever persists.",
  labels: [],
  ...overrides,
});

describe("encounters", () => {
  it("rechecks the authenticated role inside the sign and retraction transactions", async () => {
    const stale = {
      kind: "clinician" as const,
      organizationId: ORG,
      clinicianId: ClinicianId.make("clin-desk"),
      displayName: "Desk",
      role: "physician",
    };
    await expect(t.node.runEffect(signEncounter(stale, "missing", 1))).rejects.toThrow(/Staff authorization changed/);
    await expect(t.node.runEffect(signOff(stale, "missing", "rev" as never))).rejects.toThrow(
      /Staff authorization changed/,
    );
    // A desk account suspended after admission cannot check a patient in.
    const desk = { ...stale, clinicianId: ClinicianId.make("clin-suspended"), role: "receptionist" };
    const walkInput = {
      subject: "missing",
      clinicianId: "clin-brandt",
      appointmentTypeId: "visit",
      reasonForVisit: null,
    };
    await expect(t.node.runEffect(walkIn(desk, walkInput as never, null as never))).rejects.toThrow(
      /Staff authorization changed/,
    );
    await expect(
      t.node.runEffect(checkInAppointment(desk, "missing", { expectedRevision: 1 } as never, null as never)),
    ).rejects.toThrow(/Staff authorization changed/);
    for (const write of [
      reschedule(desk, "missing", {
        expectedRevision: 1,
        start: new Date(Date.now() + 3_600_000).toISOString(),
      } as never),
      cancelAppointment(desk, "missing", { expectedRevision: 1, reason: "x" } as never),
      markNoShow(desk, "missing", { expectedRevision: 1 } as never),
    ])
      await expect(t.node.runEffect(write)).rejects.toThrow(/Staff authorization changed/);
    await expect(
      t.node.runEffect(retractRecord(stale, "missing", { status: "retracted-wrong-patient", reason: "test" })),
    ).rejects.toThrow(/Staff authorization changed/);
  });
  it("rolls back publication when the final encounter update fails", async () => {
    const { subject } = await patientWithHistory();
    const { encounterId } = await checkIn(subject, { reason: "Test" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const visit = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    // This constraint fails only after the visit outputs have been inserted.
    const failure = "ADD CONSTRAINT fail_final_write CHECK (status <> 'signed')";
    if (t.schema && process.env.TEST_DATABASE_URL) {
      await runAdminPostgresSql(process.env.TEST_DATABASE_URL, [`ALTER TABLE ${t.schema}.encounters ${failure}`]);
    } else {
      await t.node.runEffect(
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`ALTER TABLE encounters ${failure}`)),
      );
    }
    const feed = () => t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)));
    const previous = await feed();
    await expect(physician().sign({ params, payload: { expectedRevision: visit.revision } })).rejects.toMatchObject({
      status: 502,
    });
    expect(await feed()).toEqual(previous);
    expect((await physician().get({ params })).status).toBe("in_progress");
    const chart = await t.clinician("dev-brandt").clinician.chart({ params: { subject } });
    expect(chart.records.some((r) => r.content.encounterId === encounterId)).toBe(false);
  });

  it("runs check-in → rooming → documentation → atomic sign-off → addendum", async () => {
    const { subject, records } = await patientWithHistory();
    const opened = await checkIn(subject, { reason: "Cough" });
    expect(opened.created).toBe(true);
    // A retried check-in for the same appointment returns the same encounter.
    expect(await checkIn(subject, { reason: "Cough" })).toEqual({ encounterId: opened.encounterId, created: false });
    const encounterId = opened.encounterId;

    // Tracker: admins and clinicians see open encounters without clinical content.
    const tracked = await admin().tracker();
    expect(tracked.encounters).toHaveLength(1);
    expect(tracked.encounters[0]).toMatchObject({ id: encounterId, status: "arrived", patientName: "Maya Lind" });
    expect(JSON.stringify(tracked)).not.toContain("Cough");
    await expect(desk().tracker()).rejects.toMatchObject({ status: 403 });
    await expect(desk().get({ params: { encounterId } })).rejects.toMatchObject({ status: 403 });
    await expect(admin().get({ params: { encounterId } })).rejects.toMatchObject({ status: 403 });

    let e = await nurse().get({ params: { encounterId } });
    expect(e).toMatchObject({ status: "arrived", revision: 1, rooming: { chiefComplaint: "Cough" } });

    const reviewed = await physician().clinicalSummary({ params: { subject } });
    const version = (title: string) => {
      const entry = [...reviewed.allergies, ...reviewed.problems, ...reviewed.medications].find(
        (r) => r.title === title,
      );
      if (!entry) throw new Error("Missing chart entry");
      return entry.versionId;
    };
    // Rooming: structured vitals with a computed BMI, med reconciliation and allergy review.
    const rooming: RoomingInput = {
      chiefComplaint: "Cough for 3 days",
      vitals: {
        systolicMmHg: 128,
        diastolicMmHg: 82,
        heartRateBpm: 76,
        temperatureC: 37.4,
        heightCm: 170,
        weightKg: 72,
      },
      medicationReconciliation: [
        {
          recordId: records["Lisinopril 10 mg"] as never,
          versionId: version("Lisinopril 10 mg"),
          title: "Lisinopril 10 mg",
          status: "taking",
        },
        {
          recordId: records["Atorvastatin 20 mg"] as never,
          versionId: version("Atorvastatin 20 mg"),
          title: "Incorrect submitted title",
          status: "stopped",
          note: "muscle aches",
        },
      ],
      allergyReview: {
        state: "reviewed",
        items: [
          {
            recordId: records.Penicillin as never,
            versionId: version("Penicillin"),
            title: "Penicillin",
            status: "confirmed",
          },
        ],
        added: [{ title: "Latex", reaction: "Rash", severity: "mild" }],
      },
    };
    e = await nurse().saveRooming({ params: { encounterId }, payload: { expectedRevision: 1, rooming } });
    expect(e.revision).toBe(2);
    expect(e.rooming.vitals.bmi).toBe(24.9);
    expect(e.rooming.medicationReconciliation[1]?.title).toBe("Atorvastatin 20 mg");
    // An identical retry with the old revision is acknowledged; a different stale save is refused.
    expect(
      (await nurse().saveRooming({ params: { encounterId }, payload: { expectedRevision: 1, rooming } })).revision,
    ).toBe(2);
    await expect(
      nurse().saveRooming({
        params: { encounterId },
        payload: { expectedRevision: 1, rooming: { ...rooming, chiefComplaint: "Other" } },
      }),
    ).rejects.toMatchObject({ status: 409 });

    e = await nurse().completeRooming({ params: { encounterId }, payload: { expectedRevision: 2 } });
    expect(e.status).toBe("roomed");
    expect(e.roomedAt).not.toBeNull();
    // The chief complaint seeds the visit note.
    expect(e.documentation.sections[0]).toMatchObject({ key: "subjective", text: "Cough for 3 days" });

    // Nurses cannot document or sign.
    await expect(
      nurse().saveDocumentation({
        params: { encounterId },
        payload: { expectedRevision: e.revision, documentation: documentation() },
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Pre-sign validation: no diagnosis yet, blank required sections.
    expect(await physician().validate({ params: { encounterId } })).toEqual({
      ok: false,
      missing: ["diagnosis", "section:assessment", "section:plan", "documentation"],
    });
    await expect(
      physician().sign({ params: { encounterId }, payload: { expectedRevision: e.revision } }),
    ).rejects.toMatchObject({
      status: 422,
      details: { missing: ["diagnosis", "section:assessment", "section:plan", "documentation"] },
    });

    e = await physician().saveDocumentation({
      params: { encounterId },
      payload: {
        expectedRevision: e.revision,
        documentation: documentation({
          problemUpdates: [
            {
              recordId: records.Hypertension as never,
              versionId: version("Hypertension"),
              clinicalStatus: "resolved",
              note: "Controlled off meds",
            },
          ],
        }),
      },
    });
    expect(e.status).toBe("in_progress");
    expect((await physician().validate({ params: { encounterId } })).ok).toBe(true);

    const reviewedVersions = [...reviewed.allergies, ...reviewed.problems, ...reviewed.medications].map(
      (r) => r.versionId,
    );
    await expect(
      physician().sign({
        params: { encounterId },
        payload: { expectedRevision: e.revision, reviewedVersions: reviewedVersions.slice(1) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    const saved = e.documentation;
    e = await physician().saveDocumentation({
      params: { encounterId },
      payload: {
        expectedRevision: e.revision,
        documentation: {
          ...saved,
          problemUpdates: saved.problemUpdates.map((p) => ({ ...p, versionId: version("Penicillin") })),
        },
      },
    });
    await expect(
      physician().sign({ params: { encounterId }, payload: { expectedRevision: e.revision, reviewedVersions } }),
    ).rejects.toMatchObject({ status: 409 });
    e = await physician().saveDocumentation({
      params: { encounterId },
      payload: { expectedRevision: e.revision, documentation: saved },
    });
    const signed = await physician().sign({
      params: { encounterId },
      payload: { expectedRevision: e.revision, reviewedVersions },
    });
    expect(signed.published[0]?.header.body.labels).toContain("mental-health");
    expect(signed.encounter).toMatchObject({
      status: "signed",
      signedBy: { clinicianId: "clin-brandt", role: "physician" },
    });
    const byCategory = (cat: string) => signed.published.filter((v) => v.header.body.category === cat);
    expect(byCategory("encounters")).toHaveLength(1);
    expect(byCategory("encounters")[0]?.content.text).toContain("Atorvastatin 20 mg: stopped");
    expect(byCategory("encounters")[0]?.content.text).not.toContain("Incorrect submitted title");
    expect(byCategory("encounters")[0]?.content.text).toContain("Viral bronchitis.");
    expect(byCategory("vitals")[0]?.content.components).toContainEqual({
      code: { system: "http://loinc.org", code: "39156-5", display: "Body mass index" },
      value: 24.9,
      unit: "kg/m2",
    });
    expect(
      byCategory("conditions")
        .map((v) => v.content.title)
        .sort(),
    ).toEqual(["Acute bronchitis", "Hypertension"]);
    const resolved = byCategory("conditions").find((v) => v.content.title === "Hypertension");
    expect(resolved?.content.clinicalStatus).toBe("resolved");
    expect(resolved?.header.body.previousVersionId).not.toBeNull();
    const stopped = byCategory("medications");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.content).toMatchObject({
      title: "Atorvastatin 20 mg",
      clinicalStatus: "inactive",
      text: "Daily",
      stopReason: "Patient reports stopped: muscle aches",
    });
    // The patient stopped it before the visit, on a date the visit did not record.
    expect(stopped[0]?.content.medication).toMatchObject({ status: "stopped" });
    expect(stopped[0]?.content.medication?.stoppedAt).toBeUndefined();
    expect(byCategory("allergies").map((v) => v.content.title)).toEqual(["Latex"]);
    expect(byCategory("care-plan")).toHaveLength(1);
    expect(signed.encounter.publishedVersionIds).toHaveLength(signed.published.length);

    // Every output is in the patient's feed and the longitudinal record.
    const feed = await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)));
    const fed = new Set(
      feed
        .filter((f) => f.kind === "record-version")
        .map((f) => (f.payload as { header: { body: { versionId: string } } }).header.body.versionId),
    );
    for (const v of signed.published) expect(fed.has(v.header.body.versionId)).toBe(true);

    const summary = await nurse().clinicalSummary({ params: { subject } });
    expect(summary.medications.map((m) => m.title)).toEqual(["Lisinopril 10 mg"]);
    expect(summary.problems.map((m) => m.title)).toEqual(["Acute bronchitis"]);
    expect(summary.allergies.map((m) => m.title).sort()).toEqual(["Latex", "Penicillin"]);
    expect(summary.latestVitals?.vitals).toMatchObject({ systolicMmHg: 128, bmi: 24.9 });
    expect(summary.latestVitals?.recordedAt).toBe(e.arrivedAt);
    const measurement = byCategory("vitals")[0];
    if (!measurement) throw new Error("missing vitals");
    const correctPressure = (...values: number[]) => correctVital("8480-6", "mm[Hg]", ...values);
    const correctVital = (code: string, unit: string, ...values: number[]) =>
      physician().correctRecord({
        params: { recordId: measurement.header.body.recordId },
        payload: {
          expectedVersionId: measurement.header.body.versionId,
          labels: [],
          reason: "incorrect",
          content: {
            ...measurement.content,
            components: values.map((value) => ({ code: { system: "http://loinc.org", code }, value, unit })),
          },
        },
      });
    await expect(correctPressure(301)).rejects.toMatchObject({ status: 409 });
    await expect(correctPressure(120, 999)).rejects.toMatchObject({ status: 409 });
    await expect(correctPressure(120, 121)).rejects.toMatchObject({ status: 409 });
    // A body weight in pounds would be read as kilograms: only the canonical unit is accepted.
    await expect(correctVital("29463-7", "[lb_av]", 150)).rejects.toMatchObject({ status: 409 });
    await expect(correctPressure(120)).resolves.toMatchObject({ content: { components: [{ value: 120 }] } });

    // Signed encounters are immutable and leave the tracker.
    expect((await physician().tracker()).encounters).toHaveLength(0);
    await expect(
      physician().saveDocumentation({
        params: { encounterId },
        payload: { expectedRevision: signed.encounter.revision, documentation: documentation() },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      physician().sign({ params: { encounterId }, payload: { expectedRevision: signed.encounter.revision } }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      t.node.runEffect(
        orgTransaction(
          ORG,
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`UPDATE encounters SET visit_type = 'x' WHERE id = ${encounterId}`,
          ),
        ),
      ),
    ).rejects.toThrow();

    // Addenda: append-only, attributed, published as their own record version.
    await expect(
      nurse().addAddendum({ params: { encounterId }, payload: { submissionId: crypto.randomUUID(), text: "x" } }),
    ).rejects.toMatchObject({
      status: 403,
    });
    t.clock.advance(60_000);
    const payload = { submissionId: crypto.randomUUID(), text: "CXR normal." };
    const addendum = await physician().addAddendum({ params: { encounterId }, payload });
    expect(await physician().addAddendum({ params: { encounterId }, payload })).toEqual(addendum);
    await expect(
      physician().addAddendum({ params: { encounterId }, payload: { ...payload, text: "Changed." } }),
    ).rejects.toMatchObject({ status: 409 });
    expect(addendum.author).toMatchObject({ clinicianId: "clin-brandt", role: "physician" });
    expect(
      await physician().addAddendum({
        params: { encounterId },
        payload: { ...payload, submissionId: payload.submissionId.toUpperCase() },
      }),
    ).toEqual(addendum);
    const after = await physician().get({ params: { encounterId } });
    expect(after.addenda).toHaveLength(1);
    expect(after.documentation.sections[2]?.text).toBe("Viral bronchitis.");

    const types = (await auditTypes()).map((a) => a.type);
    for (const type of ["encounter-opened", "encounter-roomed", "encounter-signed", "encounter-addendum-added"]) {
      expect(types.filter((x) => x === type)).toHaveLength(1);
    }

    const mistaken = { submissionId: crypto.randomUUID(), text: "Mistaken addendum" };
    const ignored = await physician().addAddendum({ params: { encounterId }, payload: mistaken });
    await physician().retractRecord({
      params: { recordId: ignored.recordId },
      payload: { status: "entered-in-error", versionId: ignored.versionId, reason: "Duplicate" },
    });
    await expect(physician().addAddendum({ params: { encounterId }, payload: mistaken })).rejects.toMatchObject({
      status: 409,
    });
    const wrong = { submissionId: crypto.randomUUID(), text: "Another patient's report" };
    const removed = await physician().addAddendum({ params: { encounterId }, payload: wrong });
    await physician().retractRecord({
      params: { recordId: removed.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Misfiled addendum" },
    });
    expect((await nurse().get({ params: { encounterId } })).addenda).toEqual([addendum]);
    await expect(physician().addAddendum({ params: { encounterId }, payload: wrong })).rejects.toMatchObject({
      status: 409,
    });
    const note = signed.published[0];
    if (!note) throw new Error("missing note");
    await physician().retractRecord({
      params: { recordId: note.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "misfiled" },
    });
    await expect(physician().get({ params: { encounterId } })).rejects.toMatchObject({ status: 404 });
    await expect(nurse().validate({ params: { encounterId } })).rejects.toMatchObject({ status: 404 });
    expect((await physician().listForPatient({ params: { subject } })).encounters[0]?.misfiled).toBe(true);
    await expect(
      physician().addAddendum({ params: { encounterId }, payload: { ...payload, submissionId: crypto.randomUUID() } }),
    ).rejects.toMatchObject({ status: 409 });
    const freshFeed = await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)));
    expect(freshFeed.filter((f) => f.kind === "record-version")).toHaveLength(2);
    const remaining = await physician().clinicalSummary({ params: { subject } });
    expect(remaining.medications.map((m) => m.title)).toEqual(["Lisinopril 10 mg"]);
    expect(remaining.problems).toEqual([]);
    expect(remaining.allergies.map((a) => a.title)).toEqual(["Penicillin"]);
    const second = await checkIn(subject, { appointmentId: "another", reason: "Follow-up" });
    const params = { encounterId: second.encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const visit = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    await physician().sign({ params, payload: { expectedRevision: visit.revision } });
    await expect(physician().addAddendum({ params, payload })).rejects.toMatchObject({ status: 409 });
    expect((await physician().get({ params })).addenda).toHaveLength(0);
  });

  it("opens the same view the write returned and audits only visits it shows", async () => {
    const { subject } = await patientWithHistory();
    const { encounterId } = await checkIn(subject, { reason: "Cough" });
    const params = { encounterId };
    const views = async () => (await auditTypes()).filter((a) => a.type === "chart-viewed");
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const open = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    // Writes read the encounter and patient separately, so their response checks the combined read byte for byte.
    expect(JSON.stringify(await nurse().get({ params }))).toBe(JSON.stringify(open));
    expect(open.patient).toEqual({ subject, displayName: "Maya Lind", birthDate: "1980-04-02" });
    expect(open.clinician?.displayName).toBe("Dr. Lucas Brandt");

    const signed = await physician().sign({ params, payload: { expectedRevision: open.revision } });
    expect(JSON.stringify(await nurse().get({ params }))).toBe(JSON.stringify(signed.encounter));
    const addendum = await physician().addAddendum({
      params,
      payload: { submissionId: crypto.randomUUID(), text: "CXR normal." },
    });
    expect(addendum.author.displayName).toBe("Dr. Lucas Brandt");
    expect(await nurse().get({ params })).toEqual({ ...signed.encounter, addenda: [addendum] });
    expect(await views()).toEqual(Array(3).fill({ type: "chart-viewed", details: { encounterId } }));

    const harbor = OrganizationId.make("org-harbor");
    const harborAudit = () => t.node.runEffect(orgRead(harbor, listAudit(harbor)));
    const harborBefore = await harborAudit();
    await expect(t.clinician("dev-okafor").encounters.get({ params })).rejects.toMatchObject({ status: 404 });
    expect(await harborAudit()).toEqual(harborBefore);

    const note = signed.published[0];
    if (!note) throw new Error("missing note");
    await physician().retractRecord({
      params: { recordId: note.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "misfiled" },
    });
    const before = await auditTypes();
    await expect(physician().get({ params })).rejects.toMatchObject({ status: 404 });
    expect(await auditTypes()).toEqual(before);
  });

  it("cancels an abandoned encounter with an attributed reason, within each role's bounds", async () => {
    const { subject } = await patientWithHistory();
    const a = await checkIn(subject, { appointmentId: "appt-a", reason: "Rash" });
    // Cancellation is a clinical decision: the front desk cannot cancel an encounter.
    await expect(
      desk().cancel({ params: { encounterId: a.encounterId }, payload: { expectedRevision: 1, reason: "Left" } }),
    ).rejects.toMatchObject({ status: 403 });
    const left = await nurse().cancel({
      params: { encounterId: a.encounterId },
      payload: { expectedRevision: 1, reason: "Left without being seen" },
    });
    expect(left).toMatchObject({
      status: "cancelled",
      cancelReason: "Left without being seen",
      cancelledBy: { clinicianId: "clin-moreau" },
    });
    expect((await admin().tracker()).encounters).toHaveLength(0);

    const b = await checkIn(subject, { appointmentId: "appt-b", reason: "Rash" });
    await nurse().completeRooming({ params: { encounterId: b.encounterId }, payload: { expectedRevision: 1 } });
    await nurse().cancel({ params: { encounterId: b.encounterId }, payload: { expectedRevision: 2, reason: "Left" } });
    await expect(
      physician().sign({ params: { encounterId: b.encounterId }, payload: { expectedRevision: 3 } }),
    ).rejects.toMatchObject({ status: 409 });
    const cancelled = (await auditTypes()).filter((x) => x.type === "encounter-cancelled");
    expect(cancelled.map((x) => x.details.reason)).toEqual(["Left without being seen", "Left"]);
    await expect(desk().listForPatient({ params: { subject } })).rejects.toMatchObject({ status: 403 });
    const listed = await nurse().listForPatient({ params: { subject } });
    expect(listed.encounters.map((x) => x.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("refuses rooming completion without a chief complaint and records No Known Allergies", async () => {
    const c = t.clinician("dev-brandt").clinician;
    const { subject } = await c.registerPatient({ payload: { displayName: "Ola Berg", birthDate: "1990-01-01" } });
    const { encounterId } = await checkIn(subject, { appointmentId: null });
    await expect(
      nurse().completeRooming({ params: { encounterId }, payload: { expectedRevision: 1 } }),
    ).rejects.toMatchObject({ status: 422, details: { missing: ["chief-complaint"] } });
    let e = await nurse().saveRooming({
      params: { encounterId },
      payload: {
        expectedRevision: 1,
        rooming: {
          chiefComplaint: "Annual physical",
          vitals: {},
          medicationReconciliation: [],
          allergyReview: { state: "no-known-allergies", items: [], added: [] },
        },
      },
    });
    // Documentation waits for rooming.
    await expect(
      physician().saveDocumentation({
        params: { encounterId },
        payload: { expectedRevision: e.revision, documentation: documentation() },
      }),
    ).rejects.toMatchObject({ status: 409 });
    e = await nurse().completeRooming({ params: { encounterId }, payload: { expectedRevision: e.revision } });
    e = await physician().saveDocumentation({
      params: { encounterId },
      payload: { expectedRevision: e.revision, documentation: documentation({ carePlan: "" }) },
    });
    const signed = await physician().sign({ params: { encounterId }, payload: { expectedRevision: e.revision } });
    expect(signed.published.map((v) => v.header.body.category).sort()).toEqual([
      "allergies",
      "conditions",
      "encounters",
    ]);
    const summary = await physician().clinicalSummary({ params: { subject } });
    expect(summary).toMatchObject({ noKnownAllergies: true, allergies: [], latestVitals: null });

    const nka = signed.published.find((v) => v.header.body.category === "allergies");
    if (!nka) throw new Error("Missing NKA statement");
    const { recordId, versionId } = nka.header.body;
    const followUp = await checkIn(subject, { appointmentId: "review", reason: "Follow-up" });
    const params = { encounterId: followUp.encounterId };
    const review = await nurse().saveRooming({
      params,
      payload: {
        expectedRevision: 1,
        rooming: {
          chiefComplaint: "Follow-up",
          vitals: {},
          medicationReconciliation: [],
          allergyReview: {
            state: "no-known-allergies",
            items: [{ recordId, versionId, title: nka.content.title, status: "resolved" }],
            added: [],
          },
        },
      },
    });
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: review.revision } });
    const visit = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    await expect(
      physician().sign({ params, payload: { expectedRevision: visit.revision, reviewedVersions: [versionId] } }),
    ).rejects.toMatchObject({ status: 422, details: { missing: ["allergy-review"] } });
    expect((await physician().clinicalSummary({ params: { subject } })).noKnownAllergies).toBe(true);
  });

  it("corrects longitudinal records with versions and retracts them with signed assertions", async () => {
    const { subject, records } = await patientWithHistory();
    const recordId = records["Lisinopril 10 mg"] as string;
    const chart = await t.clinician("dev-brandt").clinician.chart({ params: { subject } });
    const v1 = chart.records.find((r) => r.header.body.recordId === recordId)?.header.body.versionId as string;

    await expect(
      nurse().correctRecord({
        params: { recordId: recordId as never },
        payload: { expectedVersionId: v1 as never, content: { title: "x" }, reason: "typo", labels: [] },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const v2 = await physician().correctRecord({
      params: { recordId: recordId as never },
      payload: {
        expectedVersionId: v1 as never,
        content: { title: "Lisinopril 20 mg", clinicalStatus: "active" },
        reason: "dose",
        labels: [],
      },
    });
    expect(v2.header.body.previousVersionId).toBe(v1);
    const correctionFeed = await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)));
    const correction = correctionFeed.find(
      (f) => f.kind === "audit-event" && (f.payload as { type: string }).type === "record-corrected",
    );
    expect(correction?.payload).toMatchObject({
      details: { previousVersionId: v1, versionId: v2.header.body.versionId },
    });
    expect(JSON.stringify(correctionFeed)).not.toContain('"dose"');
    const events = await t.node.runEffect(orgRead(ORG, listAudit(ORG)));
    const index = events.findIndex((e) => e.type === "record-correction-reason");
    const reason = events[index];
    if (!reason) throw new Error("Missing private correction reason");
    expect(reason.details).toMatchObject({ versionId: v2.header.body.versionId, reason: "dose" });
    expect(findChainBreak(coreCrypto, events)).toBe(-1);
    const altered = [...events];
    altered[index] = { ...reason, details: { ...reason.details, reason: "changed" } };
    expect(findChainBreak(coreCrypto, altered)).toBe(index);
    // A correction based on a superseded version is refused.
    await expect(
      physician().correctRecord({
        params: { recordId: recordId as never },
        payload: { expectedVersionId: v1 as never, content: { title: "Lisinopril 5 mg" }, reason: "dose", labels: [] },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await physician().clinicalSummary({ params: { subject } })).medications.map((m) => m.title)).toContain(
      "Lisinopril 20 mg",
    );

    // Entered in error: the current version is withdrawn from the summary.
    const eie = await physician().retractRecord({
      params: { recordId: recordId as never },
      payload: { status: "entered-in-error", versionId: v2.header.body.versionId, reason: "wrong drug" },
    });
    expect(eie).toMatchObject({ status: "entered-in-error", versionId: v2.header.body.versionId });
    expect((await physician().clinicalSummary({ params: { subject } })).medications.map((m) => m.title)).not.toContain(
      "Lisinopril 20 mg",
    );
    // Idempotent.
    expect(
      (
        await physician().retractRecord({
          params: { recordId: recordId as never },
          payload: { status: "entered-in-error", versionId: v2.header.body.versionId, reason: "again" },
        })
      ).id,
    ).toBe(eie.id);

    // Wrong patient: the whole record is retracted and can no longer be corrected.
    const allergy = records.Penicillin as string;
    await physician().retractRecord({
      params: { recordId: allergy as never },
      payload: { status: "retracted-wrong-patient", reason: "filed on wrong chart" },
    });
    expect((await physician().clinicalSummary({ params: { subject } })).allergies).toEqual([]);
    const head = (await t.clinician("dev-brandt").clinician.chart({ params: { subject } })).records.find(
      (r) => r.header.body.recordId === allergy,
    );
    expect(head).toBeUndefined();
    await expect(
      physician().correctRecord({
        params: { recordId: allergy as never },
        payload: {
          expectedVersionId: chart.records.find((r) => r.header.body.recordId === allergy)?.header.body
            .versionId as never,
          content: { title: "x" },
          reason: "x",
          labels: [],
        },
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Both assertions reach the patient's feed, signed by the organization.
    const feed = await t.node.runEffect(orgRead(ORG, readFeed(ORG, subject, 0)));
    const assertions = feed.filter((f) => f.kind === "status-assertion");
    expect(assertions.map((a) => (a.payload as { body: { status: string } }).body.status)).toEqual([
      "entered-in-error",
      "retracted-wrong-patient",
    ]);
    const types = (await auditTypes()).map((a) => a.type);
    expect(types.filter((x) => x === "record-retracted")).toHaveLength(2);
    expect(types.filter((x) => x === "record-corrected")).toHaveLength(1);
  });

  it("lets admins configure templates by visit type, used at check-in", async () => {
    const input = {
      name: "Follow-up",
      visitType: "follow-up",
      sections: [
        { key: "interval", title: "Interval history", required: true, defaultText: "" },
        { key: "plan", title: "Plan", required: false, defaultText: ".problems" },
      ],
      phrases: [{ trigger: ".stable", text: "Stable since last visit." }],
    };
    await expect(physician().putTemplate({ params: { templateId: "fu" }, payload: input })).rejects.toMatchObject({
      status: 403,
    });
    const saved = await admin().putTemplate({ params: { templateId: "fu" }, payload: input });
    expect(saved).toMatchObject({ id: "fu", builtin: false, visitType: "follow-up" });
    await expect(
      admin().putTemplate({ params: { templateId: "fu2" }, payload: { ...input, name: "Other" } }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await nurse().listTemplates()).templates.map((x) => x.id)).toEqual(["builtin-soap", "fu"]);

    const c = t.clinician("dev-brandt").clinician;
    const { subject } = await c.registerPatient({ payload: { displayName: "Kai Ito", birthDate: "1970-07-07" } });
    const d = await c.createDraft({
      params: { subject },
      payload: {
        clientDraftId: crypto.randomUUID(),
        category: "conditions",
        labels: ["mental-health"],
        content: { title: "Sensitive problem" },
      },
    });
    const source = await c.signOffDraft({ params: { draftId: d.id }, payload: { expectedRevision: d.revision } });
    const { encounterId } = await checkIn(subject, { visitType: "follow-up", reason: "BP check" });
    const e = await physician().get({ params: { encounterId } });
    expect(e.documentation).toMatchObject({ templateId: "fu", sections: [{ key: "interval" }, { key: "plan" }] });
    expect((await physician().validate({ params: { encounterId } })).missing).toEqual([
      "diagnosis",
      "section:interval",
      "documentation",
      "rooming",
    ]);
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: e.revision } });
    expect(roomed.documentation.sections[1]?.text).toContain("Sensitive problem");
    expect(roomed.documentation.sourceVersionIds).toBeUndefined();
    const visit = await physician().saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: {
          ...roomed.documentation,
          diagnoses: documentation().diagnoses,
          sourceLabels: [],
          sourceVersionIds: [],
        },
      },
    });
    const signed = await physician().sign({ params, payload: { expectedRevision: visit.revision } });
    expect(signed.published.find((v) => v.header.body.category === "encounters")?.header.body.labels).toEqual([
      "mental-health",
    ]);
    await physician().retractRecord({
      params: { recordId: source.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Misfiled source" },
    });
    await expect(physician().get({ params })).rejects.toMatchObject({ status: 404 });
  });

  it("prefers the visit type's template, then the clinic's SOAP note, then the built-in one", async () => {
    const { subject } = await patientWithHistory();
    const opened = async (appointmentId: string, visitType: string | null) => {
      const { encounterId } = await checkIn(subject, { appointmentId, visitType });
      const { templateId, sections } = (await physician().get({ params: { encounterId } })).documentation;
      return { templateId, sections: sections.map((s) => s.key) };
    };
    const put = (templateId: string, visitType: string | null) =>
      admin().putTemplate({
        params: { templateId },
        payload: {
          name: templateId,
          visitType,
          sections: [{ key: `${templateId}-section`, title: "Note", required: false, defaultText: "" }],
          phrases: [],
        },
      });
    const builtin = { templateId: "builtin-soap", sections: ["subjective", "objective", "assessment", "plan"] };
    const override = { templateId: "builtin-soap", sections: ["builtin-soap-section"] };
    const followUp = { templateId: "fu", sections: ["fu-section"] };

    expect(await opened("a", "follow-up")).toEqual(builtin);
    expect(await opened("b", null)).toEqual(builtin);
    await put("fu", "follow-up");
    expect(await opened("c", "follow-up")).toEqual(followUp);
    expect(await opened("d", "other")).toEqual(builtin);
    // The clinic's SOAP note may have no visit type or one of its own.
    for (const visitType of [null, "physical"]) {
      await put("builtin-soap", visitType);
      expect(await opened(`e-${visitType}`, "follow-up")).toEqual(followUp);
      expect(await opened(`f-${visitType}`, "other")).toEqual(override);
      expect(await opened(`g-${visitType}`, null)).toEqual(override);
    }
    expect(await opened("h", "physical")).toEqual(override);
  });

  it("saves a note under its current or another clinic template, never a missing one", async () => {
    const { subject } = await patientWithHistory();
    await admin().putTemplate({
      params: { templateId: "fu" },
      payload: {
        name: "Follow-up",
        visitType: null,
        sections: [{ key: "plan", title: "Plan", required: false, defaultText: "" }],
        phrases: [],
      },
    });
    const { encounterId } = await checkIn(subject, { reason: "Cough" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const save = (expectedRevision: number, templateId: string | null, carePlan: string) =>
      physician().saveDocumentation({
        params,
        payload: { expectedRevision, documentation: documentation({ templateId, carePlan }) },
      });
    const refused = { status: 409, message: expect.stringContaining("Select a clinic note template.") };

    let current = await save(roomed.revision, "builtin-soap", "Rest");
    for (const templateId of ["builtin-soap", "fu", "fu"]) {
      for (const bad of [null, "not-present"])
        await expect(save(current.revision, bad, "Refused")).rejects.toMatchObject(refused);
      const carePlan = `Plan ${current.revision}`;
      const saved = await save(current.revision, templateId, carePlan);
      expect(saved).toMatchObject({ revision: current.revision + 1, documentation: { templateId, carePlan } });
      expect((await physician().get({ params })).documentation).toEqual(saved.documentation);
      current = saved;
    }

    // A note stored without a template is not accepted as unchanged.
    await t.node.runEffect(
      orgTransaction(
        ORG,
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE encounters SET documentation = jsonb_set(documentation, '{templateId}', 'null')
             WHERE organization_id = ${ORG} AND id = ${encounterId}`,
        ),
      ),
    );
    await expect(save(current.revision, null, "Refused")).rejects.toMatchObject(refused);
  });

  it.each(["entered-in-error", "retracted-wrong-patient"] as const)(
    "redacts %s chart text and starts a clean note on the same appointment",
    async (status) => {
      const { subject } = await patientWithHistory();
      const [source] = (await physician().clinicalSummary({ params: { subject } })).problems;
      if (!source) throw new Error("No source");
      const prepare = async (appointmentId: string) => {
        const { encounterId } = await checkIn(subject, { appointmentId, reason: "Review" });
        const params = { encounterId };
        const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
        const visit = await physician().saveDocumentation({
          params,
          payload: {
            expectedRevision: roomed.revision,
            documentation: documentation({ sourceVersionIds: [source.versionId], carePlan: source.title }),
          },
        });
        return { params, payload: { expectedRevision: visit.revision } };
      };
      const visit = await prepare("first");
      const cancelled = await prepare("second");
      await physician().cancel({ ...cancelled, payload: { ...cancelled.payload, reason: "Left" } });
      await physician().retractRecord({
        params: { recordId: source.recordId },
        payload: { status, versionId: source.versionId, reason: "Incorrect" },
      });
      for (const { params } of [visit, cancelled]) {
        const view = await nurse().get({ params });
        expect(view.requiresNoteReset).toBe(true);
        expect(view.withdrawnRecordIds).toEqual(status === "retracted-wrong-patient" ? [source.recordId] : []);
        expect(JSON.stringify(view)).not.toContain(source.title);
      }
      await expect(physician().sign(visit)).rejects.toMatchObject({
        status: 422,
        details: { missing: ["withdrawn-source"] },
      });
      await expect(nurse().resetDocumentation(visit)).rejects.toMatchObject({ status: 403 });
      await expect(physician().resetDocumentation(cancelled)).rejects.toMatchObject({ status: 409 });
      await expect(
        physician().resetDocumentation({ ...visit, payload: { expectedRevision: 1 } }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        physician().resetDocumentation({ ...visit, payload: { ...visit.payload, planOnly: true } }),
      ).rejects.toMatchObject({ status: 409 });
      const clean = await physician().resetDocumentation(visit);
      expect(clean.appointmentId).toBe("first");
      expect(clean.rooming.chiefComplaint).toBe("Review");
      expect(clean.documentation.sections.every((s) => !s.text)).toBe(true);
      expect(clean.documentation.carePlan).toBe("");
      const saved = await physician().saveDocumentation({
        params: visit.params,
        payload: { expectedRevision: clean.revision, documentation: documentation() },
      });
      await physician().sign({ params: visit.params, payload: { expectedRevision: saved.revision } });
      expect((await auditTypes()).some((a) => a.type === "encounter-documentation-reset")).toBe(true);
    },
  );
  it("keeps a signed note and its addendum when an unquoted taking entry was misfiled", async () => {
    const { subject } = await patientWithHistory();
    const [m] = (await physician().clinicalSummary({ params: { subject } })).medications;
    if (!m) throw new Error("No medication");
    const { encounterId } = await checkIn(subject, { reason: "Visit" });
    const params = { encounterId };
    const before = await nurse().get({ params });
    const saved = await nurse().saveRooming({
      params,
      payload: {
        expectedRevision: 1,
        rooming: {
          ...before.rooming,
          vitals: {},
          medicationReconciliation: [
            { recordId: m.recordId, versionId: m.versionId, title: m.title, status: "taking" },
          ],
        },
      },
    });
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: saved.revision } });
    const visit = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    await physician().sign({ params, payload: { expectedRevision: visit.revision, reviewedVersions: [m.versionId] } });
    await physician().addAddendum({ params, payload: { submissionId: crypto.randomUUID(), text: "Independent" } });
    await physician().retractRecord({
      params: { recordId: m.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Incorrect" },
    });
    const view = await physician().get({ params });
    expect(view.rooming.medicationReconciliation).toEqual([]);
    expect(view.addenda[0]?.text).toBe("Independent");
  });
  it("saves large provenance once and retains labels when the next save omits it", async () => {
    const { subject } = await patientWithHistory();
    const med = (await physician().clinicalSummary({ params: { subject } })).medications.find((m) =>
      m.title.startsWith("Atorvastatin"),
    );
    if (!med) throw new Error("Missing medication");
    const { encounterId } = await checkIn(subject, { reason: "Visit" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const first = await physician().saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: documentation({ sourceVersionIds: Array(7500).fill(med.versionId), carePlan: med.title }),
      },
    });
    expect(first.documentation.sourceVersionIds).toBeUndefined();
    const next = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: first.revision, documentation: { ...first.documentation, carePlan: "Reviewed" } },
    });
    const result = await physician().sign({ params, payload: { expectedRevision: next.revision } });
    expect(result.published[0]?.header.body.labels).toContain("mental-health");
    const carePlan = result.published.find((v) => v.header.body.category === "care-plan");
    expect(carePlan?.header.body.labels).toContain("mental-health");
  });
  it.each([
    { edit: "unchanged", dependent: true },
    // The web editor omits the hidden citations, so changed text keeps them.
    { edit: "edited", dependent: true },
    // An autosave can blank the plan before the physician restores the cited text.
    { edit: "blanked", dependent: true },
    { edit: "recited", dependent: true },
    { edit: "cleared", dependent: false },
  ])("withdraws only current care plan dependencies ($edit)", async ({ edit, dependent }) => {
    const { subject } = await patientWithHistory();
    const source = (await physician().clinicalSummary({ params: { subject } })).medications[0];
    if (!source) throw new Error("Missing source");
    const { encounterId } = await checkIn(subject, { reason: "Review" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const visit = await physician().saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: documentation({
          carePlanSourceVersionIds: [source.versionId],
          carePlan: "Review the cited treatment",
          orders: [{ kind: "lab", title: "Independent lab", instructions: "Once" }],
        }),
      },
    });
    expect(visit.documentation).not.toHaveProperty("carePlanSourceVersionIds");
    const draft =
      edit === "blanked"
        ? await physician().saveDocumentation({
            params,
            payload: { expectedRevision: visit.revision, documentation: { ...visit.documentation, carePlan: "" } },
          })
        : visit;
    const edited = await physician().saveDocumentation({
      params,
      payload: {
        expectedRevision: draft.revision,
        documentation: {
          ...visit.documentation,
          carePlan:
            edit === "unchanged"
              ? visit.documentation.carePlan
              : dependent
                ? "Review this treatment again"
                : "Independent plan",
          ...(edit === "recited" ? { carePlanSourceVersionIds: [source.versionId] } : {}),
          ...(edit === "cleared" ? { carePlanSourceVersionIds: [] } : {}),
          sections: visit.documentation.sections.map((section) => ({ ...section, text: "Edited note" })),
        },
      },
    });
    const signed = await physician().sign({ params, payload: { expectedRevision: edited.revision } });
    await physician().retractRecord({
      params: { recordId: source.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Wrong chart" },
    });
    const summary = await physician().clinicalSummary({ params: { subject } });
    const withdrawn = new Set(summary.retractions.map((r) => r.recordId));
    const lab = signed.published.find((v) => v.content.order?.kind === "lab");
    if (!lab) throw new Error("Missing lab order");
    expect(withdrawn.has(lab.header.body.recordId)).toBe(false);
    expect(
      signed.published
        .filter((v) => withdrawn.has(v.header.body.recordId))
        .map((v) => v.header.body.category)
        .sort(),
    ).toEqual(dependent ? ["care-plan", "encounters"] : []);
    expect(summary.problems.map((p) => p.title)).toContain("Acute bronchitis");
  });
  it.each(["before", "after", "targeted reset"])(
    "recovers a draft with a withdrawn care-plan citation (%s)",
    async (order) => {
      const { subject } = await patientWithHistory();
      const source = (await physician().clinicalSummary({ params: { subject } })).medications[0];
      if (!source) throw new Error("Missing source");
      const { encounterId } = await checkIn(subject, { reason: "Review" });
      const params = { encounterId };
      const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
      const cited = await physician().saveDocumentation({
        params,
        payload: {
          expectedRevision: roomed.revision,
          documentation: documentation({
            carePlanSourceVersionIds: [source.versionId],
            carePlan: "Cited plan",
            ...(order === "targeted reset"
              ? { orders: [{ kind: "lab" as const, title: "Independent lab", instructions: "Once" }] }
              : {}),
          }),
        },
      });
      const retract = () =>
        physician().retractRecord({
          params: { recordId: source.recordId },
          payload: { status: "retracted-wrong-patient", reason: "Wrong chart" },
        });
      if (order === "targeted reset") {
        await retract();
        const blocked = await physician().get({ params });
        expect(blocked.canRemoveWithdrawnPlan).toBe(true);
        expect(JSON.stringify(blocked)).not.toContain("Cited plan");
        const kept = await physician().resetDocumentation({
          params,
          payload: { expectedRevision: blocked.revision, planOnly: true },
        });
        expect(kept.requiresNoteReset).toBeUndefined();
        expect(kept.documentation).toEqual({ ...cited.documentation, carePlan: "" });
        return;
      }
      if (order === "after") await retract();
      // The incoming blank text decides, so removing the dependent plan is accepted.
      const blanked = await physician().saveDocumentation({
        params,
        payload: { expectedRevision: cited.revision, documentation: { ...cited.documentation, carePlan: "" } },
      });
      if (order === "before") await retract();
      // Restoring the cited text revives the withdrawn citation, so the save is refused.
      await expect(
        physician().saveDocumentation({
          params,
          payload: { expectedRevision: blanked.revision, documentation: cited.documentation },
        }),
      ).rejects.toMatchObject({ status: 409 });
      const signed = await physician().sign({ params, payload: { expectedRevision: blanked.revision } });
      expect(signed.published.map((v) => v.header.body.category)).not.toContain("care-plan");
    },
  );
  it("accepts citations of this patient's versions only, superseded ones included, until one is entered in error", async () => {
    const { subject } = await patientWithHistory();
    const { subject: stranger } = await patientWithHistory("Noor Haddad");
    const problem = async (of: Subject) => {
      const [entry] = (await physician().clinicalSummary({ params: { subject: of } })).problems;
      if (!entry) throw new Error("No problem");
      return entry;
    };
    const old = await problem(subject);
    const foreign = await problem(stranger);
    const corrected = await physician().correctRecord({
      params: { recordId: old.recordId },
      payload: {
        expectedVersionId: old.versionId,
        content: { title: "Hypertension, stage 2", clinicalStatus: "active" },
        reason: "Stage",
        labels: [],
      },
    });
    const visitCiting = async (appointmentId: string) => {
      const { encounterId } = await checkIn(subject, { appointmentId, reason: "Review" });
      const params = { encounterId };
      let { revision } = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
      return {
        params,
        cite: async (citations: Partial<DocumentationInput>) => {
          const visit = await physician().saveDocumentation({
            params,
            payload: { expectedRevision: revision, documentation: documentation(citations) },
          });
          revision = visit.revision;
          return visit;
        },
      };
    };
    const onOld = await visitCiting("old");
    const onCorrection = await visitCiting("correction");
    // One valid citation beside it does not carry the other through.
    for (const versionId of [foreign.versionId, VersionId.make("unknown")])
      for (const field of ["sourceVersionIds", "carePlanSourceVersionIds"] as const)
        await expect(onOld.cite({ [field]: [old.versionId, versionId] })).rejects.toThrow("source was withdrawn");

    await onOld.cite({ sourceVersionIds: [old.versionId], carePlanSourceVersionIds: [old.versionId] });
    await onCorrection.cite({ sourceVersionIds: [corrected.header.body.versionId] });
    expect((await physician().get({ params: onOld.params })).requiresNoteReset).toBeUndefined();

    await physician().retractRecord({
      params: { recordId: old.recordId },
      payload: { status: "entered-in-error", versionId: old.versionId, reason: "Incorrect" },
    });
    expect((await physician().get({ params: onOld.params })).requiresNoteReset).toBe(true);
    expect((await physician().get({ params: onCorrection.params })).requiresNoteReset).toBeUndefined();
    await expect(onOld.cite({})).rejects.toThrow("source was withdrawn");
    await onCorrection.cite({ carePlan: "Reviewed" });
  });
  it("drops wrong-patient items from visits that cite nothing and refuses to save them again", async () => {
    const { subject } = await patientWithHistory();
    const { problems, medications } = await physician().clinicalSummary({ params: { subject } });
    const [problem] = problems;
    const [misfiled, kept] = medications;
    if (!problem || !misfiled || !kept) throw new Error("Missing history");
    const problemUpdates = [
      { recordId: problem.recordId, versionId: problem.versionId, clinicalStatus: "resolved" as const },
    ];
    const prepare = async (appointmentId: string) => {
      const { encounterId } = await checkIn(subject, { appointmentId, reason: "Review" });
      const params = { encounterId };
      const { rooming } = await nurse().get({ params });
      const medicationReconciliation = [misfiled, kept].map(({ recordId, versionId, title }) => ({
        recordId,
        versionId,
        title,
        status: "taking" as const,
      }));
      const saved = await nurse().saveRooming({
        params,
        payload: { expectedRevision: 1, rooming: { ...rooming, vitals: {}, medicationReconciliation } },
      });
      const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: saved.revision } });
      const { revision } = await physician().saveDocumentation({
        params,
        payload: { expectedRevision: roomed.revision, documentation: documentation({ problemUpdates }) },
      });
      return { params, revision };
    };
    const open = await prepare("open");
    // Retraction rewrites open visits only, so a cancelled one still stores the items and drops them when read.
    const cancelled = await prepare("cancelled");
    await physician().cancel({
      params: cancelled.params,
      payload: { expectedRevision: cancelled.revision, reason: "Left" },
    });
    for (const { recordId } of [misfiled, problem])
      await physician().retractRecord({
        params: { recordId },
        payload: { status: "retracted-wrong-patient", reason: "Wrong chart" },
      });
    for (const { params } of [open, cancelled]) {
      const view = await physician().get({ params });
      expect(view.requiresNoteReset).toBeUndefined();
      expect(view.rooming.medicationReconciliation.map((m) => m.recordId)).toEqual([kept.recordId]);
      expect(view.documentation.problemUpdates).toEqual([]);
    }
    const { revision } = await physician().get({ params: open.params });
    await expect(
      physician().saveDocumentation({
        params: open.params,
        payload: { expectedRevision: revision, documentation: documentation({ problemUpdates }) },
      }),
    ).rejects.toThrow("A chart entry was withdrawn");
  });
  it("refuses a newly copied withdrawn source unsaved and resets with the visit's template", async () => {
    await admin().putTemplate({
      params: { templateId: "fu" },
      payload: {
        name: "Follow-up",
        visitType: "follow-up",
        sections: [{ key: "interval", title: "Interval history", required: true, defaultText: "" }],
        phrases: [],
      },
    });
    const { subject } = await patientWithHistory();
    const [source, other] = (await physician().clinicalSummary({ params: { subject } })).medications;
    if (!source || !other) throw new Error("No sources");
    const { encounterId } = await checkIn(subject, { visitType: "follow-up", reason: "Review" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const fu = (sourceVersionIds: string[], text: string) =>
      documentation({
        templateId: "fu",
        sections: [{ key: "interval", title: "Interval history", text }],
        sourceVersionIds: sourceVersionIds as never,
      });
    const saved = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: fu([other.versionId], other.title) },
    });
    await physician().retractRecord({
      params: { recordId: source.recordId },
      payload: { status: "entered-in-error", versionId: source.versionId, reason: "Incorrect" },
    });
    // Copied before the withdrawal, saved after it: refused without touching the stored note.
    await expect(
      physician().saveDocumentation({
        params,
        payload: { expectedRevision: saved.revision, documentation: fu([source.versionId], source.title) },
      }),
    ).rejects.toMatchObject({ status: 409 });
    const after = await physician().get({ params });
    expect(after.revision).toBe(saved.revision);
    expect(after.requiresNoteReset).toBeUndefined();
    expect(after.documentation.sections[0]?.text).toBe(other.title);

    await physician().retractRecord({
      params: { recordId: other.recordId },
      payload: { status: "entered-in-error", versionId: other.versionId, reason: "Incorrect" },
    });
    const blocked = await physician().get({ params });
    expect(blocked.requiresNoteReset).toBe(true);
    expect(blocked.documentation.templateId).toBe("fu");
    const clean = await physician().resetDocumentation({ params, payload: { expectedRevision: blocked.revision } });
    expect(clean.documentation).toMatchObject({ templateId: "fu", sections: [{ key: "interval", text: "" }] });
    expect(clean.clinician?.clinicianId).toBe("clin-brandt");
  });
  it("withdraws the visit note and its addenda, not other outputs, when its problem-list diagnosis is misfiled", async () => {
    const { subject } = await patientWithHistory();
    const { encounterId } = await checkIn(subject, { reason: "Cough" });
    const params = { encounterId };
    const roomed = await nurse().completeRooming({ params, payload: { expectedRevision: 1 } });
    const visit = await physician().saveDocumentation({
      params,
      payload: { expectedRevision: roomed.revision, documentation: documentation() },
    });
    const signed = await physician().sign({ params, payload: { expectedRevision: visit.revision } });
    await physician().addAddendum({
      params,
      payload: { submissionId: crypto.randomUUID(), text: "Follow-up call done" },
    });
    // A separately signed record that only names the encounter is not part of its note.
    const c = t.clinician("dev-brandt").clinician;
    const draft = await c.createDraft({
      params: { subject },
      payload: {
        clientDraftId: crypto.randomUUID(),
        category: "conditions",
        labels: [],
        content: { title: "Unrelated", clinicalStatus: "active", encounterId },
      },
    });
    const named = await c.signOffDraft({
      params: { draftId: draft.id },
      payload: { expectedRevision: draft.revision },
    });
    await physician().retractRecord({
      params: { recordId: named.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Other patient" },
    });
    expect((await physician().clinicalSummary({ params: { subject } })).retractions).toHaveLength(1);
    const recordOf = (cat: string) =>
      signed.published.find((v) => v.header.body.category === cat)?.header.body.recordId;
    const condition = recordOf("conditions");
    if (!condition) throw new Error("No diagnosis record");
    await physician().retractRecord({
      params: { recordId: condition },
      payload: { status: "retracted-wrong-patient", reason: "Diagnosis belongs to another patient" },
    });
    const retracted = new Set(
      (await physician().clinicalSummary({ params: { subject } })).retractions.map((r) => r.recordId as string),
    );
    expect(retracted.has(condition)).toBe(true);
    expect(retracted.has(recordOf("encounters") as string)).toBe(true);
    expect(retracted.has(recordOf("care-plan") as string)).toBe(false);
    // The unrelated record, then the diagnosis, the note and the addendum.
    expect(retracted.size).toBe(4);
  });
  it("syncs labelled outputs and removes wrong-patient records from a linked wallet", async () => {
    const c = t.clinician("dev-brandt").clinician;
    const { subject } = await c.registerPatient({ payload: { displayName: "Rui Costa", birthDate: "1985-03-03" } });
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
    await wallet.link(t.url, (await c.issueLinkCode({ params: { subject } })).code);
    const { encounterId } = await checkIn(subject, { reason: "Low mood" });
    let e = await nurse().saveRooming({
      params: { encounterId },
      payload: {
        expectedRevision: 1,
        rooming: {
          chiefComplaint: "Low mood",
          vitals: { temperatureC: 37.4, heightCm: 170, weightKg: 72 },
          medicationReconciliation: [],
          allergyReview: { state: "reviewed", items: [], added: [{ title: "Latex" }] },
        },
      },
    });
    e = await nurse().completeRooming({ params: { encounterId }, payload: { expectedRevision: e.revision } });
    e = await physician().saveDocumentation({
      params: { encounterId },
      payload: { expectedRevision: e.revision, documentation: documentation({ labels: ["mental-health"] }) },
    });
    const signed = await physician().sign({ params: { encounterId }, payload: { expectedRevision: e.revision } });
    const labelsOf = (cat: string) => signed.published.find((v) => v.header.body.category === cat)?.header.body.labels;
    expect(labelsOf("encounters")).toEqual(["mental-health"]);
    expect(labelsOf("allergies")).toEqual(["mental-health"]);
    expect(labelsOf("vitals")).toEqual(["mental-health"]);

    const allergy = signed.published.find((v) => v.header.body.category === "allergies");
    await physician().retractRecord({
      params: { recordId: allergy?.header.body.recordId as never },
      payload: { status: "retracted-wrong-patient", reason: "belongs to another patient" },
    });
    const summary = await physician().clinicalSummary({ params: { subject } });
    expect(summary.retractions).toMatchObject([
      { status: "retracted-wrong-patient", recordId: allergy?.header.body.recordId },
    ]);
    // The patient-visible audit event never carries the free-text reason.
    const retracted = (await auditTypes()).find((a) => a.type === "record-retracted");
    expect(retracted?.details).not.toHaveProperty("reason");

    // The wallet syncs past record versions with fractional vitals, the new audit types and the assertion.
    await wallet.sync();
    const held = new Set(wallet.records().map((r) => r.version.header.body.versionId as string));
    for (const v of signed.published) expect(held.has(v.header.body.versionId)).toBe(v !== allergy);
  });
});
