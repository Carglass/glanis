import type { ChartRecord } from "@glanis/api-contract";
import { ClinicianId, verifyRecordVersion } from "@glanis/domain";
import { expect, it } from "vite-plus/test";
import { openMemoryWallet, signRecord, startTestNode } from "./testing";

it("takes a linked walk-in from the desk to the nurse, signer, and patient wallet", async () => {
  const t = await startTestNode();
  try {
    const desk = t.clinician("dev-desk");
    const nurse = t.clinician("dev-moreau").encounters;
    const doctor = t.clinician("dev-brandt");
    const admin = t.clinician("dev-admin");
    const wallet = await openMemoryWallet({ now: () => t.clock.now(), fetch: t.fetch });
    const { subject } = await desk.clinician.registerPatient({
      payload: { displayName: "Maya Day", birthDate: "1990-07-05" },
    });
    const { code } = await desk.clinician.issueLinkCode({ params: { subject } });
    await wallet.link(t.url, code);
    const prior = await signRecord(doctor.clinician, subject, {
      category: "conditions",
      content: { title: "Independent history" },
    });
    await wallet.sync();
    const held = () =>
      wallet
        .records()
        .map((r) => r.version.header.body.versionId)
        .sort();
    expect(held()).toEqual([prior.header.body.versionId]);
    const visitType = await admin.scheduling.createAppointmentType({
      payload: { name: "Same day", active: true, durationMinutes: 20, patientBookable: false, noteTemplateId: null },
    });
    const walkIn = (reasonForVisit: string) =>
      desk.scheduling.walkIn({
        payload: {
          submissionId: crypto.randomUUID(),
          subject,
          appointmentTypeId: visitType.id,
          clinicianId: ClinicianId.make("clin-brandt"),
          reasonForVisit,
        },
      });
    const { encounterId, appointment } = await walkIn("Follow up");
    expect(appointment.status).toBe("checked_in");
    expect(appointment).toMatchObject({ patientName: "Maya Day", birthDate: "1990-07-05" });
    // How far the visit has come, as today's list shows it to every role (the desk included).
    const progress = async () => {
      const { appointments } = await desk.scheduling.listAppointments({
        query: { from: appointment.start, to: new Date(Date.parse(appointment.start) + 60_000).toISOString() },
      });
      return appointments.find((a) => a.id === appointment.id)?.visit;
    };
    expect(await progress()).toEqual({ status: "arrived", roomingStarted: false, roomedAt: null, misfiled: false });
    const params = { encounterId };
    await expect(desk.encounters.get({ params })).rejects.toMatchObject({ status: 403 });
    await expect(admin.encounters.get({ params })).rejects.toMatchObject({ status: 403 });
    const arrived = await nurse.get({ params });
    expect(arrived.status).toBe("arrived");
    expect(arrived.rooming.chiefComplaint).toBe("Follow up");
    const saved = await nurse.saveRooming({
      params,
      payload: {
        expectedRevision: arrived.revision,
        rooming: {
          chiefComplaint: "Follow up",
          vitals: { heightCm: 180, weightKg: 81 },
          medicationReconciliation: [],
          allergyReview: { state: "no-known-allergies", items: [], added: [] },
        },
      },
    });
    expect(saved.rooming.vitals.bmi).toBe(25);
    expect(await progress()).toMatchObject({ status: "arrived", roomingStarted: true });
    const roomed = await nurse.completeRooming({ params, payload: { expectedRevision: saved.revision } });
    expect(roomed.status).toBe("roomed");
    expect(await progress()).toMatchObject({ status: "roomed", roomingStarted: false, roomedAt: roomed.roomedAt });
    const draft = await doctor.encounters.saveDocumentation({
      params,
      payload: {
        expectedRevision: roomed.revision,
        documentation: {
          ...roomed.documentation,
          labels: ["mental-health"],
          sections: roomed.documentation.sections.map((s) => ({ ...s, text: "Reviewed" })),
          diagnoses: [
            { title: "Example problem", code: { system: "test", code: "P1" }, primary: true, addToProblemList: true },
          ],
          carePlan: "Review at next visit",
          orders: [
            { kind: "lab", title: "Test order", instructions: "Once" },
            { kind: "prescription", title: "Example medication", instructions: "Test directions" },
          ],
        },
      },
    });
    const request = { params, payload: { expectedRevision: draft.revision } };
    await expect(nurse.sign(request)).rejects.toMatchObject({ status: 403 });
    const signed = await doctor.encounters.sign(request);
    expect(signed.encounter.status).toBe("signed");
    expect(signed.published.every((v) => v.header.body.labels.includes("mental-health"))).toBe(true);
    expect(signed.published.filter((v) => v.content.order).map((v) => v.header.body.category)).toEqual([
      "care-plan",
      "medications",
    ]);
    expect((await admin.encounters.tracker()).encounters).toHaveLength(0);
    await wallet.sync();
    expect(wallet.records()).toHaveLength(signed.published.length + 1);
    // The chart and sign responses leave signatures out; the wallet still gets and verifies the same signed versions.
    const { records } = await doctor.clinician.chart({ params: { subject } });
    expect(records).toHaveLength(signed.published.length + 1);
    expect(JSON.stringify(signed)).not.toContain('"signatures"');
    expect(JSON.stringify(records)).not.toContain('"signatures"');
    const byVersion = (vs: readonly ChartRecord[]) =>
      new Map(vs.map((v) => [v.header.body.versionId, { body: v.header.body, content: v.content }]));
    const synced = wallet.records().map((r) => r.version);
    expect(byVersion(records)).toEqual(byVersion(synced));
    expect(byVersion([...signed.published, prior])).toEqual(byVersion(synced));
    const organizationKey = wallet.connections()[0]?.organizationKey;
    for (const v of synced) expect(verifyRecordVersion(t.node.crypto, v, organizationKey)).toBe(true);
    const problem = signed.published.find((v) => v.header.body.category === "conditions");
    if (!problem) throw new Error("Missing problem");
    const { recordId, versionId } = problem.header.body;
    // A later note copied the problem, but its independent care plan must survive.
    const later = await walkIn("Later visit");
    const laterParams = { encounterId: later.encounterId };
    const ready = await nurse.completeRooming({ params: laterParams, payload: { expectedRevision: 1 } });
    const laterDraft = await doctor.encounters.saveDocumentation({
      params: laterParams,
      payload: {
        expectedRevision: ready.revision,
        documentation: {
          ...ready.documentation,
          sourceVersionIds: [versionId],
          sections: ready.documentation.sections.map((s) => ({ ...s, text: problem.content.title })),
          diagnoses: draft.documentation.diagnoses.map((d) => ({
            ...d,
            title: "Separate diagnosis",
            addToProblemList: false,
          })),
          // Similar wording alone does not make the standalone plan a copy.
          carePlan: "Independent plan for Example problems",
        },
      },
    });
    const laterSigned = await doctor.encounters.sign({
      params: laterParams,
      payload: { expectedRevision: laterDraft.revision },
    });
    const plan = laterSigned.published.find((v) => v.header.body.category === "care-plan");
    if (!plan) throw new Error("Missing plan");
    await doctor.encounters.addAddendum({
      params: laterParams,
      payload: { submissionId: crypto.randomUUID(), text: "Later addendum" },
    });
    const laterNote = laterSigned.published[0];
    if (!laterNote) throw new Error("Missing later note");
    expect(laterNote.header.body.labels).toContain("mental-health");
    t.clock.advance(60_000);
    const third = await walkIn("Another visit");
    const thirdParams = { encounterId: third.encounterId };
    const thirdReady = await nurse.completeRooming({ params: thirdParams, payload: { expectedRevision: 1 } });
    const thirdDraft = await doctor.encounters.saveDocumentation({
      params: thirdParams,
      payload: {
        expectedRevision: thirdReady.revision,
        documentation: {
          ...laterDraft.documentation,
          sourceVersionIds: [laterNote.header.body.versionId],
          carePlan: "",
        },
      },
    });
    await doctor.encounters.sign({ params: thirdParams, payload: { expectedRevision: thirdDraft.revision } });
    await doctor.encounters.addAddendum({
      params: thirdParams,
      payload: { submissionId: crypto.randomUUID(), text: "Third addendum" },
    });
    const next = await doctor.encounters.correctRecord({
      params: { recordId },
      payload: {
        expectedVersionId: versionId,
        content: { ...problem.content, title: "Corrected" },
        reason: "Spelling",
        labels: [],
      },
    });
    await wallet.sync();
    expect(
      wallet
        .records()
        .filter((r) => r.version.header.body.recordId === recordId)
        .map((r) => r.version.content.title),
    ).toEqual(["Corrected"]);
    await doctor.encounters.retractRecord({
      params: { recordId },
      payload: { status: "entered-in-error", versionId: next.header.body.versionId, reason: "Duplicate" },
    });
    await wallet.sync();
    expect(wallet.records().some((r) => r.version.header.body.recordId === recordId)).toBe(false);
    const note = signed.published.find((v) => v.header.body.category === "encounters");
    if (!note) throw new Error("Missing visit note");
    await doctor.encounters.addAddendum({
      params,
      payload: { submissionId: crypto.randomUUID(), text: "Additional details" },
    });
    await wallet.sync();
    expect(wallet.records().some((r) => r.version.content.text === "Additional details")).toBe(true);
    await doctor.encounters.retractRecord({
      params: { recordId: note.header.body.recordId },
      payload: { status: "retracted-wrong-patient", reason: "Misfiled" },
    });
    await wallet.sync();
    expect(await progress()).toMatchObject({ status: "signed", misfiled: true });
    expect(held()).toEqual([prior.header.body.versionId, plan.header.body.versionId].sort());
    await expect(doctor.encounters.get({ params: laterParams })).rejects.toMatchObject({ status: 404 });
  } finally {
    await t.close();
  }
});
