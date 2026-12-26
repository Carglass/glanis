import { makeMemoryWalletBackend, PatientWallet } from "@glanis/patient-core";
import { expect, test } from "@playwright/test";
import { openClinicianContext, signInClinician, signOutClinician, startStack } from "../src/stack";

interface PatientCreated {
  readonly subject: string;
}

interface DraftCreated {
  readonly id: string;
  readonly revision: string;
}

test("clinician workspace: tabs, URL state, palette, virtualization, offline draft, lock, cross-tab & sign-out", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-workspace" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    const page = clinician.page;

    // Seed two Harbor patients and 80 signed-off vitals on Bob for virtualization checks
    const alice = await stack.api<PatientCreated>("dev-okafor", "/patients", {
      body: { displayName: "Alice Tabs", birthDate: "1985-02-14" },
    });
    const bob = await stack.api<PatientCreated>("dev-okafor", "/patients", {
      body: { displayName: "Bob Bulk", birthDate: "1977-08-09" },
    });
    expect(alice.ok).toBe(true);
    expect(bob.ok).toBe(true);

    const bulkCount = 80;
    const batchSize = 10;
    for (let start = 0; start < bulkCount; start += batchSize) {
      await Promise.all(
        Array.from({ length: batchSize }, async (_, offset) => {
          const i = start + offset;
          const draft = await stack.api<DraftCreated>("dev-okafor", `/patients/${bob.data.subject}/drafts`, {
            body: {
              clientDraftId: `bulk-${i}-${crypto.randomUUID()}`,
              category: "vitals",
              labels: [],
              content: { title: `BP reading ${i}` },
            },
          });
          expect(draft.ok).toBe(true);
          const signed = await stack.api("dev-okafor", `/drafts/${draft.data.id}/sign-off`, {
            body: { expectedRevision: draft.data.revision },
          });
          expect(signed.status).toBe(200);
        }),
      );
    }

    await signInClinician(page, "Dr. Amara Okafor physician · Harbor Family Clinic");
    await expect(page.getByRole("link", { name: /^Alice Tabs/ })).toBeVisible();

    // Open both patients as tabs and verify persistent identity banner + independent tab view state
    await page.getByRole("link", { name: /^Alice Tabs/ }).click();
    await expect(page.locator(".identity-banner")).toContainText("Alice Tabs");
    await page.getByRole("tab", { name: /^Record/ }).click();
    await page.locator(".table-toolbar select").nth(0).selectOption("vitals");
    await page.locator(".table-toolbar select").nth(1).selectOption("oldest");
    await page.getByRole("searchbox", { name: "Filter" }).fill("transient-filter-text");

    await expect(page).toHaveURL(/cat=vitals/);
    await expect(page).toHaveURL(/sort=oldest/);
    expect(page.url()).not.toContain("transient-filter-text");

    // Reload preserves URL state (section, cat, sort)
    await page.reload();
    await expect(page).toHaveURL(/cat=vitals/);
    await expect(page).toHaveURL(/sort=oldest/);
    // Tabs live in memory: Alice's comes back only once her chart has rendered again.
    await expect(page.locator(".identity-banner")).toContainText("Alice Tabs");

    // Switch to Bob on Notes, verify tab strip lists both, then test virtualization
    await page.getByRole("link", { name: /^Bob Bulk/ }).click();
    await expect(page.locator(".identity-banner")).toContainText("Bob Bulk");
    await page.getByRole("tab", { name: /^Notes/ }).click();

    const tabTexts = await page.evaluate(() =>
      [...document.querySelectorAll(".tabstrip li")].map((li) => li.textContent ?? ""),
    );
    expect(tabTexts.some((t) => t.includes("Alice Tabs"))).toBe(true);
    expect(tabTexts.some((t) => t.includes("Bob Bulk"))).toBe(true);

    // Switch back to Alice via Ctrl+K palette and verify her per-tab settings are remembered
    await page.keyboard.press("Control+k");
    await expect(page.locator("[cmdk-input]")).toBeVisible();
    await page.locator("[cmdk-input]").fill("Alice Tabs");
    await page.keyboard.press("Enter");
    await expect(page.locator(".identity-banner")).toContainText("Alice Tabs");
    await expect(page).toHaveURL(/cat=vitals/);
    await expect(page).toHaveURL(/sort=oldest/);

    // Close Alice's tab and reopen -> defaults restored (no cat/sort)
    await page.getByRole("button", { name: "Close Alice Tabs" }).click();
    await page.getByRole("link", { name: /^Alice Tabs/ }).click();
    await expect(page.locator(".identity-banner")).toContainText("Alice Tabs");
    expect(page.url()).not.toContain("cat=vitals");

    // Virtualized table on Bob Bulk (80 records -> ~15-25 DOM rows, aria-rowcount = 81)
    await page.getByRole("navigation", { name: "Open charts" }).getByRole("link", { name: "Bob Bulk" }).click();
    await page.getByRole("tab", { name: /^Record/ }).click();
    await expect(page.getByText(`Showing ${bulkCount} of ${bulkCount}`)).toBeVisible();
    const virt = await page.evaluate(() => ({
      dom: document.querySelectorAll(".data-table tbody tr:not(.spacer)").length,
      total: Number(document.querySelector(".data-table table")?.getAttribute("aria-rowcount") ?? "0"),
    }));
    expect(virt.total).toBe(bulkCount + 1);
    expect(virt.dom).toBeGreaterThan(0);
    expect(virt.dom).toBeLessThan(40);

    // Offline draft autosave + retry
    await page.getByRole("tab", { name: /^Notes/ }).click();
    await page.getByRole("textbox", { name: "Title" }).fill("Initial synced note");
    await expect(page.getByText(/Saved /)).toBeVisible();

    await page.evaluate(() => {
      const w = window as unknown as { __realFetch?: typeof fetch };
      w.__realFetch = window.fetch.bind(window);
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
      window.dispatchEvent(new Event("offline"));
    });
    await page.getByRole("textbox", { name: "Title" }).fill("Offline edited note");
    await expect(page.getByText(/not saved yet/i)).toBeVisible();
    await page.getByRole("button", { name: "Sign off" }).click();
    await expect(page.getByText("Sign-off needs the server")).toBeVisible();

    await page.evaluate(() => {
      const w = window as unknown as { __realFetch?: typeof fetch };
      if (w.__realFetch) window.fetch = w.__realFetch;
    });
    await page.getByRole("alert").getByRole("button", { name: "Retry now" }).click();
    await expect(page.getByText(/Saved /)).toBeVisible();

    const bobChart = await stack.api<{ drafts: readonly { content: { title?: string } }[] }>(
      "dev-okafor",
      `/patients/${bob.data.subject}/chart`,
    );
    expect(bobChart.data.drafts).toHaveLength(1);
    expect(bobChart.data.drafts[0]?.content.title).toBe("Offline edited note");

    // Manual lock (Ctrl+Shift+L) + cross-tab lock coordination
    const tab2 = await clinician.context.newPage();
    await tab2.goto(stack.clinicianUrl);
    await expect(tab2.getByRole("link", { name: /^Alice Tabs/ })).toBeVisible();

    await page.keyboard.press("Control+Shift+L");
    await expect(page.getByText("Workspace locked")).toBeVisible();
    expect(await page.evaluate(() => document.body.textContent ?? "")).not.toContain("Bob Bulk");
    await expect.poll(() => page.evaluate(async () => (await fetch("/v1/auth/session")).status)).toBe(401);

    await expect(tab2.getByText("Workspace locked")).toBeVisible();
    await expect(tab2.getByText("Your session ended. Sign in again to continue.")).toBeVisible();
    await tab2.close();

    // Unlock restores the same chart
    await page.getByRole("button", { name: /Unlock as Dr\. Amara Okafor/ }).click();
    await expect(page.locator(".identity-banner")).toContainText("Bob Bulk");

    // Offline lock records owed logout and revokes on reload
    await page.evaluate(() => {
      const w = window as unknown as { __realFetch?: typeof fetch };
      w.__realFetch = window.fetch.bind(window);
      window.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
    });
    await page.getByRole("button", { name: /^Lock/ }).click();
    await expect(page.getByText("Workspace locked")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Clinician sign-in")).toBeVisible();
    expect(await page.evaluate(async () => (await fetch("/v1/auth/session")).status)).toBe(401);
    expect(await page.evaluate(() => localStorage.length)).toBe(0);

    // Sign-out clears tabs and revokes session
    await signInClinician(page, "Dr. Amara Okafor physician · Harbor Family Clinic");
    await page.getByRole("link", { name: /^Alice Tabs/ }).click();
    await expect(page.locator(".identity-banner")).toContainText("Alice Tabs");
    await signOutClinician(page);
    await expect.poll(() => page.evaluate(async () => (await fetch("/v1/auth/session")).status)).toBe(401);
    await signInClinician(page, "Dr. Amara Okafor physician · Harbor Family Clinic");
    await expect(page.getByText("Open a patient from the list")).toBeVisible();
  } finally {
    await clinician?.context.close();
    await stack.close();
  }
});

