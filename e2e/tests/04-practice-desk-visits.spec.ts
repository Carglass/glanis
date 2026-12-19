import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import {
  linkClinicInPatientApp,
  openClinicianContext,
  openPatientContext,
  readIssuedCode,
  signInClinician,
  signOutClinician,
  startStack,
} from "../src/stack";

const CLINIC_DAY_START = "2026-06-10T10:00:00.000Z"; // Wednesday 10:00 UTC

interface AppointmentItem {
  readonly id: string;
  readonly status: string;
  readonly walkIn: boolean;
  readonly encounterId: string | null;
  readonly bookedBy: string;
  readonly checkInSource: string | null;
  readonly reasonForVisit: string | null;
  readonly cancelReason: string | null;
}

interface AppointmentsResponse {
  readonly appointments: readonly AppointmentItem[];
}

test("clinic day: practice setup, front desk registration & calendar, and Patient App visits", async ({ browser }) => {
  const stack = await startStack({ nodeId: "e2e-clinic-day", time: CLINIC_DAY_START });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const cPage = clinician.page;
    const pPage = patient.page;

    // 0. Before any setup the front desk is told why it cannot book, not just shown empty pickers.
    await signInClinician(cPage, "Sam Patel receptionist · Northside Hospital");
    await expect(
      cPage.getByRole("status").filter({ hasText: "Booking is not set up: no appointment types, no bookable hours." }),
    ).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Book", exact: true })).toBeDisabled();
    await expect(cPage.getByRole("button", { name: "Walk-in" })).toBeDisabled();
    await expect(cPage.locator(".sched-colhead").filter({ hasText: "Dr. Lucas Brandt" })).toContainText(
      "No bookable hours",
    );
    await signOutClinician(cPage);

    // 1. Practice and scheduling setup as Admin (Alex Chen)
    await signInClinician(cPage, "Alex Chen admin · Northside Hospital");
    await expect(cPage.getByText("Practice administration")).toBeVisible();
    const clinicNav = cPage.getByRole("navigation", { name: "Clinic day" });
    await expect(clinicNav.getByRole("link", { name: "Scheduling" })).toBeVisible();
    await expect(clinicNav.getByRole("link", { name: "Unsigned encounters" })).toBeVisible();
    await expect(clinicNav.getByRole("link", { name: "Practice" })).toBeVisible();
    await expect(cPage.getByRole("heading", { name: "Patients" })).toHaveCount(0);

    // Clinic settings: cancel cutoff = 0, check-in code required = true
    await clinicNav.getByRole("link", { name: "Scheduling" }).click();
    await expect(cPage.getByText("Provider schedules")).toBeVisible();
    const readiness = cPage.getByRole("region", { name: "Booking readiness" });
    await expect(readiness.getByRole("heading", { name: "Before the front desk can book" })).toBeVisible();
    await expect(readiness).toContainText("Add an active appointment type");
    await expect(readiness).toContainText("Add bookable hours for Dr. Lucas Brandt");
    await cPage.getByRole("spinbutton", { name: "App cancel/reschedule cutoff (hours)" }).fill("0");
    await cPage.getByRole("checkbox", { name: "App check-in requires the front-desk code" }).check();
    await cPage.getByRole("button", { name: "Save settings" }).click();
    await expect(cPage.getByText("Saved.")).toBeVisible();

    // Add patient-bookable appointment type "Follow-up visit" (20 min)
    await cPage.getByRole("button", { name: "Add type" }).click();
    await cPage.getByRole("textbox", { name: "Name" }).fill("Follow-up visit");
    await cPage.getByRole("spinbutton", { name: "Duration (min)" }).fill("20");
    await cPage.getByRole("button", { name: "Add", exact: true }).click();
    await expect(cPage.getByText("Patient-bookable")).toBeVisible();

    // Add full-day blocks for Dr. Lucas Brandt on Wednesday (today) and Thursday (tomorrow)
    const addBlock = async (day: string) => {
      await cPage.getByRole("button", { name: "Add block" }).click();
      await cPage.getByRole("combobox", { name: "Day" }).selectOption({ label: day });
      await cPage.getByLabel("Start").fill("00:00");
      await cPage.getByLabel("End").fill("00:00");
      await cPage.getByRole("spinbutton", { name: "Slot (min)" }).fill("20");
      await cPage.getByRole("button", { name: "Add", exact: true }).click();
      await expect(
        cPage.locator(".sched-row").filter({ hasText: day }).filter({ hasText: "00:00–24:00" }),
      ).toBeVisible();
    };
    await addBlock("Wednesday");
    await addBlock("Thursday");
    await expect(readiness.getByRole("heading", { name: "Ready for booking" })).toBeVisible();

    // Create Follow-up SOAP note template from built-in SOAP note
    await clinicNav.getByRole("link", { name: "Practice" }).click();
    await cPage.getByRole("button", { name: "Use as starting point" }).first().click();
    await cPage.getByRole("textbox", { name: "Template name" }).fill("Follow-up SOAP");
    await cPage.getByRole("combobox", { name: "Default for" }).selectOption({ label: "Follow-up visit" });
    await cPage.getByRole("button", { name: "Save template" }).click();
    await expect(cPage.getByText("Follow-up visit · 4 sections")).toBeVisible();

    // Verify staff accounts list (admin's own row disabled)
    await expect(cPage.getByRole("combobox", { name: "Role for Alex Chen" })).toBeDisabled();
    await expect(cPage.getByRole("combobox", { name: "Role for Dr. Lucas Brandt" })).toBeEnabled();
    await expect(cPage.getByRole("combobox", { name: "Role for Ines Moreau" })).toBeEnabled();
    await expect(cPage.getByRole("combobox", { name: "Role for Sam Patel" })).toBeEnabled();

    // Export de-identified practice audit JSON
    const auditDownloadPromise = cPage.waitForEvent("download");
    await cPage.getByRole("button", { name: "Download audit log (JSON)" }).click();
    const auditDownload = await auditDownloadPromise;
    expect(auditDownload.suggestedFilename()).toBe("practice-audit.json");
    const auditPath = await auditDownload.path();
    expect(auditPath).toBeTruthy();
    const auditJson = JSON.parse(readFileSync(auditPath ?? "", "utf8")) as readonly Record<string, unknown>[];
    expect(auditJson.length).toBeGreaterThan(0);
    for (const entry of auditJson) {
      expect(entry.subject).toBeUndefined();
      expect(entry.details).toBeUndefined();
    }

    // Verify API persistence & admin/desk role boundary
    const settingsRes = await stack.api<{ selfCheckInRequiresCode: boolean; patientCancelCutoffHours: number }>(
      "dev-admin",
      "/scheduling/settings",
    );
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.data.selfCheckInRequiresCode).toBe(true);
    expect(settingsRes.data.patientCancelCutoffHours).toBe(0);

    const deskStaffRes = await stack.api("dev-desk", "/practice/staff");
    expect(deskStaffRes.status).toBe(403);

    // 2. Front desk registration & calendar as Receptionist (Sam Patel)
    await signOutClinician(cPage);
    await signInClinician(cPage, "Sam Patel receptionist · Northside Hospital");
    await expect(cPage.getByText("Check-in code")).toBeVisible();
    await expect(clinicNav.getByRole("link", { name: "Calendar" })).toBeVisible();

    const checkInCode =
      (await cPage.locator('[title^="Patient App check-in code"] strong').textContent())?.trim() ?? "";
    expect(checkInCode).toMatch(/^\d{6}$/);

    // Register Noor Haddad with MRN, phone, email -> registration-only view (no chart tabs)
    await cPage.getByRole("button", { name: "+ Register" }).click();
    await cPage.getByRole("textbox", { name: "Full name" }).fill("Noor Haddad");
    await cPage.getByLabel("Date of birth").fill("1979-03-22");
    await cPage.getByRole("textbox", { name: "MRN (optional)" }).fill("NS-1001");
    await cPage.getByRole("textbox", { name: "Phone" }).fill("+1 555 0100 222");
    await cPage.getByRole("textbox", { name: "Email" }).fill("noor@example.org");
    await cPage.getByRole("button", { name: "Register patient" }).click();
    await expect(cPage.getByText("Noor Haddad · 1979-03-22")).toBeVisible();
    await expect(cPage.getByText("MRN NS-1001 · +1 555 0100 222 · noor@example.org")).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Issue link code" })).toBeVisible();
    await expect(cPage.getByRole("tab", { name: /^Record/ })).toHaveCount(0);

    // Search sidebar by phone, MRN, email, and non-match
    const searchBox = cPage.getByRole("searchbox", { name: "Search patients" });
    for (const query of ["555-0100", "NS-1001", "noor@"]) {
      await searchBox.fill(query);
      await expect(
        cPage.getByRole("navigation", { name: "Patients" }).getByRole("link", { name: /^Noor Haddad/ }),
      ).toBeVisible();
    }
    await searchBox.fill("zzz-no-match");
    await expect(cPage.getByText("No one registered at Northside Hospital matches.")).toBeVisible();
    await searchBox.fill("");

    // Duplicate guard check (API + UI form warning and Confirm separate patient button)
    const dupRes = await stack.api<{ code: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Haddad", birthDate: "1979-03-22" },
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.data.code).toBe("possible_duplicate");

    await cPage.getByRole("button", { name: "+ Register" }).click();
    await cPage.getByRole("textbox", { name: "Full name" }).fill("Noor Haddad");
    await cPage.getByLabel("Date of birth").fill("1979-03-22");
    await cPage.getByRole("button", { name: "Register patient" }).click();
    await expect(cPage.getByText(/Possible duplicate\. Review MRN NS-1001/)).toBeVisible();
    await expect(cPage.getByRole("button", { name: "Confirm separate patient" })).toBeVisible();

    // A person seen at another clinic is not in this clinic's list: the desk is told why, without
    // naming any other clinic, and registers them here from the intake card made in their app.
    await pPage.getByRole("tab", { name: /^Settings/ }).click();
    await pPage.getByRole("textbox", { name: "Full name" }).fill("Maya Lindqvist");
    await pPage.getByRole("textbox", { name: "Date of birth (YYYY-MM-DD)" }).fill("1988-04-12");
    await pPage.getByRole("textbox", { name: "Email (optional)" }).fill("maya@example.org");
    await pPage.getByRole("button", { name: "Make intake card" }).click();
    const intakeCard = (await pPage.getByLabel("Intake card").textContent())?.trim() ?? "";
    expect(intakeCard).toMatch(/^glanis-intake-1\./);

    await clinicNav.getByRole("link", { name: "Calendar" }).click();
    const details = cPage.getByRole("complementary", { name: "Details" });
    await expect(cPage.locator(".sched-block").first()).toBeAttached();
    await cPage.getByRole("button", { name: "Book", exact: true }).click();
    // Opening registration drops any earlier choice, so nothing can be booked for the wrong patient.
    await details
      .getByRole("combobox", { name: "Patient" })
      .selectOption({ label: "Noor Haddad · 1979-03-22 · MRN NS-1001" });
    await details.getByRole("button", { name: "Register new patient" }).click();
    await details.getByRole("button", { name: "Back to search" }).click();
    await expect(details.getByRole("combobox", { name: "Patient" })).toHaveValue("");
    await details.getByRole("textbox", { name: "Find patient" }).fill("Maya");
    await expect(
      details.getByRole("status").filter({ hasText: "No one registered at Northside Hospital matches “Maya”." }),
    ).toContainText("Patients register separately at each clinic.");
    await details.getByRole("button", { name: "Register new patient" }).click();
    await expect(details.getByRole("textbox", { name: "Full name" })).toHaveValue("Maya");
    await details.getByRole("textbox", { name: "Intake card from the patient's app (optional)" }).fill(intakeCard);
    await expect(details.getByText("Filled in from the patient's intake card.")).toBeVisible();
    await expect(details.getByRole("textbox", { name: "Full name" })).toHaveValue("Maya Lindqvist");
    await expect(details.getByRole("textbox", { name: "Email" })).toHaveValue("maya@example.org");
    await details.getByRole("button", { name: "Register patient" }).click();
    await expect(details.getByRole("combobox", { name: "Patient" }).locator("option:checked")).toHaveText(
      /^Maya Lindqvist · 1988-04-12 · MRN /,
    );

    // A day without bookable hours says so, and offers the next open time.
    await details
      .getByRole("combobox", { name: "Appointment type" })
      .selectOption({ label: "Follow-up visit (20 min)" });
    await details.getByLabel("Day").fill("2026-06-13");
    await expect(details.getByText("No provider has bookable hours on")).toBeVisible();
    await details.getByRole("button", { name: /^Next open: / }).click();
    await expect(details.getByRole("listbox", { name: "Open times" }).getByRole("option").first()).toBeVisible();
    await expect(details.getByLabel("Day")).toHaveValue("2026-06-17");
    await details.getByRole("button", { name: "Close" }).click();

    // Book appointment #1 (first open slot today -> kept for Patient App check-in)
    await cPage.getByRole("button", { name: "Book", exact: true }).click();
    await details
      .getByRole("combobox", { name: "Patient" })
      .selectOption({ label: "Noor Haddad · 1979-03-22 · MRN NS-1001" });
    await details
      .getByRole("combobox", { name: "Appointment type" })
      .selectOption({ label: "Follow-up visit (20 min)" });
    await details.getByRole("listbox", { name: "Open times" }).getByRole("option").first().click();
    await details.getByRole("textbox", { name: "Reason for visit (optional)" }).fill("Blood pressure follow-up");
    await details.getByRole("button", { name: "Book", exact: true }).click();
    await expect(cPage.getByText("1 scheduled")).toBeVisible();
    await expect(details.getByRole("button", { name: "No-show" })).toBeDisabled();

    // Book, reschedule & cancel appointment #2
    await cPage.getByRole("button", { name: "Book", exact: true }).first().click();
    await details
      .getByRole("combobox", { name: "Patient" })
      .selectOption({ label: "Noor Haddad · 1979-03-22 · MRN NS-1001" });
    await details
      .getByRole("combobox", { name: "Appointment type" })
      .selectOption({ label: "Follow-up visit (20 min)" });
    await details.getByRole("listbox", { name: "Open times" }).getByRole("option").first().click();
    await details.getByRole("button", { name: "Book", exact: true }).click();
    await expect(cPage.getByText("2 scheduled")).toBeVisible();

    await details.getByRole("button", { name: "Reschedule" }).click();
    await details.getByRole("listbox", { name: "Open times" }).getByRole("option").last().click();
    await details.getByRole("button", { name: "Move appointment" }).click();
    await expect(details.getByText(/rescheduled/)).toBeVisible();

    await details.getByRole("button", { name: "Cancel", exact: true }).click();
    await details.getByRole("textbox", { name: "Reason" }).fill("Patient called to cancel");
    await details.getByRole("button", { name: "Cancel appointment" }).click();
    await expect(cPage.getByText("1 cancelled")).toBeVisible();
    await expect(details.getByText("Cancelled: Patient called to cancel")).toBeVisible();

    // Walk-in #3
    await cPage.getByRole("button", { name: "Walk-in" }).click();
    await details
      .getByRole("combobox", { name: "Patient" })
      .selectOption({ label: "Noor Haddad · 1979-03-22 · MRN NS-1001" });
    await details
      .getByRole("combobox", { name: "Appointment type" })
      .selectOption({ label: "Follow-up visit (20 min)" });
    await details.getByRole("combobox", { name: "Provider" }).selectOption({ label: "Dr. Lucas Brandt" });
    await details.getByRole("textbox", { name: "Reason for visit (optional)" }).fill("Headache for three days");
    await details.getByRole("button", { name: "Check in walk-in" }).click();
    await expect(cPage.getByText("1 checked in")).toBeVisible();
    await expect(details.getByText(/via front desk/)).toBeVisible();

    // Verify reason-for-visit redaction (null for desk, present for physician)
    const day = "2026-06-10";
    const deskAppts = await stack.api<AppointmentsResponse>(
      "dev-desk",
      `/scheduling/appointments?from=${day}T00:00:00Z&to=${day}T23:59:59Z`,
    );
    const drAppts = await stack.api<AppointmentsResponse>(
      "dev-brandt",
      `/scheduling/appointments?from=${day}T00:00:00Z&to=${day}T23:59:59Z`,
    );
    expect(deskAppts.data.appointments).toHaveLength(3);
    expect(deskAppts.data.appointments.every((a) => a.reasonForVisit === null)).toBe(true);
    expect(drAppts.data.appointments.map((a) => a.reasonForVisit)).toEqual(
      expect.arrayContaining(["Blood pressure follow-up", "Headache for three days"]),
    );

    // Issue link code from Registration & app link
    await details.getByRole("link", { name: "Registration & app link" }).click();
    await cPage.getByRole("button", { name: "Issue link code" }).click();
    const linkCode = await readIssuedCode(cPage, "Link code — valid until");

    // 3. Patient App Visits (mobile viewport)
    await linkClinicInPatientApp(pPage, stack.coreUrl, linkCode, "Northside Hospital");
    await pPage.getByRole("tab", { name: /^Visits/ }).click();
    await expect(pPage.getByText(/Blood pressure follow-up/)).toBeVisible();
    await expect(pPage.getByRole("button", { name: "I'm here — check in" })).toBeVisible();

    // Book a future visit (tomorrow -> outside check-in window)
    await pPage.getByRole("button", { name: "Book a visit" }).click();
    await pPage.getByRole("checkbox", { name: /Thu 11 Jun/ }).click();
    await pPage.getByRole("checkbox", { name: /09:00 · Dr\. Lucas Brandt/ }).click();
    await pPage.getByPlaceholder("Reason for visit (optional)").fill("Medication review");
    await pPage.getByRole("button", { name: "Book", exact: true }).click();
    await expect(pPage.getByText(/Booked for/)).toBeVisible();
    await expect(pPage.getByText(/Check in from this app from/)).toBeVisible();

    // Reschedule the future visit
    await pPage.getByRole("button", { name: "Reschedule" }).nth(1).click();
    await pPage.getByRole("checkbox", { name: /Thu 11 Jun/ }).click();
    await pPage.getByRole("checkbox", { name: "09:40" }).click();
    await pPage.getByRole("button", { name: "Move visit" }).click();
    await expect(pPage.getByText(/Moved to/)).toBeVisible();

    // Cancel the future visit (immediate, no confirm)
    await pPage.getByRole("button", { name: "Cancel visit" }).nth(1).click();
    await expect(pPage.getByText("Your visit was cancelled.")).toBeVisible();

    // Refuse wrong check-in code (server-side 403) then succeed with real desk code
    await pPage.getByRole("button", { name: "I'm here — check in" }).click();
    const wrongCode = checkInCode === "000000" ? "000001" : "000000";
    await pPage.getByRole("textbox", { name: "Check-in code" }).fill(wrongCode);
    await pPage.getByRole("button", { name: "Check in", exact: true }).click();
    await expect(pPage.getByText("Enter the check-in code shown at the front desk.")).toBeVisible();

    await pPage.getByRole("textbox", { name: "Check-in code" }).fill(checkInCode);
    await pPage.getByRole("button", { name: "Check in", exact: true }).click();
    await expect(pPage.getByText("You're checked in.")).toBeVisible();

    // Confirm Patient App check-in and app-cancelled visit via API
    const afterAppts = await stack.api<AppointmentsResponse>(
      "dev-brandt",
      "/scheduling/appointments?from=2026-06-10T00:00:00Z&to=2026-06-12T00:00:00Z",
    );
    expect(afterAppts.data.appointments.some((a) => a.checkInSource === "patient-app" && a.encounterId !== null)).toBe(
      true,
    );
    expect(afterAppts.data.appointments.some((a) => a.bookedBy === "patient" && a.status === "cancelled")).toBe(true);
  } finally {
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});

