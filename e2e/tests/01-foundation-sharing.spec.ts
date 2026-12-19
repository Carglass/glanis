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

interface PatientsResponse {
  readonly patients: readonly {
    readonly subject: string;
    readonly displayName: string;
    readonly linked: boolean;
  }[];
}

interface ChartResponse {
  readonly drafts: readonly { readonly id: string; readonly revision: string }[];
  readonly records: readonly {
    readonly header: {
      readonly body: {
        readonly recordId: string;
        readonly versionId: string;
        readonly category: string;
        readonly labels: readonly string[];
      };
    };
    readonly content: { readonly title?: string };
  }[];
  readonly grants: readonly { readonly status: string; readonly deliveredCount: number }[];
  readonly received: readonly { readonly recordId: string; readonly versionId: string; readonly category: string }[];
}

test("foundation end-to-end: sign-in, records, wallet sync, discovery, consent grant, revocation & audit", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-foundation" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const cPage = clinician.page;
    const pPage = patient.page;

    // 1. Clinician sign-in & no-token-in-the-page check
    await signInClinician(cPage, "Dr. Amara Okafor physician · Harbor Family Clinic");
    await expect(cPage.getByText("Open a patient from the list")).toBeVisible();
    await expect(cPage.getByText("Registered at Harbor Family Clinic", { exact: true })).toBeVisible();
    await expect(cPage.getByText("No patients registered at Harbor Family Clinic yet.")).toBeVisible();

    const leaked = await cPage.evaluate(async () => ({
      cookie: document.cookie,
      local: localStorage.length,
      session: sessionStorage.length,
      idb: (await indexedDB.databases()).length,
      caches: (await caches.keys()).length,
    }));
    expect(leaked).toEqual({ cookie: "", local: 0, session: 0, idb: 0, caches: 0 });

    // Register Maya Lindqvist at Harbor Family Clinic
    await cPage.getByRole("button", { name: "+ Register" }).click();
    await cPage.getByRole("textbox", { name: "Full name" }).fill("Maya Lindqvist");
    await cPage.getByLabel("Date of birth").fill("1988-04-12");
    await cPage.getByRole("button", { name: "Register patient" }).click();
    await expect(cPage.getByText("Born")).toBeVisible();
    await expect(cPage.locator(".identity-banner")).toContainText("Maya Lindqvist");
    await expect(cPage.locator(".identity-banner")).toContainText("Harbor Family Clinic");
    await expect(cPage.locator(".identity-banner")).toContainText("App not linked");
    await expect(
      cPage.getByRole("navigation", { name: "Open charts" }).getByRole("link", { name: "Maya Lindqvist" }),
    ).toBeVisible();

    // Reload persistence & API verification
    await cPage.reload();
    await expect(cPage.locator(".identity-banner")).toContainText("Maya Lindqvist");
    const harborPatients = await stack.api<PatientsResponse>("dev-okafor", "/patients");
    expect(harborPatients.status).toBe(200);
    const harborMaya = harborPatients.data.patients.find((p) => p.displayName === "Maya Lindqvist");
    expect(harborMaya).toBeDefined();
    expect(harborMaya?.linked).toBe(false);
    const harborSubject = harborMaya?.subject ?? "";

    // Organization isolation + server-side session revocation check on sign-out
    const preSignOutCookie = (await clinician.context.cookies()).find((c) => c.name === "glanis_session");
    expect(preSignOutCookie?.value).toBeTruthy();
    await signOutClinician(cPage);
    await expect.poll(() => cPage.evaluate(async () => (await fetch("/v1/auth/session")).status)).toBe(401);
    const replayStatus = (
      await fetch(`${stack.coreUrl}/v1/auth/session`, {
        headers: { cookie: `glanis_session=${preSignOutCookie?.value ?? ""}` },
      })
    ).status;
    expect(replayStatus).toBe(401);

    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    // Maya is registered at Harbor only: Northside's list is its own, and says nothing about Harbor.
    await expect(cPage.getByText("No patients registered at Northside Hospital yet.")).toBeVisible();
    await expect(cPage.getByRole("complementary").first()).not.toContainText("Harbor");
    const northsideEmpty = await stack.api<PatientsResponse>("dev-brandt", "/patients");
    expect(northsideEmpty.status).toBe(200);
    expect(northsideEmpty.data.patients).toEqual([]);

    // 2. Clinical records and sign-off across all 5 foundation categories
    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Amara Okafor physician · Harbor Family Clinic");
    await cPage.getByRole("link", { name: /^Maya Lindqvist/ }).click();
    await expect(cPage.getByText("Born")).toBeVisible();
    await cPage.getByRole("tab", { name: /^Notes/ }).click();
    await expect(cPage.getByText("drafts save automatically")).toBeVisible();

    const signOffEntry = async (opts: {
      category: string;
      title: string;
      details?: string;
      label?: string;
      checkDraftApi?: boolean;
    }) => {
      await cPage.getByRole("tab", { name: /^Notes/ }).click();
      await cPage.getByRole("combobox", { name: "Category" }).selectOption({ label: opts.category });
      await cPage.getByRole("textbox", { name: "Title" }).fill(opts.title);
      if (opts.details) {
        await cPage.getByRole("textbox", { name: "Details" }).fill(opts.details);
      }
      if (opts.label) {
        await cPage
          .getByRole("group", { name: "Sensitivity labels" })
          .getByRole("checkbox", { name: opts.label })
          .check();
      }
      await expect(cPage.getByText(/Saved /)).toBeVisible();
      if (opts.checkDraftApi) {
        const draftChart = await stack.api<ChartResponse>("dev-okafor", `/patients/${harborSubject}/chart`);
        expect(draftChart.data.drafts.length).toBeGreaterThanOrEqual(1);
      }
      await cPage.getByRole("button", { name: "Sign off" }).click();
      await expect(cPage.getByText("drafts save automatically")).toBeVisible();
    };

    await signOffEntry({
      category: "Allergies and intolerances",
      title: "Penicillin — anaphylaxis",
      details: "Confirmed childhood reaction",
      checkDraftApi: true,
    });
    await signOffEntry({ category: "Medications", title: "Sertraline 50 mg daily" });
    await signOffEntry({
      category: "Conditions",
      title: "Generalized anxiety disorder",
      label: "Mental health",
    });
    await signOffEntry({ category: "Encounter notes", title: "Follow-up visit note" });
    await signOffEntry({ category: "Pregnancy", title: "Pregnant, 12 weeks" });

    await cPage.getByRole("tab", { name: /^Record/ }).click();
    await expect(cPage.getByText("Showing 5 of 5")).toBeVisible();
    await expect(cPage.getByText("Pregnant, 12 weeks")).toBeVisible();
    await expect(cPage.getByRole("row", { name: /Pregnant, 12 weeks/ })).toContainText("Sexual & reproductive health");
    await expect(cPage.getByRole("row", { name: /Generalized anxiety disorder/ })).toContainText("Mental health");

    const harborChart = await stack.api<ChartResponse>("dev-okafor", `/patients/${harborSubject}/chart`);
    expect(harborChart.status).toBe(200);
    expect(harborChart.data.drafts).toEqual([]);
    expect(harborChart.data.records).toHaveLength(5);
    expect(
      harborChart.data.records.find((r) => r.content.title === "Generalized anxiety disorder")?.header.body.labels,
    ).toEqual(["mental-health"]);
    expect(harborChart.data.records.find((r) => r.content.title === "Pregnant, 12 weeks")?.header.body.labels).toEqual([
      "sexual-reproductive-health",
    ]);

    // 3. Patient app linking and sync (mobile app viewport)
    await cPage.getByRole("tab", { name: /^Access & link/ }).click();
    await cPage.getByRole("button", { name: "Issue link code" }).click();
    const harborCode = await readIssuedCode(cPage, "Link code — valid until");

    await linkClinicInPatientApp(pPage, stack.coreUrl, harborCode, "Harbor Family Clinic");
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await syncPatientWallet(pPage);
    for (const title of [
      "Penicillin — anaphylaxis",
      "Sertraline 50 mg daily",
      "Generalized anxiety disorder",
      "Follow-up visit note",
      "Pregnant, 12 weeks",
    ]) {
      await expect(pPage.getByText(title)).toBeVisible();
    }

    await cPage.getByRole("button", { name: "Refresh" }).click();
    await expect(cPage.locator(".identity-banner")).toContainText("Patient app linked");
    await expect(cPage.getByRole("button", { name: "Issue re-link code" })).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Revoke lost device" })).toBeVisible();

    // 4. Cross-clinic discovery and consent grant (Northside Hospital)
    await signOutClinician(cPage);
    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("button", { name: "+ Register" }).click();
    await cPage.getByRole("textbox", { name: "Full name" }).fill("Maya Lindqvist");
    await cPage.getByLabel("Date of birth").fill("1988-04-12");
    await cPage.getByRole("button", { name: "Register patient" }).click();
    await expect(cPage.getByText("Born")).toBeVisible();

    await cPage.getByRole("tab", { name: /^Access & link/ }).click();
    await cPage.getByRole("button", { name: "Issue link code" }).click();
    const northsideCode = await readIssuedCode(cPage, "Link code — valid until");

    await linkClinicInPatientApp(pPage, stack.coreUrl, northsideCode, "Northside Hospital");

    await cPage.getByRole("button", { name: "Refresh" }).click();
    await expect(cPage.getByText("The patient holds records from other providers in:")).toBeVisible();

    const discoveryGroup = cPage.getByRole("group", { name: "Categories (leave empty for an open request)" });
    await expect(discoveryGroup.getByRole("checkbox", { name: "Allergies and intolerances" })).toBeVisible();
    await expect(discoveryGroup.getByRole("checkbox", { name: "Medications" })).toBeVisible();
    await expect(discoveryGroup.getByRole("checkbox", { name: "Conditions" })).toHaveCount(0);
    await expect(discoveryGroup.getByRole("checkbox", { name: "Encounter notes" })).toHaveCount(0);
    await expect(discoveryGroup.getByRole("checkbox", { name: "Pregnancy" })).toHaveCount(0);

    await discoveryGroup.getByRole("checkbox", { name: "Allergies and intolerances" }).check();
    await discoveryGroup.getByRole("checkbox", { name: "Medications" }).check();
    await cPage.getByRole("combobox", { name: "Purpose" }).selectOption({ label: "Medication review" });
    await cPage.getByRole("textbox", { name: "Reason" }).fill("Pre-operative medication review");
    await cPage.getByRole("button", { name: "Send request" }).click();
    await expect(cPage.getByText("Request sent to the patient")).toBeVisible();
    await expect(cPage.getByText("pending")).toBeVisible();

    // Patient reviews safety warning & approves grant
    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Requests/ }).click();
    await expect(pPage.getByText("Pre-operative medication review")).toBeVisible();
    await pPage.getByRole("button", { name: "Review" }).click();
    await expect(pPage.getByText("Share with Northside Hospital?")).toBeVisible();
    await expect(
      pPage.getByText("You are sharing medications but not pregnancy. Some medicines are unsafe in pregnancy."),
    ).toBeVisible();
    await pPage.getByRole("button", { name: "Share", exact: true }).click();
    await expect(pPage.getByText("approved")).toBeVisible();

    // Northside verifies metadata-only listing and opens Allergy only
    await cPage.getByRole("button", { name: "Refresh" }).click();
    await expect(cPage.getByText("granted")).toBeVisible();
    await cPage.getByRole("tab", { name: /^Shared with us/ }).click();
    await expect(cPage.getByText("Grant active")).toBeVisible();
    await expect(cPage.getByText(/2 records delivered/)).toBeVisible();

    const northsidePatients = await stack.api<PatientsResponse>("dev-brandt", "/patients");
    const northsideSubject =
      northsidePatients.data.patients.find((p) => p.displayName === "Maya Lindqvist")?.subject ?? "";
    const preRevokeChart = await stack.api<ChartResponse>("dev-brandt", `/patients/${northsideSubject}/chart`);
    expect(preRevokeChart.status).toBe(200);
    expect(preRevokeChart.data.grants[0]?.status).toBe("active");
    expect(preRevokeChart.data.grants[0]?.deliveredCount).toBe(2);
    expect(preRevokeChart.text).not.toContain("Penicillin");
    const receivedAllergy = preRevokeChart.data.received.find((r) => r.category === "allergies");
    expect(receivedAllergy).toBeDefined();
    const allergyVersionId = receivedAllergy?.versionId ?? "";
    const allergyRecordId = receivedAllergy?.recordId ?? "";

    const allergyRow = cPage.getByRole("row", { name: /Allergies and intolerances/i });
    const medRow = cPage.getByRole("row", { name: /Medications/i });
    await expect(allergyRow).toContainText("Not opened");
    await expect(medRow).toContainText("Not opened");
    await allergyRow.getByRole("button", { name: "Open" }).click();
    await expect(cPage.getByText("Penicillin — anaphylaxis")).toBeVisible();
    await expect(allergyRow).toContainText("Harbor Family Clinic");
    await expect(medRow).toContainText("Not opened");

    // 5. Grant revocation, retention semantics & audit trail
    await pPage.getByRole("tab", { name: /^Sharing/ }).click();
    await expect(pPage.getByRole("button", { name: "Stop sharing" })).toBeVisible();
    await pPage.getByRole("button", { name: "Stop sharing" }).click();
    await expect(pPage.getByText("Revoked")).toBeVisible();
    await expect(pPage.getByText(/1 sealed/)).toBeVisible();
    await expect(pPage.getByText(/1 deleted/)).toBeVisible();
    await expect(pPage.getByRole("button", { name: "Stop sharing" })).toHaveCount(0);

    await cPage.getByRole("button", { name: "Refresh" }).click();
    await expect(cPage.getByText("Grant revoked")).toBeVisible();
    await expect(cPage.getByText("No records delivered yet.")).toBeVisible();

    const blockedRead = await stack.api("dev-brandt", `/received/${allergyVersionId}`);
    expect(blockedRead.status).toBe(404);

    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Activity/ }).click();
    await expect(pPage.getByText("Your revocation took effect")).toBeVisible();
    await expect(pPage.getByText(/Northside Hospital: signed audit checkpoint #\d+ kept on this device/)).toBeVisible();
    await expect(
      pPage.getByText(/Harbor Family Clinic: signed audit checkpoint #\d+ kept on this device/),
    ).toBeVisible();
    await expect(pPage.getByText("A clinician opened a record you shared")).toBeVisible();
    await expect(pPage.getByText("A record was sealed (kept only for legal retention)")).toBeVisible();
    await expect(pPage.getByText("A record was deleted")).toBeVisible();

    // Post-revocation status notice: Harbor retracts opened allergy & signs a new allergy
    const retractRes = await stack.api("dev-okafor", `/records/${allergyRecordId}/retractions`, {
      body: { status: "retracted-wrong-patient", reason: "Test correction" },
    });
    expect(retractRes.status).toBe(200);

    const newDraft = await stack.api<{ id: string; revision: string }>(
      "dev-okafor",
      `/patients/${harborSubject}/drafts`,
      {
        body: {
          clientDraftId: crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: "New independent allergy" },
        },
      },
    );
    expect(newDraft.ok).toBe(true);
    const newSigned = await stack.api<{ header: { body: { versionId: string } } }>(
      "dev-okafor",
      `/drafts/${newDraft.data.id}/sign-off`,
      { body: { expectedRevision: newDraft.data.revision } },
    );
    expect(newSigned.status).toBe(200);
    const newVersionId = newSigned.data.header.body.versionId;

    await syncPatientWallet(pPage);
    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Activity/ }).click();
    await expect(pPage.getByText("A clinic received a correction to a shared record")).toHaveCount(1);

    const reqRes = await stack.api("dev-brandt", `/patients/${northsideSubject}/access-requests`, {
      body: {
        categories: ["allergies"],
        sensitivityScopes: [],
        purpose: { code: "continuity-of-care", text: "Review" },
        requestedDurationDays: 30,
      },
    });
    expect(reqRes.ok).toBe(true);

    await syncPatientWallet(pPage);
    await pPage.getByRole("tab", { name: /^Requests/ }).click();
    await pPage.getByRole("button", { name: "Review" }).first().click();
    await pPage.getByRole("button", { name: "Share", exact: true }).click();
    await pPage.getByRole("tab", { name: /^Sharing/ }).click();
    await expect(pPage.getByText("1 record delivered")).toBeVisible();

    await cPage.getByRole("button", { name: "Refresh" }).click();
    const afterChart = await stack.api<ChartResponse>("dev-brandt", `/patients/${northsideSubject}/chart`);
    expect(afterChart.data.received.map((r) => r.versionId)).toEqual([newVersionId]);
  } finally {
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});
