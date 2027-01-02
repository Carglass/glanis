import { expect, test } from "@playwright/test";
import {
  createVisitType,
  type GlanisStack,
  linkClinicInPatientApp,
  openClinicianContext,
  openPatientContext,
  signInClinician,
  signOutClinician,
  signRecord,
  startStack,
  syncPatientWallet,
  walkIn,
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
  const stack = await startStack();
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
    const visitTypeId = await createVisitType(stack, "Follow-up visit");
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
    const encounterId = await walkIn(stack, noor.data.subject, visitTypeId, "Headache for three days");

    const linkCode = await stack.api<{ code: string }>("dev-desk", `/patients/${noor.data.subject}/link-codes`, {
      body: {},
    });
    await linkClinicInPatientApp(pPage, stack.coreUrl, linkCode.data.code, "Northside Hospital");

    // 1. Nurse rooming with incomplete-vitals confirm dialog + BMI calculation
    await signInClinician(cPage, "Ines Moreau nurse · Northside Hospital");
    // Home names the next patient; opening the (audited) visit stays the nurse's click.
    await expect(cPage.getByRole("heading", { level: 1, name: /Noor/ })).toBeVisible();
    await cPage.getByRole("link", { name: "Room patient" }).click();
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
    await expect.poll(() => dialogMessage).toContain("Rooming is incomplete");
    await expect(cPage.getByRole("button", { name: "Complete rooming" })).toBeVisible();

    // Enter vitals & No Known Allergies -> BMI 25 -> Complete rooming
    await cPage.getByLabel("Systolic (mmHg)").fill("128");
    await cPage.getByLabel("Diastolic (mmHg)").fill("82");
    await cPage.getByLabel("Heart rate (bpm)").fill("72");
    await cPage.getByLabel("Height (cm)").fill("180");
    await cPage.getByLabel("Weight (kg)").fill("81");
    await cPage.getByRole("checkbox", { name: "No Known Allergies" }).check();
    await expect(cPage.getByText("Reviewed")).toBeVisible();
    await expect(cPage.locator(".enc-bmi output")).toHaveText("25");

    await cPage.getByRole("button", { name: "Complete rooming" }).click();
    await expect(cPage.getByRole("button", { name: /^Complet/ })).toHaveCount(0);

    const roomedEnc = await stack.api<EncounterResponse>("dev-moreau", `/encounters/${encounterId}`);
    expect(roomedEnc.data.status).toBe("roomed");
    expect(roomedEnc.data.rooming.vitals.bmi).toBe(25);

    // 2. Physician documentation, review, role boundary checks, and signing
    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await expect(cPage.getByText("Ready for you").first()).toBeVisible();
    await cPage.getByRole("link", { name: "Open visit" }).click();
    // The overview: what the nurse just recorded, before anything is started.
    await expect(cPage.getByRole("region", { name: "Reason for visit" })).toContainText("Headache for three days");
    await expect(cPage.getByRole("region", { name: "Vitals" })).toContainText("BP 128/82 mmHg");
    await expect(cPage.getByRole("region", { name: "Allergies" })).toContainText("No known allergies");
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

    await cPage.getByRole("button", { name: "Review & sign" }).click();
    await expect(cPage.getByText("Everything required is documented.")).toBeVisible();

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
    await expect(pPage.locator("body")).not.toContainText(/conditions/i);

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
  const stack = await startStack();
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    const cPage = clinician.page;
    await cPage.clock.install();
    const noor = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Blocked", birthDate: "1979-03-22", mrn: "NS-3002" },
    });
    const visitTypeId = await createVisitType(stack, "Follow-up visit");
    const makeInProgressEncounter = async () => {
      const encounterId = await walkIn(stack, noor.data.subject, visitTypeId, "Checkup");
      const enc = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${encounterId}`);
      const roomed = await stack.api("dev-brandt", `/encounters/${encounterId}/rooming/complete`, {
        body: { expectedRevision: enc.data.revision },
      });
      expect(roomed.ok).toBe(true);
      const enc2 = await stack.api<EncounterResponse>("dev-brandt", `/encounters/${encounterId}`);
      const started = await stack.api("dev-brandt", `/encounters/${encounterId}/documentation`, {
        method: "PUT",
        body: { expectedRevision: enc2.data.revision, documentation: enc2.data.documentation },
      });
      expect(started.ok).toBe(true);
      return encounterId;
    };

    const signSourceCondition = (title: string) =>
      signRecord(stack, "dev-brandt", noor.data.subject, "conditions", title);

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
    // The same patient has two visits here, so rows are told apart by the visit they open.
    const visitRow = (id: string) =>
      cPage.getByRole("region", { name: "Today's patients" }).locator(`a[href="/encounters/${id}"]`);
    await visitRow(enc1Id).click();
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
    await cPage.getByRole("link", { name: "My day" }).click();
    await cPage.clock.fastForward(6_000);
    await visitRow(enc1Id).click();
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

    // Today's list looks again every half minute.
    await cPage.clock.fastForward(31_000);
    await visitRow(enc2Id).click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${enc2Id}`));
    await cPage.getByRole("tab", { name: "Rooming" }).click();
    await cPage.getByLabel("Height (cm)").fill("12.");

    await stack.api("dev-brandt", `/records/${src2.recordId}/retractions`, {
      body: { status: "retracted-wrong-patient", reason: "Test correction" },
    });

    await cPage.getByRole("link", { name: "My day" }).click();
    await cPage.clock.fastForward(6_000);
    await visitRow(enc2Id).click();
    await expect(cPage).toHaveURL(new RegExp(`/encounters/${enc2Id}`));
    await expect(cPage.getByText("Note unavailable")).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Start a clean note" })).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Remove withdrawn care plan" })).toHaveCount(0);

    // Navigate via Calendar with unfinished height retained, cancel encounter, go back -> Discard my unsaved copy
    await cPage.getByRole("link", { name: "Schedule" }).click();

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

