import { ClinicianId } from "@glanis/domain";
import { expect, it } from "vitest";
import { openMemoryWallet, startTestNode } from "./testing";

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
    const visitType = await admin.scheduling.createAppointmentType({
      payload: { name: "Same day", active: true, durationMinutes: 20, patientBookable: false, noteTemplateId: null },
    });
    const { encounterId, appointment } = await desk.scheduling.walkIn({
      payload: {
        subject,
        appointmentTypeId: visitType.id,
        clinicianId: ClinicianId.make("clin-brandt"),
        reasonForVisit: "Follow up",
      },
    });
    expect(appointment.status).toBe("checked_in");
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
    const roomed = await nurse.completeRooming({ params, payload: { expectedRevision: saved.revision } });
    expect(roomed.status).toBe("roomed");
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
    expect(wallet.records()).toHaveLength(signed.published.length);
    const problem = signed.published.find((v) => v.header.body.category === "conditions");
    if (!problem) throw Error("Missing problem");
    const { recordId, versionId } = problem.header.body;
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
    if (!note) throw Error("Missing visit note");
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
    expect(wallet.records()).toEqual([]);
  } finally {
    await t.close();
  }
});
