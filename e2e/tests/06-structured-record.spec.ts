import { expect, test } from "@playwright/test";
import {
  linkClinicInPatientApp,
  openClinicianContext,
  openPatientContext,
  readIssuedCode,
  signInClinician,
  signOutClinician,
  startStack,
  syncPatientWallet,
} from "../src/stack";

interface ClinicalSettingsResponse {
  readonly terminologyRegion: string;
  readonly unitSystem: string;
  readonly resultRelease: string;
  readonly resultHoldDays: number;
}

interface EncounterDetail {
  readonly rooming: {
    readonly vitals: {
      readonly temperatureC: number;
      readonly heightCm: number;
      readonly weightKg: number;
      readonly bmi: number;
    };
    readonly allergyReview: {
      readonly added: readonly {
        readonly code?: { readonly code: string };
        readonly category?: string;
        readonly criticality?: string;
        readonly severity?: string;
      }[];
    };
  };
}

interface ChartWithHolds {
  readonly resultHolds: readonly { readonly recordId: string; readonly versionId: string }[];
}

test("structured clinical record: US/metric units, coded entries, flagged results, history & result release policy", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-structured" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const cPage = clinician.page;
    const pPage = patient.page;

    // Seed Rosa Mendes and walk-in encounter
    const rosa = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Rosa Mendes", birthDate: "1969-07-02" },
    });
    const apptType = await stack.api<{ id: string }>("dev-admin", "/scheduling/appointment-types", {
      body: {
        name: "Chronic care review",
        active: true,
        durationMinutes: 20,
        patientBookable: false,
        noteTemplateId: null,
      },
    });
    const walkIn = await stack.api<{ encounterId: string }>("dev-desk", "/scheduling/walk-ins", {
      body: {
        submissionId: crypto.randomUUID(),
        subject: rosa.data.subject,
        appointmentTypeId: apptType.data.id,
        clinicianId: "clin-brandt",
        reasonForVisit: "Fatigue and low mood",
      },
    });
    const subject = rosa.data.subject;
    const encounterId = walkIn.data.encounterId;

    // 1. Switch Northside to US customary units as Admin
    await signInClinician(cPage, "Alex Chen admin · Northside Hospital");
    await expect(cPage.getByText("Clinical coding and units")).toBeVisible();
    await cPage.getByRole("combobox", { name: "Unit system" }).selectOption("us-customary");
    await cPage.getByRole("button", { name: "Save clinical settings" }).click();
    await expect(cPage.getByText("Saved.")).toBeVisible();

    const settings = await stack.api<ClinicalSettingsResponse>("dev-brandt", "/clinical-settings");
    expect(settings.data.terminologyRegion).toBe("eu");
    expect(settings.data.unitSystem).toBe("us-customary");

    // 2. Room in US units & add coded Peanut allergy as Nurse
    await signOutClinician(cPage);
    await signInClinician(cPage, "Ines Moreau nurse · Northside Hospital");
    await cPage
      .getByRole("row", { name: /Rosa Mendes/ })
      .getByRole("button", { name: "Open" })
      .click();
    await cPage.getByLabel("Systolic (mmHg)").fill("132");
    await cPage.getByLabel("Diastolic (mmHg)").fill("84");
    await cPage.getByLabel("Heart rate (bpm)").fill("76");
    await cPage.getByLabel("Temperature (°F)").fill("98.6");
    await cPage.getByLabel("Height (in)").fill("70");
    await cPage.getByLabel("Weight (lb)").fill("180");
    await expect(cPage.getByText("25.8")).toBeVisible();

    await cPage.getByRole("combobox", { name: "Substance" }).fill("peanut");
    await cPage.getByRole("option", { name: /^Peanut SNOMED CT 256349002/ }).click();
    await cPage.getByRole("combobox", { name: "Criticality" }).selectOption("high");
    await cPage.getByRole("textbox", { name: "Reaction" }).fill("Lip swelling, hives");
    await cPage.getByRole("combobox", { name: "Severity" }).selectOption("severe");
    await cPage.getByRole("button", { name: "Add allergy" }).click();
    await expect(cPage.getByText("Reviewed")).toBeVisible();
    await cPage.getByRole("button", { name: "Complete rooming" }).click();
    await expect(cPage.getByRole("button", { name: /^Complet/ })).toHaveCount(0);

    // Verify canonical metric storage on server
    const encDetail = await stack.api<EncounterDetail>("dev-moreau", `/encounters/${encounterId}`);
    expect(encDetail.data.rooming.vitals.temperatureC).toBeCloseTo(37, 1);
    expect(encDetail.data.rooming.vitals.heightCm).toBeCloseTo(177.8, 1);
    expect(encDetail.data.rooming.vitals.weightKg).toBeCloseTo(81.65, 1);
    expect(encDetail.data.rooming.vitals.bmi).toBe(25.8);
    expect(encDetail.data.rooming.allergyReview.added[0]).toMatchObject({
      code: { code: "256349002" },
      category: "food",
      criticality: "high",
      severity: "severe",
    });

    // 3. Physician documents coded diagnosis, medication start, lab, imaging & uncoded referral
    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: "Unsigned encounters" }).click();
    await cPage
      .getByRole("row", { name: /Rosa Mendes/ })
      .getByRole("button", { name: "Open" })
      .click();
    await cPage.getByRole("button", { name: "Start visit" }).click();
    await cPage
      .getByRole("textbox", { name: "Assessment", exact: true })
      .fill("Generalized anxiety disorder with fatigue.");
    await cPage.getByRole("textbox", { name: "Plan", exact: true }).fill("Start sertraline, obtain labs and imaging.");

    // Coded diagnosis + onset date + suggested Mental health label
    await cPage.getByRole("combobox", { name: "Find a diagnosis" }).fill("anxiety");
    await cPage.getByRole("option", { name: /Generalized anxiety disorder ICD-10 F41\.1/ }).click();
    await cPage.getByRole("checkbox", { name: "Add to problem list" }).check();
    await cPage.locator('input[type="date"]').first().fill("2026-09-01");
    await cPage
      .getByRole("button", { name: /Mental health suggested/ })
      .first()
      .click();

    // Coded medication start + suggested Mental health label
    await cPage.getByRole("combobox", { name: "Start medication" }).fill("sertra");
    await cPage.getByRole("option", { name: /^Sertraline/ }).click();
    await cPage.getByLabel("Dose").fill("50");
    await cPage.getByRole("combobox", { name: "Frequency" }).selectOption({ label: "Once daily" });
    await cPage.getByRole("textbox", { name: "Instructions" }).first().fill("Take in the morning");
    await cPage.getByRole("button", { name: "Add to changes" }).click();
    await cPage
      .getByRole("button", { name: /Mental health suggested/ })
      .first()
      .click();

    // Coded lab order
    await cPage.getByRole("combobox", { name: "Find a lab test" }).fill("metabolic");
    await cPage.getByRole("option", { name: /Basic metabolic panel/ }).click();
    await cPage.getByRole("textbox", { name: "Instructions" }).fill("Fasting, within 1 week");
    await cPage.getByRole("button", { name: "Add", exact: true }).click();

    // Coded imaging order
    await cPage.getByRole("combobox", { name: "Type" }).selectOption("imaging");
    await cPage.getByRole("combobox", { name: "Find an imaging study" }).fill("chest");
    await cPage.getByRole("option", { name: /Plain chest X-ray/ }).click();
    await cPage.getByRole("textbox", { name: "Instructions" }).fill("PA and lateral");
    await cPage.getByRole("button", { name: "Add", exact: true }).click();

    // Uncoded referral escape hatch
    await cPage.getByRole("combobox", { name: "Type" }).selectOption("referral");
    await cPage.getByRole("combobox", { name: "Find a referral" }).fill("Sleep clinic");
    await cPage.getByRole("option", { name: /as Uncoded/ }).click();
    await cPage.getByRole("textbox", { name: "Instructions" }).fill("Assess for sleep apnea");
    await cPage.getByRole("button", { name: "Add", exact: true }).click();

    // Review & sign
    await cPage.getByRole("tab", { name: "Review & sign" }).click();
    await expect(cPage.getByText("Everything required is documented.")).toBeVisible();
    await expect(cPage.getByText("Mental health").first()).toBeVisible();
    await cPage.getByRole("button", { name: "Sign encounter" }).click();
    await expect(cPage.getByText("Signed note")).toBeVisible();

    // 4. Chart Summary verification
    await cPage.getByRole("link", { name: "Open chart" }).click();
    await expect(cPage.getByText("Peanut")).toBeVisible();
    await expect(cPage.getByText("SNOMED CT 256349002")).toBeVisible();
    await expect(cPage.getByText("High criticality", { exact: true })).toBeVisible();
    await expect(cPage.getByText("Generalized anxiety disorder")).toBeVisible();
    await expect(cPage.getByText("ICD-10 F41.1")).toBeVisible();
    await expect(cPage.getByText("Sertraline")).toBeVisible();
    await expect(cPage.getByText(/98\.6 °F/)).toBeVisible();
    await expect(
      cPage.getByText("Shared data reflects what the patient consented to and may be incomplete."),
    ).toBeVisible();

    // 5. Flagged laboratory result
    await cPage.getByRole("tab", { name: /^Notes/ }).click();
    await cPage.getByRole("combobox", { name: "Category" }).selectOption("results");
    await cPage.getByRole("textbox", { name: "Title" }).fill("Fasting glucose");
    await cPage.getByRole("combobox", { name: "Add observation" }).fill("glucose");
    await cPage.getByRole("option", { name: /^Glucose \[Mass\/volume\] in Serum or Plasma LOINC 2345-7/ }).click();
    await cPage.getByLabel("Value").fill("142");
    await cPage.getByLabel("Range low").fill("70");
    await cPage.getByLabel("Range high").fill("99");
    await expect(cPage.getByText(/142 mg\/dL \(70–99\) H/)).toBeVisible();
    await cPage.locator("form").getByRole("button", { name: "Sign off" }).click();
    await expect(cPage.getByText("drafts save automatically")).toBeVisible();

    await cPage.getByRole("tab", { name: /^Summary/ }).click();
    await expect(cPage.getByText("Fasting glucose")).toBeVisible();
    await expect(cPage.getByText("Abnormal")).toBeVisible();

    // 6. Structured correction & history
    await cPage.getByRole("tab", { name: /^Record/ }).click();
    await cPage
      .getByRole("row", { name: /Generalized anxiety disorder/ })
      .getByRole("button", { name: "Correct or retract" })
      .click();
    await cPage.getByRole("textbox", { name: "Title" }).fill("Generalized anxiety disorder, moderate");
    await cPage.getByRole("textbox", { name: "Reason" }).fill("Updated severity");
    await cPage.getByRole("button", { name: "Sign correction" }).click();
    await expect(cPage.getByText("Show history (1)")).toBeVisible();
    await cPage.getByRole("checkbox", { name: /^Show history/ }).check();
    await expect(cPage.getByText("Previous version")).toBeVisible();

    // Clinical date validation (API)
    expect(
      (
        await stack.api("dev-brandt", `/patients/${subject}/drafts`, {
          body: {
            clientDraftId: crypto.randomUUID(),
            category: "conditions",
            labels: [],
            content: { title: "Asthma", onsetAt: "60901-02-02" },
          },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await stack.api("dev-brandt", `/patients/${subject}/drafts`, {
          body: {
            clientDraftId: crypto.randomUUID(),
            category: "conditions",
            labels: [],
            content: { title: "Asthma", onsetAt: "2026-09-01" },
          },
        })
      ).status,
    ).toBe(200);

    // 7. Patient App Units toggle (US <-> Metric) & label badges
    await cPage.getByRole("tab", { name: /^Access & link/ }).click();
    await cPage.getByRole("button", { name: "Issue link code" }).click();
    const linkCode = await readIssuedCode(cPage, "Link code — valid until");

    await linkClinicInPatientApp(pPage, stack.coreUrl, linkCode, "Northside Hospital");
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await syncPatientWallet(pPage);
    await expect(pPage.getByText(/Body temperature 98\.6 °F/)).toBeVisible();
    await expect(pPage.getByText(/Body height 70 in/)).toBeVisible();
    await expect(pPage.getByText(/Body weight 180 lb/)).toBeVisible();

    await pPage.getByRole("tab", { name: /^Settings/ }).click();
    await pPage.getByRole("checkbox", { name: /Metric \(°C, cm, kg\)/ }).click();
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await expect(pPage.getByText(/Body temperature 37 °C/)).toBeVisible();
    await expect(pPage.getByText(/Body height 177\.8 cm/)).toBeVisible();
    await expect(pPage.getByText(/Body weight 81\.6 kg/)).toBeVisible();

    // 8. Result release policy (hold for physician review -> Release now)
    // Capture baseline Activity sign-off event count before signing the held result
    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Activity/ }).click();
    await expect(pPage.getByText("A clinician signed off a record").first()).toBeVisible();
    const signOffEventsBefore = await pPage.getByText("A clinician signed off a record").count();

    await signOutClinician(cPage);
    await signInClinician(cPage, "Alex Chen admin · Northside Hospital");
    await cPage.getByRole("combobox", { name: "Release results to the patient" }).selectOption("clinician-review");
    await cPage.getByLabel("Release automatically after (days)").fill("2");
    await cPage.getByRole("button", { name: "Save clinical settings" }).click();
    await expect(cPage.getByText("Saved.")).toBeVisible();

    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: /^Rosa Mendes/ }).click();
    await cPage.getByRole("tab", { name: /^Notes/ }).click();
    await cPage.getByRole("combobox", { name: "Category" }).selectOption("results");
    await cPage.getByRole("textbox", { name: "Title" }).fill("Held fasting glucose");
    await cPage.getByRole("combobox", { name: "Add observation" }).fill("glucose");
    await cPage.getByRole("option", { name: /^Glucose \[Mass\/volume\] in Serum or Plasma LOINC 2345-7/ }).click();
    await cPage.getByLabel("Value").fill("155");
    await cPage.locator("form").getByRole("button", { name: "Sign off" }).click();
    await expect(cPage.getByText("drafts save automatically")).toBeVisible();

    await cPage.getByRole("tab", { name: /^Summary/ }).click();
    await expect(cPage.getByText(/Not yet released to the patient/)).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Release now" })).toBeVisible();

    // Wait for the new sign-off audit event to arrive in Activity before asserting the held result is absent in Records
    await syncPatientWallet(pPage);
    await expect
      .poll(() => pPage.getByText("A clinician signed off a record").count())
      .toBeGreaterThan(signOffEventsBefore);
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await expect(pPage.getByText("Held fasting glucose")).toHaveCount(0);

    // Nurse cannot release held result (403)
    const heldChart = await stack.api<ChartWithHolds>("dev-brandt", `/patients/${subject}/chart`);
    const hold = heldChart.data.resultHolds[0];
    expect(hold).toBeDefined();
    expect(
      (
        await stack.api("dev-moreau", `/records/${hold?.recordId}/release`, {
          body: { expectedVersionId: hold?.versionId },
        })
      ).status,
    ).toBe(403);

    // Physician clicks Release now -> Patient App receives result & release audit event
    await cPage.getByRole("button", { name: "Release now" }).click();
    await expect(cPage.getByText(/Not yet released to the patient/)).toHaveCount(0);

    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await expect(pPage.getByText("Held fasting glucose")).toBeVisible();
    await pPage.getByRole("tab", { name: /^Activity/ }).click();
    await expect(pPage.getByText("A result your clinic held for review was released to you")).toBeVisible();

    // Releasing an already-released result returns 404
    expect(
      (
        await stack.api("dev-brandt", `/records/${hold?.recordId}/release`, {
          body: { expectedVersionId: hold?.versionId },
        })
      ).status,
    ).toBe(404);
  } finally {
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});
