import { OrganizationId } from "@glanis/domain";
import { expect, it } from "vite-plus/test";
import { updateStaff } from "../services/practice";
import { startTestNode } from "./testing";

it("keeps registry edits local, requires duplicate review, and limits access by role", async () => {
  const t = await startTestNode();
  try {
    const desk = t.clinician("dev-desk").clinician;
    const nurse = t.clinician("dev-moreau").clinician;
    const admin = t.clinician("dev-admin").clinician;
    const harbor = t.clinician("dev-okafor").clinician;
    const payload = {
      displayName: "Lee Diaz",
      birthDate: "2000-03-01",
      phone: "(010) 123-4567",
      email: "lee@example.org",
      mrn: "N123",
    };
    const p = await desk.registerPatient({ payload });
    const params = { subject: p.subject };
    expect(p).toMatchObject({ ...payload, linked: false, revision: 1 });
    await expect(
      desk.registerPatient({ payload: { ...payload, mrn: "n123", confirmDistinct: true } }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    for (const match of [{ displayName: "LEE  DIAZ" }, { phone: "0101234567" }, { email: "LEE@example.org" }]) {
      await expect(
        desk.registerPatient({ payload: { displayName: "Other", birthDate: payload.birthDate, ...match } }),
      ).rejects.toMatchObject({ status: 409, code: "possible_duplicate" });
    }
    const distinct = await desk.registerPatient({ payload: { ...payload, mrn: "N456", confirmDistinct: true } });
    expect(distinct.subject).not.toBe(p.subject);
    const update = { params, payload: { ...payload, phone: "555-0123", expectedRevision: 1 } };
    await expect(desk.editPatient(update)).resolves.toMatchObject({ phone: "555-0123", revision: 2 });
    await expect(desk.editPatient(update)).rejects.toMatchObject({ status: 409 });
    await expect(harbor.editPatient(update)).rejects.toMatchObject({ status: 404 });
    expect((await harbor.registerPatient({ payload })).subject).not.toBe(p.subject);
    await expect(admin.listPatients()).rejects.toMatchObject({ status: 403 });
    for (const user of [admin, desk]) {
      await expect(user.chart({ params })).rejects.toMatchObject({ status: 403 });
      await expect(
        user.createDraft({
          params,
          payload: { clientDraftId: "forbidden", category: "vitals", content: { title: "BP" }, labels: [] },
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(desk.issueLinkCode({ params })).resolves.toHaveProperty("code");
    const draft = await nurse.createDraft({
      params,
      payload: { clientDraftId: "staged", category: "vitals", content: { title: "BP" }, labels: [] },
    });
    await expect(
      nurse.signOffDraft({ params: { draftId: draft.id }, payload: { expectedRevision: draft.revision } }),
    ).rejects.toMatchObject({ status: 403 });
    expect((await nurse.chart({ params })).records).toHaveLength(0);
  } finally {
    await t.close();
  }
});

it("restricts staff changes and audit metadata to local administrators", async () => {
  const t = await startTestNode();
  try {
    const admin = t.clinician("dev-admin").practice;
    const desk = t.clinician("dev-desk");
    await expect(desk.practice.staff()).rejects.toMatchObject({ status: 403 });
    const staff = await admin.staff();
    expect(staff.map((s) => s.id)).not.toContain("clin-okafor");
    const target = staff.find((s) => s.role === "receptionist");
    if (!target) throw new Error("missing desk");
    const p = await desk.clinician.registerPatient({ payload: { displayName: "Private", birthDate: "1984-09-01" } });
    const payload = { role: "nurse", active: false, previousRole: "receptionist", previousActive: true } as const;
    await expect(admin.updateStaff({ params: { id: target.id }, payload })).resolves.toMatchObject({ active: false });
    const currentAdmin = staff.find((s) => s.role === "admin");
    if (!currentAdmin) throw new Error("missing admin");
    // The request was authenticated as an admin before the organization lock was acquired.
    await expect(
      t.node.runEffect(
        updateStaff(
          {
            kind: "clinician",
            organizationId: OrganizationId.make("org-northside"),
            clinicianId: target.id,
            role: "admin",
            displayName: target.displayName,
          },
          currentAdmin.id,
          { ...payload, previousRole: "admin" },
        ),
      ),
    ).rejects.toThrow(/Staff authorization changed/);
    await expect(desk.clinician.me()).rejects.toMatchObject({ status: 401 });
    const audit = await admin.exportAudit();
    expect(audit.map((e) => e.type)).toContain("staff-updated");
    expect(JSON.stringify(audit)).not.toContain(p.subject);
    expect(JSON.stringify(audit)).not.toContain(p.displayName);
  } finally {
    await t.close();
  }
});