test("clinician workspace: opened received-record 5-min TTL and idle lock", async ({ browser }) => {
  const stack = await startStack({ nodeId: "e2e-workspace-timers" });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    timezoneId: "UTC",
  });

  try {
    // Seed Maya at Harbor + Northside and deliver 1 allergy record via in-memory wallet
    const harborMaya = await stack.api<PatientCreated>("dev-okafor", "/patients", {
      body: { displayName: "Maya Timer", birthDate: "1988-04-12" },
    });
    const northsideMaya = await stack.api<PatientCreated>("dev-brandt", "/patients", {
      body: { displayName: "Maya Timer", birthDate: "1988-04-12" },
    });
    await stack.api<PatientCreated>("dev-brandt", "/patients", {
      body: { displayName: "Second Patient", birthDate: "1990-01-01" },
    });

    const draft = await stack.api<DraftCreated>("dev-okafor", `/patients/${harborMaya.data.subject}/drafts`, {
      body: {
        clientDraftId: crypto.randomUUID(),
        category: "allergies",
        labels: [],
        content: { title: "Latex — urticaria" },
      },
    });
    await stack.api("dev-okafor", `/drafts/${draft.data.id}/sign-off`, {
      body: { expectedRevision: draft.data.revision },
    });

    const harborLink = await stack.api<{ code: string }>(
      "dev-okafor",
      `/patients/${harborMaya.data.subject}/link-codes`,
      { body: {} },
    );
    const northsideLink = await stack.api<{ code: string }>(
      "dev-brandt",
      `/patients/${northsideMaya.data.subject}/link-codes`,
      { body: {} },
    );

    const wallet = await PatientWallet.open(makeMemoryWalletBackend());
    await wallet.link(stack.coreUrl, harborLink.data.code);
    await wallet.sync();
    await wallet.link(stack.coreUrl, northsideLink.data.code);

    await stack.api("dev-brandt", `/patients/${northsideMaya.data.subject}/access-requests`, {
      body: {
        categories: ["allergies"],
        sensitivityScopes: [],
        purpose: { code: "continuity-of-care", text: "TTL check" },
        requestedDurationDays: 7,
      },
    });
    await wallet.sync();
    const pending = wallet.pendingRequests()[0];
    expect(pending).toBeDefined();
    if (pending) {
      await wallet.approve(pending.request.body.id, {
        categories: ["allergies"],
        includeSensitive: [],
        durationDays: 7,
      });
    }

    // Install Playwright fake clock so 5-min TTL and 10-min idle lock run in milliseconds
    const page = await context.newPage();
    await page.clock.install();
    await page.goto(stack.clinicianUrl);
    await signInClinician(page, "Dr. Lucas Brandt physician · Northside Hospital");
    await page.getByRole("link", { name: /^Maya Timer/ }).click();
    await page.getByRole("tab", { name: /^Shared with us/ }).click();

    const row = page.getByRole("row", { name: /Allergies and intolerances/i });
    await row.getByRole("button", { name: "Open" }).click();
    await expect(page.getByText("Latex — urticaria")).toBeVisible();

    // Switching patient wipes opened PHI
    const patientsNav = page.getByRole("navigation", { name: "Patients" });
    await patientsNav.getByRole("link", { name: /^Second Patient/ }).click();
    await patientsNav.getByRole("link", { name: /^Maya Timer/ }).click();
    await page.getByRole("tab", { name: /^Shared with us/ }).click();
    await expect(row).toContainText("Not opened");

    // Re-open and fast-forward 5 minutes -> auto-wipes without interaction
    await row.getByRole("button", { name: "Open" }).click();
    await expect(page.getByText("Latex — urticaria")).toBeVisible();
    await page.clock.fastForward(5 * 60 * 1000 + 2_000);
    await expect(row).toContainText("Not opened");

    // Fast-forward past the 10-minute idle lock threshold -> locks workspace
    await page.clock.fastForward(10 * 60 * 1000 + 10_000);
    await expect(page.getByText("Workspace locked")).toBeVisible();
    await expect(page.getByText(/Locked after/)).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await fetch("/v1/auth/session")).status)).toBe(401);
  } finally {
    await context.close();
    await stack.close();
  }
});

