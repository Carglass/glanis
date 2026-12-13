import { expect, test } from "@playwright/test";
import {
  linkClinicInPatientApp,
  openClinicianContext,
  openPatientContext,
  signInClinician,
  signOutClinician,
  startStack,
  syncPatientWallet,
} from "../src/stack";

interface EncounterResponse {
  readonly id: string;
  readonly subject: string;
  readonly status: string;
  readonly revision: number;
  readonly requiresNoteReset?: boolean;
  readonly canRemoveWithdrawnPlan?: boolean;
  readonly rooming: { readonly vitals: { readonly bmi?: number } };
  readonly documentation: Record<string, unknown>;
}

test("encounters and signed amendments: rooming, documentation, signing, addendum, correction & retraction", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-encounters" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const cPage = clinician.page;
    const pPage = patient.page;

    // Seed Noor Haddad, Follow-up visit type, Follow-up SOAP default template, walk-in & Patient App link
    const noor = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Encounter", birthDate: "1979-03-22", mrn: "NS-3001" },
    });
    const apptType = await stack.api<{ id: string }>("dev-admin", "/scheduling/appointment-types", {
      body: {
        name: "Follow-up visit",
        active: true,
        durationMinutes: 20,
        patientBookable: false,
        noteTemplateId: null,
      },
    });
    const templates = await stack.api<{
      templates: readonly { id: string; name: string; sections: unknown[]; phrases: unknown[] }[];
    }>("dev-admin", "/note-templates");
    const soap = templates.data.templates.find((t) => t.name === "SOAP note");
    expect(soap).toBeDefined();
    const putTpl = await stack.api("dev-admin", "/note-templates/follow-up-soap", {
      method: "PUT",
      body: {
        name: "Follow-up SOAP",
        visitType: "Follow-up visit",
        sections: soap?.sections ?? [],
        phrases: soap?.phrases ?? [],
      },
    });
    expect(putTpl.ok).toBe(true);
    const walkIn = await stack.api<{ encounterId: string }>("dev-desk", "/scheduling/walk-ins", {
      body: {
        submissionId: crypto.randomUUID(),
        subject: noor.data.subject,
        appointmentTypeId: apptType.data.id,
        clinicianId: "clin-brandt",
        reasonForVisit: "Headache for three days",
      },
    });
    expect(walkIn.ok).toBe(true);
    const encounterId = walkIn.data.encounterId;

    const linkCode = await stack.api<{ code: string }>("dev-desk", `/patients/${noor.data.subject}/link-codes`, {
      body: {},
    });
    await linkClinicInPatientApp(pPage, stack.coreUrl, linkCode.data.code, "Northside Hospital");

    // 1. Nurse rooming with incomplete-vitals confirm dialog + BMI calculation
    await signInClinician(cPage, "Ines Moreau nurse · Northside Hospital");
    await expect(cPage).toHaveURL(/\/clinic\/tracker/);
    await cPage
      .getByRole("row", { name: /Arrived/ })
      .getByRole("button", { name: "Open" })
      .first()
      .click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${encounterId}`));
    await expect(cPage.getByRole("button", { name: "Complete rooming" })).toBeVisible();
    await expect(cPage.getByRole("textbox", { name: "Reason for visit / chief complaint" })).toHaveValue(
      "Headache for three days",
    );

    // Dismiss incomplete-vitals confirm dialog
    let dialogMessage = "";
    cPage.once("dialog", async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.dismiss();
    });
    await cPage.getByRole("button", { name: "Complete rooming" }).click();
    expect(dialogMessage).toContain("Rooming is incomplete");
    await expect(cPage.getByRole("button", { name: "Complete rooming" })).toBeVisible();

    // Enter vitals & No Known Allergies -> BMI 25 -> Complete rooming
    await cPage.getByLabel("Systolic (mmHg)").fill("128");
    await cPage.getByLabel("Diastolic (mmHg)").fill("82");
    await cPage.getByLabel("Heart rate (bpm)").fill("72");
    await cPage.getByLabel("Height (cm)").fill("180");
    await cPage.getByLabel("Weight (kg)").fill("81");
    await cPage.getByRole("checkbox", { name: "No Known Allergies" }).check();
    await expect(cPage.getByText("Reviewed")).toBeVisible();
    await expect(cPage.getByText(/\b25\b/)).toBeVisible();

    await cPage.getByRole("button", { name: "Complete rooming" }).click();
    await expect(cPage.getByRole("button", { name: /^Complet/ })).toHaveCount(0);

    const roomedEnc = await stack.api<EncounterResponse>("dev-moreau", `/encounters/${encounterId}`);
    expect(roomedEnc.data.status).toBe("roomed");
    expect(roomedEnc.data.rooming.vitals.bmi).toBe(25);

    // 2. Physician documentation, review, role boundary checks, and signing
    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage
      .getByRole("row", { name: /Roomed/ })
      .getByRole("button", { name: "Open" })
      .click();
    await cPage.getByRole("button", { name: "Start visit" }).click();
    await expect(cPage.getByRole("combobox", { name: "Template" })).toHaveValue("follow-up-soap");

    await cPage.getByRole("textbox", { name: "Assessment", exact: true }).fill("Tension-type headache, no red flags.");
    await cPage
      .getByRole("textbox", { name: "Plan", exact: true })
      .fill("Hydration, sleep hygiene, review in two weeks.");

    await cPage.getByRole("combobox", { name: "Find a diagnosis" }).fill("tension");
    await cPage.getByRole("option", { name: /Tension-type headache.*ICD-10 G44\.2/ }).click();
    await cPage.getByRole("checkbox", { name: "Add to problem list" }).check();

    await cPage.getByRole("combobox", { name: "Type", exact: true }).selectOption({ label: "Lab" });
    await cPage.getByRole("combobox", { name: "Find a lab test" }).fill("metabolic");
    await cPage.getByRole("option", { name: /Basic metabolic panel/ }).click();
    await cPage.getByRole("textbox", { name: "Instructions" }).fill("Fasting, this week");
    await cPage.getByRole("button", { name: "Add", exact: true }).click();
    await cPage.getByRole("textbox", { name: "Care plan" }).fill("Headache diary; return if worsening.");
    await expect(cPage.getByText(/Saved /)).toBeVisible();

    await cPage.getByRole("tab", { name: "Review & sign" }).click();
    await expect(cPage.getByText("Everything required is documented.")).toBeVisible();

    // API role boundary checks before signing
    expect(
      (await stack.api("dev-moreau", `/encounters/${encounterId}/sign`, { body: { expectedRevision: 1 } })).status,
    ).toBe(403);
    expect((await stack.api("dev-desk", `/encounters/${encounterId}`)).status).toBe(403);
    expect((await stack.api("dev-admin", `/encounters/${encounterId}`)).status).toBe(403);

    await cPage.getByRole("button", { name: "Sign encounter" }).click();
    await expect(cPage.getByText("Signed note")).toBeVisible();
    await expect(cPage.getByText(/Signed by Dr\. Lucas Brandt \(physician\)/)).toBeVisible();

    // Wallet sync receives all 6 published records
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await syncPatientWallet(pPage);
    for (const expected of [
      "No known allergies",
      "Tension-type headache",
      "Vital signs",
      "Basic metabolic panel",
      "Care plan",
      "Visit note — Follow-up visit",
    ]) {
      await expect(pPage.getByText(expected).first()).toBeVisible();
    }

    const signedChart = await stack.api<{ records: readonly unknown[] }>(
      "dev-brandt",
      `/patients/${noor.data.subject}/chart`,
    );
    expect(signedChart.data.records).toHaveLength(6);

    // 3. Signed visit amendments: addendum, correction + history, entered-in-error, wrong-patient retraction
    await cPage.getByRole("link", { name: "Open chart" }).click();
    await cPage.getByRole("tab", { name: /^Visits/ }).click();
    await cPage.locator('li:has-text("Signed")').getByRole("link", { name: "Open visit" }).click();
    await expect(cPage.getByRole("textbox", { name: "New addendum" })).toBeVisible();

    await cPage.getByRole("textbox", { name: "New addendum" }).fill("Patient reports improvement after hydration.");
    await cPage.getByRole("button", { name: "Add addendum" }).click();
    await expect(cPage.getByText(/Dr\. Lucas Brandt \(physician\),/)).toBeVisible();

    await cPage.getByRole("link", { name: "Open chart" }).click();
    await cPage.getByRole("tab", { name: /^Record/ }).click();
    await cPage
      .getByRole("row", { name: /Tension-type headache/ })
      .getByRole("button", { name: "Correct or retract" })
      .click();
    await cPage.getByRole("textbox", { name: "Title" }).fill("Tension-type headache, episodic");
    await cPage.getByRole("textbox", { name: "Reason" }).fill("More specific wording");
    await cPage.getByRole("button", { name: "Sign correction" }).click();
    await expect(cPage.getByText("Show history (1)")).toBeVisible();
    await cPage.getByRole("checkbox", { name: /^Show history/ }).check();
    const currentRow = cPage.getByRole("row", { name: /Tension-type headache, episodic/ });
    const previousRow = cPage.getByRole("row", { name: /Previous version/ });
    await expect(currentRow).toBeVisible();
    await expect(previousRow).toContainText("Tension-type headache");
    await expect(previousRow).not.toContainText("Tension-type headache, episodic");

    // Verify corrected version reaches the patient wallet before marking it entered in error
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("Tension-type headache, episodic")).toBeVisible();

    // Mark corrected problem entered-in-error
    await cPage
      .getByRole("row", { name: /Tension-type headache, episodic/ })
      .getByRole("button", { name: "Correct or retract" })
      .click();
    await cPage.getByRole("combobox", { name: "Amendment" }).selectOption({ label: "Entered in error" });
    await cPage.getByRole("textbox", { name: "Reason" }).fill("Duplicate diagnosis entry");
    await cPage.getByRole("button", { name: "Confirm retraction" }).click();
    await expect(cPage.getByRole("row", { name: /Tension-type headache, episodic/ })).toContainText("Entered in error");

    // Patient wallet sync receives addendum & drops withdrawn CONDITIONS section
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("Patient reports improvement after hydration.")).toBeVisible();
    await expect
      .poll(async () => pPage.evaluate(() => /CONDITIONS/i.test(document.body.textContent ?? "")))
      .toBe(false);

    // Retract visit as wrong patient
    await cPage
      .getByRole("row", { name: /Visit note — Follow-up visit/ })
      .getByRole("button", { name: "Retract" })
      .click();
    await cPage
      .getByRole("combobox", { name: "Amendment" })
      .selectOption({ label: "Wrong patient · retract all versions" });
    await cPage.getByRole("textbox", { name: "Reason" }).fill("Wrong patient chart");
    await cPage.getByRole("button", { name: "Confirm retraction" }).click();
    await expect(cPage.getByText("No signed-off entries.")).toBeVisible();
    await cPage.getByRole("tab", { name: /^Visits/ }).click();
    await expect(cPage.getByText("Retracted · wrong patient")).toBeVisible();

    // Patient wallet empties on sync & encounter API returns 404
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("No records yet")).toBeVisible();
    expect((await stack.api("dev-brandt", `/encounters/${encounterId}`)).status).toBe(404);
    const retractedChart = await stack.api<{ records: readonly unknown[] }>(
      "dev-brandt",
      `/patients/${noor.data.subject}/chart`,
    );
    expect(retractedChart.data.records).toEqual([]);
  } finally {
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});

test("encounters edge cases: blocked draft plan withdrawal, note citation reset & cancelled visit", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-encounters-blocked" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    const cPage = clinician.page;
    await cPage.clock.install();
    const noor = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Blocked", birthDate: "1979-03-22", mrn: "NS-3002" },
    });
    const apptType = await stack.api<{ id: string }>("dev-admin", "/scheduling/appointment-types", {
      body: {
        name: "Follow-up visit",
        active: true,
        durationMinutes: 20,
        patientBookable: false,
        noteTemplateId: null,
      },
    });
    const makeInProgressEncounter = async () => {
      const w = await stack.api<{ encounterId: string }>("dev-desk", "/scheduling/walk-ins", {
        body: {
          submissionId: crypto.randomUUID(),
          subject: noor.data.subject,
          appointmentTypeId: apptType.data.id,
          clinicianId: "clin-brandt",
          reasonForVisit: "Checkup",
        },
      });
      const enc = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${w.data.encounterId}`);
      const roomed = await stack.api("dev-brandt", `/encounters/${w.data.encounterId}/rooming/complete`, {
        body: { expectedRevision: enc.data.revision },
      });
      expect(roomed.ok).toBe(true);
      const enc2 = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${w.data.encounterId}`);
      const started = await stack.api("dev-brandt", `/encounters/${w.data.encounterId}/documentation`, {
        method: "PUT",
        body: { expectedRevision: enc2.data.revision, documentation: enc2.data.documentation },
      });
      expect(started.ok).toBe(true);
      return w.data.encounterId;
    };

    const signSourceCondition = async (title: string) => {
      const d = await stack.api<{ id: string; revision: string }>(
        "dev-brandt",
        `/patients/${noor.data.subject}/drafts`,
        {
          body: {
            clientDraftId: crypto.randomUUID(),
            category: "conditions",
            labels: [],
            content: { title },
          },
        },
      );
      const s = await stack.api<{ header: { body: { recordId: string; versionId: string } } }>(
        "dev-brandt",
        `/drafts/${d.data.id}/sign-off`,
        { body: { expectedRevision: d.data.revision } },
      );
      return s.data.header.body;
    };

    // 1. Care-plan-only citation withdrawal -> Remove withdrawn care plan preserves unfinished rooming height & saved note
    const enc1Id = await makeInProgressEncounter();
    const src1 = await signSourceCondition("Withdrawn plan source");
    const enc1 = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${enc1Id}`);
    const savedDoc = {
      ...enc1.data.documentation,
      sections: [
        { key: "assessment", title: "Assessment", text: "Preserved assessment text." },
        { key: "plan", title: "Plan", text: "Preserved plan text." },
      ],
      carePlan: "Cited plan",
      carePlanSourceVersionIds: [src1.versionId],
    };
    const putDoc1 = await stack.api("dev-brandt", `/encounters/${enc1Id}/documentation`, {
      method: "PUT",
      body: { expectedRevision: enc1.data.revision, documentation: savedDoc },
    });
    expect(putDoc1.ok).toBe(true);

    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage
      .getByRole("row", { name: /Noor Blocked/ })
      .getByRole("button", { name: "Open" })
      .first()
      .click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${enc1Id}`));
    await cPage.getByRole("tab", { name: "Rooming" }).click();
    await cPage.getByLabel("Height (cm)").fill("12.");

    await stack.api("dev-brandt", `/records/${src1.recordId}/retractions`, {
      body: { status: "retracted-wrong-patient", reason: "Test correction" },
    });
    const enc1After = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${enc1Id}`);
    expect(enc1After.data.requiresNoteReset).toBe(true);
    expect(enc1After.data.canRemoveWithdrawnPlan).toBe(true);

    // Navigate away and back within the SPA (preserving in-memory rooming edit) after query cache stales (~5s)
    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage.clock.fastForward(6_000);
    await cPage
      .getByRole("row", { name: /Noor Blocked/ })
      .getByRole("button", { name: "Open" })
      .first()
      .click();
    await expect(cPage.getByText("Note unavailable")).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Remove withdrawn care plan" })).toBeVisible();

    // Dismissing Start a clean note leaves the blocked screen intact
    cPage.once("dialog", (d) => d.dismiss());
    await cPage.getByRole("button", { name: "Start a clean note" }).click();
    await expect(cPage.getByText("Note unavailable")).toBeVisible();

    // Accepting Remove withdrawn care plan unblocks the note while preserving unfinished rooming height & saved sections
    cPage.once("dialog", (d) => d.accept());
    await cPage.getByRole("button", { name: "Remove withdrawn care plan" }).click();
    await expect(cPage.getByText("Note unavailable")).toHaveCount(0);

    await cPage.getByRole("tab", { name: "Rooming" }).click();
    await expect(cPage.getByLabel("Height (cm)")).toHaveValue("12.");

    const enc1Restored = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${enc1Id}`);
    expect(enc1Restored.data.requiresNoteReset).not.toBe(true);
    expect(enc1Restored.data.documentation.carePlan).toBe("");
    expect(enc1Restored.data.documentation.sections).toEqual(savedDoc.sections);

    // 2. Note-body citation withdrawal -> only Start a clean note offered; then cancel visit keeping unsaved copy
    const enc2Id = await makeInProgressEncounter();
    const src2 = await signSourceCondition("Withdrawn note source");
    const enc2 = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${enc2Id}`);
    await stack.api("dev-brandt", `/encounters/${enc2Id}/documentation`, {
      method: "PUT",
      body: {
        expectedRevision: enc2.data.revision,
        documentation: { ...enc2.data.documentation, sourceVersionIds: [src2.versionId] },
      },
    });

    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage
      .getByRole("row", { name: /Noor Blocked/ })
      .getByRole("button", { name: "Open" })
      .nth(1)
      .click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${enc2Id}`));
    await cPage.getByRole("tab", { name: "Rooming" }).click();
    await cPage.getByLabel("Height (cm)").fill("12.");

    await stack.api("dev-brandt", `/records/${src2.recordId}/retractions`, {
      body: { status: "retracted-wrong-patient", reason: "Test correction" },
    });

    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage.clock.fastForward(6_000);
    await cPage
      .getByRole("row", { name: /Noor Blocked/ })
      .getByRole("button", { name: "Open" })
      .nth(1)
      .click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${enc2Id}`));
    await expect(cPage.getByText("Note unavailable")).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Start a clean note" })).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Remove withdrawn care plan" })).toHaveCount(0);

    // Navigate via Calendar with unfinished height retained, cancel encounter, go back -> Discard my unsaved copy
    await cPage.getByRole("link", { name: "Calendar" }).click();

    const enc2Cur = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${enc2Id}`);
    const cancelled = await stack.api("dev-brandt", `/encounters/${enc2Id}/cancel`, {
      body: { expectedRevision: enc2Cur.data.revision, reason: "Patient left" },
    });
    expect(cancelled.ok).toBe(true);

    await cPage.clock.fastForward(6_000);
    await cPage.goBack();
    await expect(cPage.getByText("Cancelled visit")).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Discard my unsaved copy" })).toBeVisible();
    await cPage.getByRole("button", { name: "Discard my unsaved copy" }).click();
    await expect(cPage.getByRole("button", { name: "Discard my unsaved copy" })).toHaveCount(0);
  } finally {
    await clinician?.context.close();
    await stack.close();
  }
});