/** Dr. Brandt orders a potassium test on a new visit. */
async function placePotassiumOrder(stack: GlanisStack, subject: string): Promise<string> {
  const visitTypeId = await createVisitType(stack, "Follow-up visit");
  const visit = `/encounters/${await walkIn(stack, subject, visitTypeId, "Checkup")}`;
  const arrived = await stack.api<EncounterResponse>("dev-brandt", visit);
  const roomed = await stack.api<EncounterResponse>("dev-brandt", `${visit}/rooming/complete`, {
    body: { expectedRevision: arrived.data.revision },
  });
  const code = { system: "http://hl7.org/fhir/sid/icd-10", code: "I10" };
  await stack.api("dev-brandt", `${visit}/documentation`, {
    method: "PUT",
    body: {
      expectedRevision: roomed.data.revision,
      documentation: {
        ...roomed.data.documentation,
        diagnoses: [{ code, title: "Hypertension", primary: true, addToProblemList: false }],
      },
    },
  });
  const order = await stack.api<{ id: string }>("dev-brandt", `${visit}/lab-orders`, {
    body: {
      submissionId: crypto.randomUUID(),
      title: "Potassium",
      code: { system: "http://loinc.org", code: "2823-3" },
      instructions: "Fasting",
      diagnoses: [code],
      expectedBy: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10),
    },
  });
  expect((await stack.api("dev-brandt", `/lab-orders/${order.data.id}/authorize`, { body: {} })).ok).toBe(true);
  return order.data.id;
}

test("laboratory requisition: a physician prints a placed order from its visit", async ({ browser }) => {
  const stack = await startStack();
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  try {
    clinician = await openClinicianContext(browser, stack);
    const { page } = clinician;
    // Counts the print dialogs and keeps the printed page, which goes away after printing.
    await page.addInitScript(() => {
      window.print = () => window.parent.document.body.setAttribute("data-printed", document.body.innerText);
    });
    const patient = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Requisition", birthDate: "1979-03-22", mrn: "NS-3003" },
    });
    const orderId = await placePotassiumOrder(stack, patient.data.subject);

    await signInClinician(page, "Dr. Lucas Brandt physician · Northside Hospital");
    await page.getByRole("link", { name: "Noor Requisition" }).first().click();
    await page.getByRole("button", { name: "Print requisition for Potassium" }).click();
    const printed = page.locator("body");
    await expect(printed).toHaveAttribute("data-printed", new RegExp(orderId));
    await expect(printed).toHaveAttribute("data-printed", /Noor Requisition/);
    await expect(printed).toHaveAttribute("data-printed", /Specimen source/);

    // Locking takes the printed page away, and an answer that arrives afterwards opens no print dialog.
    await expect(page.locator("iframe")).toHaveCount(1);
    await printed.evaluate((body) => body.removeAttribute("data-printed"));
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/requisition", async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    });
    const asked = page.waitForRequest("**/requisition");
    await page.getByRole("button", { name: "Print requisition for Potassium" }).click();
    await asked;
    await page.getByRole("button", { name: /^Lock/ }).click();
    await expect(page.getByText("Workspace locked")).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
    const answered = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/requisition"));
    answer();
    await answered;
    await page.waitForTimeout(300);
    await expect(page.locator("iframe")).toHaveCount(0);
    await expect(printed).not.toHaveAttribute("data-printed");
  } finally {
    await clinician?.context.close();
    await stack.close();
  }
});