test("clinic day edge cases: lost-response walk-in retry and stale-visit conflict in Patient App", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-clinic-edge", time: CLINIC_DAY_START });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    // Seed appointment type, Wednesday + Thursday blocks, cancel cutoff = 0, and patient via API
    const settingsPut = await stack.api("dev-admin", "/scheduling/settings", {
      method: "PUT",
      body: {
        timeZone: "UTC",
        selfCheckInOpensMinutesBefore: 60,
        selfCheckInClosesMinutesAfter: 30,
        patientCancelCutoffHours: 0,
        patientBookingHorizonDays: 30,
        selfCheckInRequiresCode: false,
      },
    });
    expect(settingsPut.ok).toBe(true);
    const apptType = await stack.api<{ id: string }>("dev-admin", "/scheduling/appointment-types", {
      body: {
        name: "Follow-up visit",
        active: true,
        durationMinutes: 20,
        patientBookable: true,
        noteTemplateId: null,
      },
    });
    for (const weekday of [3, 4]) {
      const tpl = await stack.api("dev-admin", "/scheduling/schedule-templates", {
        body: {
          clinicianId: "clin-brandt",
          weekday,
          startTime: "00:00",
          endTime: "00:00",
          slotMinutes: 20,
          effectiveFrom: "2026-06-10",
          effectiveTo: null,
        },
      });
      expect(tpl.ok).toBe(true);
    }
    const noor = await stack.api<{ subject: string }>("dev-desk", "/patients", {
      body: { displayName: "Noor Retry", birthDate: "1979-03-22", mrn: "NS-2001" },
    });
    const linkRes = await stack.api<{ code: string }>("dev-desk", `/patients/${noor.data.subject}/link-codes`, {
      body: {},
    });

    // 1. Walk-in lost-response idempotent retry (produces exactly 1 walk-in)
    const cPage = clinician.page;
    await signInClinician(cPage, "Sam Patel receptionist · Northside Hospital");
    await expect(cPage.getByText("Check-in code")).toBeVisible();
    const details = cPage.getByRole("complementary", { name: "Details" });

    // 0. Registering in place still selects the new patient when the clinic's list cannot load.
    const failList = (route: import("@playwright/test").Route) =>
      route.request().method() === "GET" ? route.fulfill({ status: 503, body: "{}" }) : route.fallback();
    await cPage.route("**/v1/patients", failList);
    await cPage.reload();
    await expect(cPage.getByText("Check-in code")).toBeVisible();
    await cPage.getByRole("button", { name: "Walk-in" }).click();
    await details.getByRole("button", { name: "Register new patient" }).click();
    await details.getByRole("textbox", { name: "Full name" }).fill("Kai Offline");
    await details.getByLabel("Date of birth").fill("1990-01-01");
    await details.getByRole("button", { name: "Register patient" }).click();
    await expect(details.getByRole("combobox", { name: "Patient" }).locator("option:checked")).toHaveText(
      /^Kai Offline · 1990-01-01 · MRN /,
    );
    await cPage.unroute("**/v1/patients", failList);
    await cPage.reload();
    await expect(cPage.getByText("Check-in code")).toBeVisible();

    await cPage.getByRole("button", { name: "Walk-in" }).click();
    await details
      .getByRole("combobox", { name: "Patient" })
      .selectOption({ label: "Noor Retry · 1979-03-22 · MRN NS-2001" });
    await details
      .getByRole("combobox", { name: "Appointment type" })
      .selectOption({ label: "Follow-up visit (20 min)" });
    await details.getByRole("combobox", { name: "Provider" }).selectOption({ label: "Dr. Lucas Brandt" });

    await cPage.evaluate(() => {
      const orig = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const res = await orig(...args);
        if (res.ok && res.url.endsWith("/scheduling/walk-ins")) {
          window.fetch = orig;
          throw new TypeError("Lost response");
        }
        return res;
      };
    });

    await details.getByRole("button", { name: "Check in walk-in" }).click();
    await expect(cPage.getByText(/Lost response|network|retry|couldn't|failed/i).first()).toBeVisible();
    await details.getByRole("button", { name: "Check in walk-in" }).click();
    await expect(cPage.getByText("1 checked in")).toBeVisible();

    const walkIns = await stack.api<AppointmentsResponse>(
      "dev-brandt",
      "/scheduling/appointments?from=2026-06-10T00:00:00Z&to=2026-06-10T23:59:59Z",
    );
    expect(walkIns.data.appointments.filter((a) => a.walkIn)).toHaveLength(1);

    // 2. Stale visit conflicts in Patient App: reschedule, cancel, and check-in
    const booked = await stack.api<{ id: string; revision: number }>("dev-desk", "/scheduling/appointments", {
      body: {
        subject: noor.data.subject,
        appointmentTypeId: apptType.data.id,
        clinicianId: "clin-brandt",
        start: "2026-06-11T09:00:00.000Z",
        reasonForVisit: null,
      },
    });
    expect(booked.ok).toBe(true);

    const pPage = patient.page;
    await linkClinicInPatientApp(pPage, stack.coreUrl, linkRes.data.code, "Northside Hospital");
    await pPage.getByRole("tab", { name: /^Visits/ }).click();

    // 2a. Stale reschedule: open Reschedule, desk moves to 11:00, patient submits 10:00 -> refreshed to 11:00
    await expect(pPage.getByRole("button", { name: "Reschedule" })).toBeVisible();
    await pPage.getByRole("button", { name: "Reschedule" }).click();
    await pPage.getByRole("checkbox", { name: /Thu 11 Jun/ }).click();
    await pPage.getByRole("checkbox", { name: "10:00" }).click();

    const moved1 = await stack.api<{ revision: number }>(
      "dev-desk",
      `/scheduling/appointments/${booked.data.id}/reschedule`,
      {
        body: {
          start: "2026-06-11T11:00:00.000Z",
          expectedRevision: booked.data.revision,
        },
      },
    );
    expect(moved1.ok).toBe(true);

    await pPage.getByRole("button", { name: "Move visit" }).click();
    await expect(pPage.getByRole("button", { name: "Move visit" })).toHaveCount(0);
    await expect(pPage.getByText(/Thu 11 Jun · 11:00/)).toBeVisible();

    // 2b. Stale cancel: desk moves to 12:00 before patient clicks Cancel visit -> conflict refreshes to 12:00, stays Booked
    const moved2 = await stack.api<{ revision: number }>(
      "dev-desk",
      `/scheduling/appointments/${booked.data.id}/reschedule`,
      {
        body: {
          start: "2026-06-11T12:00:00.000Z",
          expectedRevision: moved1.data.revision,
        },
      },
    );
    expect(moved2.ok).toBe(true);

    await pPage.getByRole("button", { name: "Cancel visit" }).click();
    await expect(pPage.getByText(/Thu 11 Jun · 12:00/)).toBeVisible();

    const afterStaleCancel = await stack.api<AppointmentsResponse>(
      "dev-brandt",
      "/scheduling/appointments?from=2026-06-11T00:00:00Z&to=2026-06-11T23:59:59Z",
    );
    expect(afterStaleCancel.data.appointments.find((a) => a.id === booked.data.id)?.status).toBe("scheduled");

    // 2c. Stale check-in: open Check in on today's visit (10:20), desk moves within window (10:40), submit -> stays scheduled at 10:40
    const todayBooked = await stack.api<{ id: string; revision: number }>("dev-desk", "/scheduling/appointments", {
      body: {
        subject: noor.data.subject,
        appointmentTypeId: apptType.data.id,
        clinicianId: "clin-brandt",
        start: "2026-06-10T10:20:00.000Z",
        reasonForVisit: null,
      },
    });
    expect(todayBooked.ok).toBe(true);

    await pPage.getByRole("tab", { name: /^Settings/ }).click();
    await pPage.getByRole("tab", { name: /^Visits/ }).click();
    await expect(pPage.getByRole("button", { name: "I'm here — check in" })).toBeVisible();
    await pPage.getByRole("button", { name: "I'm here — check in" }).click();

    const movedToday = await stack.api("dev-desk", `/scheduling/appointments/${todayBooked.data.id}/reschedule`, {
      body: {
        start: "2026-06-10T10:40:00.000Z",
        expectedRevision: todayBooked.data.revision,
      },
    });
    expect(movedToday.ok).toBe(true);

    await pPage.getByRole("button", { name: "Check in", exact: true }).click();
    await expect(pPage.getByRole("button", { name: "Check in", exact: true })).toHaveCount(0);
    await expect(pPage.getByText(/Wed 10 Jun · 10:40/)).toBeVisible();

    const afterStaleCheckIn = await stack.api<AppointmentsResponse>(
      "dev-brandt",
      "/scheduling/appointments?from=2026-06-10T00:00:00Z&to=2026-06-10T23:59:59Z",
    );
    expect(afterStaleCheckIn.data.appointments.find((a) => a.id === todayBooked.data.id)?.status).toBe("scheduled");
  } finally {
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});