test("clinician workspace: notes and encounter changes leave the patient list alone, Refresh reloads it", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-patient-list" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;

  try {
    clinician = await openClinicianContext(browser, stack);
    const page = clinician.page;
    const patient = await stack.api<PatientCreated>("dev-desk", "/patients", {
      body: { displayName: "Lena List", birthDate: "1990-01-05" },
    });
    const visitType = await stack.api<{ id: string }>("dev-admin", "/scheduling/appointment-types", {
      body: { name: "Checkup", active: true, durationMinutes: 20, patientBookable: false, noteTemplateId: null },
    });
    const walkIn = await stack.api<{ encounterId: string }>("dev-desk", "/scheduling/walk-ins", {
      body: {
        submissionId: crypto.randomUUID(),
        subject: patient.data.subject,
        appointmentTypeId: visitType.data.id,
        clinicianId: "clin-brandt",
        reasonForVisit: "Checkup",
      },
    });
    expect(walkIn.ok).toBe(true);

    let listReads = 0;
    page.on("request", (r) => {
      if (r.method() === "GET" && new URL(r.url()).pathname === "/v1/patients") listReads += 1;
    });
    const chartRead = () =>
      page.waitForResponse((r) => new URL(r.url()).pathname === `/v1/patients/${patient.data.subject}/chart`);
    /** List requests an action causes, counted once the chart refetch it starts has been answered. */
    const listReadsDuring = async (action: () => Promise<void>) => {
      const before = listReads;
      const chart = chartRead();
      await action();
      await (await chart).finished();
      return listReads - before;
    };

    await signInClinician(page, "Dr. Lucas Brandt physician · Northside Hospital");
    await page.getByRole("link", { name: /^Lena List/ }).click();
    await page.getByRole("tab", { name: /^Notes/ }).click();
    const title = page.getByRole("textbox", { name: "Title" });

    // Leaving a saved note for a new one refetches the chart only
    await title.fill("Saved note");
    await expect(page.getByText(/Saved /)).toBeVisible();
    const afterSave = await listReadsDuring(() => page.getByRole("button", { name: "New draft" }).click());

    await title.fill("Signed note");
    const afterSignOff = await listReadsDuring(async () => {
      await page.locator("form").getByRole("button", { name: "Sign off" }).click();
      await expect(title).toHaveValue("");
    });

    // The explicit Refresh still brings in a patient another desk registered meanwhile
    await stack.api("dev-desk", "/patients", { body: { displayName: "Omar Otherdesk", birthDate: "1971-11-30" } });
    const afterRefresh = await listReadsDuring(async () => {
      await page.getByRole("button", { name: "Refresh" }).click();
      await expect(page.getByRole("link", { name: /^Omar Otherdesk/ })).toBeVisible();
    });

    // An encounter change (the chart is not open here, so the tracker shows it is done)
    await page.getByRole("link", { name: "Unsigned encounters" }).click();
    await page
      .getByRole("row", { name: /Lena List/ })
      .getByRole("button", { name: "Open" })
      .click();
    page.once("dialog", (d) => d.accept());
    const beforeRooming = listReads;
    await page.getByRole("button", { name: "Complete rooming" }).click();
    await expect(page.getByRole("button", { name: "Start visit" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    const afterRooming = listReads - beforeRooming;

    expect({ afterSave, afterSignOff, afterRefresh, afterRooming }).toEqual({
      afterSave: 0,
      afterSignOff: 0,
      afterRefresh: 1,
      afterRooming: 0,
    });
  } finally {
    await clinician?.context.close();
    await stack.close();
  }
});