/** A laboratory that reports on one order of one patient, and can correct and cancel its report. */
async function simulatedLab(stack: GlanisStack, patient: Record<string, string>, orderId: string) {
  const laboratory = "Tidewater Laboratory (demo)";
  const source = await stack.api<{ token: string }>("dev-admin", "/report-sources", {
    body: { name: "Bayside Exchange (demo)", authors: [laboratory] },
  });
  const issued = Date.now();
  const deliver = async (status: "final" | "corrected" | "cancelled", value: number, interpretation: string) => {
    const sent = await stack.api(source.data.token, "/report-deliveries", {
      body: {
        reportId: "TW-1",
        status,
        orderId,
        author: { organization: laboratory },
        patient,
        issuedAt: new Date(issued + { final: 0, corrected: 1000, cancelled: 2000 }[status]).toISOString(),
        result: {
          title: "Potassium",
          code: { system: "http://loinc.org", code: "2823-3" },
          observations: [{ name: "Potassium", value, unit: "mmol/L", interpretation }],
        },
      },
    });
    expect(sent.ok).toBe(true);
  };
  return { deliver };
}

test("laboratory result review: a critical result and its correction each wait on the chart and in the in-basket", async ({
  browser,
}) => {
  const stack = await startStack();
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;
  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const [cPage, pPage] = [clinician.page, patient.page];
    const person = { displayName: "Noor Result", birthDate: "1979-03-22", mrn: "NS-3004" };
    const { subject } = (await stack.api<{ subject: string }>("dev-desk", "/patients", { body: person })).data;
    const orderId = await placePotassiumOrder(stack, subject);
    const code = await stack.api<{ code: string }>("dev-desk", `/patients/${subject}/link-codes`, { body: {} });
    await linkClinicInPatientApp(pPage, stack.coreUrl, code.data.code, "Northside Hospital");
    const { deliver } = await simulatedLab(stack, person, orderId);

    await deliver("final", 6.9, "critical-high");
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: "Results 1" }).click();
    const waiting = cPage.getByRole("main").getByRole("listitem");
    await expect(waiting).toContainText(/Noor Result.*Urgent · review by.*For Dr\. Lucas Brandt/);
    await waiting.getByRole("link", { name: "Noor Result" }).click();
    const panel = cPage.getByRole("region", { name: "1 result to review" });
    await expect(panel).toContainText("Potassium 6.9 mmol/L");
    await panel.getByLabel("Note to the patient (optional)").fill("Your potassium is high. Please come in today.");
    await expect(panel).toContainText("It goes to the patient’s app when you close the review.");
    await panel.getByLabel("Assign a follow-up").check();
    await panel.getByLabel("What to do").fill("Repeat the test today");
    await panel.getByLabel("Assign to").selectOption({ label: "Ines Moreau" });
    await panel.getByLabel("Due").fill(new Date().toISOString().slice(0, 10));
    await panel.getByRole("button", { name: "Acknowledge and close review" }).click();
    await expect(panel).toHaveCount(0);
    const results = cPage.getByRole("region", { name: "Recent results" });
    await expect(results).toContainText("Reviewed by Dr. Lucas Brandt");
    const followUps = cPage.getByRole("region", { name: "1 open follow-up" });
    await expect(followUps).toContainText(/Due.*For Ines Moreau/);
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("Your potassium is high. Please come in today.")).toHaveCount(1);

    await deliver("corrected", 4.1, "normal");
    await cPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(panel).toContainText("Corrected by the laboratory");
    await expect(panel).toContainText("Potassium 4.1 mmol/L");
    await expect(panel).toContainText("Dr. Lucas Brandt reviewed what the laboratory reported before");
    // The result to review, and the note that is now about a replaced value.
    await expect(cPage.getByRole("link", { name: "Results 2" })).toBeVisible();
    await expect(cPage.getByRole("region", { name: "2 open follow-ups" })).toContainText(
      "Note to the patient is out of date",
    );

    // The patient has the corrected result although nobody has reviewed it yet.
    await syncPatientWallet(pPage);
    await expect(
      pPage.getByText("Your clinic signed this for an earlier version of the report, which has changed since."),
    ).toBeVisible();
    await expect(pPage.getByText("Corrected by the laboratory: this replaces what it reported before.")).toBeVisible();
    await expect(pPage.getByText(/Potassium 4\.1 mmol\/L/)).toBeVisible();
    await expect(pPage.getByText(/Potassium 6\.9/)).toHaveCount(0);

    await deliver("cancelled", 4.1, "normal");
    await cPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(results).toContainText("Cancelled by the laboratory");
    await expect(results).toContainText("Potassium 4.1 mmol/L");
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("Cancelled by the laboratory: do not rely on this result.")).toBeVisible();
  } finally {
    await clinician?.context.close();
    await patient?.context.close();
    await stack.close();
  }
});

test("a result under another name: a physician matches it, and a nurse tells the patient, who has no app", async ({
  browser,
}) => {
  const stack = await startStack();
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  try {
    clinician = await openClinicianContext(browser, stack);
    const { page } = clinician;
    const person = { displayName: "Noor Unlinked", birthDate: "1979-03-22", mrn: "NS-3005" };
    const { subject } = (await stack.api<{ subject: string }>("dev-desk", "/patients", { body: person })).data;
    const orderId = await placePotassiumOrder(stack, subject);
    const { deliver } = await simulatedLab(stack, { ...person, displayName: "Noor Married" }, orderId);
    await deliver("final", 4.1, "normal");

    await signInClinician(page, "Dr. Lucas Brandt physician · Northside Hospital");
    await page.getByRole("link", { name: "Results 1" }).click();
    const held = page.getByRole("region", { name: "Reports not on a chart yet" });
    await expect(held).toContainText("Patient name differs");
    await held.getByRole("button", { name: "Open report" }).click();
    await expect(held).toContainText(/The laboratory names Noor Married.*MRN NS-3005/);
    await expect(held).toContainText("Potassium 4.1 mmol/L");
    await held.getByLabel("Reason for your decision").fill("Confirmed the new name by telephone");
    await held.getByLabel("Find the patient").fill("NS-3005");
    await held.getByRole("combobox", { name: /^Patient/ }).selectOption({ index: 1 });
    await held.getByRole("combobox", { name: /^Order/ }).selectOption({ index: 1 });
    await held.getByRole("button", { name: "Attach to this order" }).click();
    await expect(held).toHaveCount(0);

    await page.getByRole("main").getByRole("link", { name: "Noor Unlinked" }).click();
    const review = page.getByRole("region", { name: "1 result to review" });
    await review.getByLabel("Note to the patient (optional)").fill("Your potassium is normal.");
    await review.getByLabel("Who contacts the patient").selectOption({ label: "Ines Moreau" });
    await review.getByRole("button", { name: "Acknowledge and close review" }).click();
    await expect(review).toHaveCount(0);

    await signOutClinician(page);
    await signInClinician(page, "Ines Moreau nurse · Northside Hospital");
    await page.getByRole("link", { name: "Results 1" }).click();
    const followUps = page.getByRole("region", { name: "Follow-ups" });
    await expect(followUps).toContainText(/Noor Unlinked.*Contact the patient.*For Ines Moreau/);
    await followUps.getByRole("link", { name: "Noor Unlinked" }).click();
    const contact = page.getByRole("region", { name: "1 open follow-up" });
    await expect(contact).toContainText("Signed note: “Your potassium is normal.”");
    await contact.getByRole("button", { name: "Record attempt" }).click();
    await expect(contact).toContainText("Phone · No answer · Ines Moreau");
    await contact.getByLabel("Outcome").selectOption({ label: "Reached and told" });
    await contact.getByRole("button", { name: "Record attempt" }).click();
    await expect(contact).toHaveCount(0);
    const done = page.getByRole("region", { name: "0 open follow-ups" });
    await done.getByText("1 closed follow-up").click();
    await expect(done).toContainText("Phone · Reached and told · Ines Moreau");
  } finally {
    await clinician?.context.close();
    await stack.close();
  }
});
