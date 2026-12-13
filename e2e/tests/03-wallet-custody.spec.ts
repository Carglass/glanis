import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  linkClinicInPatientApp,
  openClinicianContext,
  openPatientContext,
  readIssuedCode,
  signInClinician,
  startStack,
  syncPatientWallet,
} from "../src/stack";

interface PatientsResponse {
  readonly patients: readonly {
    readonly subject: string;
    readonly displayName: string;
    readonly linked: boolean;
    readonly linkGeneration: number;
  }[];
}

test("patient wallet custody: lock/unlock, re-link, encrypted backup export, recovery rotation & restore", async ({
  browser,
}) => {
  const stack = await startStack({ nodeId: "e2e-custody" });
  let clinician: Awaited<ReturnType<typeof openClinicianContext>> | undefined;
  let patient: Awaited<ReturnType<typeof openPatientContext>> | undefined;
  let restoredPatient: Awaited<ReturnType<typeof openPatientContext>> | undefined;
  const tempDir = mkdtempSync(join(tmpdir(), "glanis-e2e-backup-"));

  try {
    clinician = await openClinicianContext(browser, stack);
    patient = await openPatientContext(browser, stack);
    const cPage = clinician.page;
    const pPage = patient.page;

    // Seed patient + 1 record at Northside and link in Patient App
    const created = await stack.api<{ subject: string }>("dev-brandt", "/patients", {
      body: { displayName: "Maya Custody", birthDate: "1988-04-12" },
    });
    expect(created.ok).toBe(true);
    const draft = await stack.api<{ id: string; revision: string }>(
      "dev-brandt",
      `/patients/${created.data.subject}/drafts`,
      {
        body: {
          clientDraftId: crypto.randomUUID(),
          category: "allergies",
          labels: [],
          content: { title: "Sulfa drugs — rash" },
        },
      },
    );
    await stack.api("dev-brandt", `/drafts/${draft.data.id}/sign-off`, {
      body: { expectedRevision: draft.data.revision },
    });

    await signInClinician(cPage, "Dr. Lucas Brandt physician · Northside Hospital");
    await cPage.getByRole("link", { name: /^Maya Custody/ }).click();
    await cPage.getByRole("tab", { name: /^Access & link/ }).click();
    await cPage.getByRole("button", { name: "Issue link code" }).click();
    const linkCode = await readIssuedCode(cPage, "Link code — valid until");

    await linkClinicInPatientApp(pPage, stack.coreUrl, linkCode, "Northside Hospital");
    await pPage.getByRole("tab", { name: /^Records/ }).click();
    await syncPatientWallet(pPage);
    await expect(pPage.getByText("Sulfa drugs — rash")).toBeVisible();

    // 1. Lock and unlock wallet
    await pPage.getByRole("button", { name: "Lock wallet" }).click();
    await expect(pPage.getByText("Wallet locked")).toBeVisible();
    await expect(pPage.getByRole("button", { name: "Unlock wallet" })).toBeVisible();
    await expect(pPage.getByRole("button", { name: "Unlock with recovery code" })).toBeVisible();
    await expect(pPage.getByRole("button", { name: "Restore from encrypted backup" })).toBeVisible();
    expect(await pPage.evaluate(() => document.body.textContent ?? "")).not.toContain("Sulfa drugs — rash");

    await pPage.getByRole("button", { name: "Unlock wallet" }).click();
    await expect(pPage.locator('[role="tablist"]')).toBeVisible();

    // 2. Re-link clinic -> linkGeneration advances from 1 to 2
    const beforeRelink = await stack.api<PatientsResponse>("dev-brandt", "/patients");
    const beforeGen = beforeRelink.data.patients.find((p) => p.displayName === "Maya Custody")?.linkGeneration ?? 0;
    expect(beforeGen).toBe(1);

    await cPage.getByRole("button", { name: "Refresh" }).click();
    await cPage.getByRole("button", { name: /^Issue (new )?re-link code$/ }).click();
    const relinkCode = await readIssuedCode(cPage, "Re-link code — valid until");

    await pPage.getByRole("tab", { name: /^Settings/ }).click();
    await pPage.getByRole("textbox", { name: "Re-link clinic server address", exact: true }).fill(stack.coreUrl);
    await pPage.getByRole("textbox", { name: "Re-link code", exact: true }).fill(relinkCode);
    await pPage.getByRole("button", { name: "Verify re-link code" }).click();
    await expect(pPage.getByRole("button", { name: /^Confirm re-link to/ })).toBeVisible();
    await pPage.getByRole("button", { name: /^Confirm re-link to/ }).click();
    await expect(pPage.getByText(`Link generation ${beforeGen + 1}`)).toBeVisible();

    const afterRelink = await stack.api<PatientsResponse>("dev-brandt", "/patients");
    expect(afterRelink.data.patients.find((p) => p.displayName === "Maya Custody")?.linkGeneration).toBe(beforeGen + 1);

    // 3. Export encrypted backup
    const exportDownloadPromise = pPage.waitForEvent("download");
    await pPage.getByRole("button", { name: "Export encrypted backup" }).click();
    const exportDownload = await exportDownloadPromise;
    expect(exportDownload.suggestedFilename()).toMatch(/^glanis-backup-.*\.glnsbk$/);
    await expect(pPage.getByText(/Encrypted backup prepared for sharing/)).toBeVisible();
    await expect(pPage.getByText(/Last backup/)).toBeVisible();

    // 4. Rotate recovery code & download fresh backup
    await pPage.getByRole("button", { name: "Rotate recovery code & make fresh backup" }).click();
    await expect(pPage.getByRole("button", { name: "I saved it — activate & make fresh backup" })).toBeVisible();
    const rotatedCode = await pPage.evaluate(() => {
      const marker = "Write this new recovery code down now";
      const text = document.body.textContent ?? "";
      const slice = text.includes(marker) ? text.slice(text.indexOf(marker)) : text;
      const match = slice.match(/[A-Z0-9]{4}(?:-[A-Z0-9]{4}){4,}/);
      return match ? match[0] : "";
    });
    expect(rotatedCode).toBeTruthy();
    expect(rotatedCode).not.toBe(patient.recoveryCode);

    await pPage.getByRole("button", { name: "I saved it — activate & make fresh backup" }).click();
    await expect(pPage.getByRole("button", { name: /^Share fresh backup/ })).toBeVisible();

    const freshDownloadPromise = pPage.waitForEvent("download");
    await pPage.getByRole("button", { name: /^Share fresh backup/ }).click();
    const freshDownload = await freshDownloadPromise;
    const backupFilePath = join(tempDir, "rotated-wallet.glnsbk");
    await freshDownload.saveAs(backupFilePath);

    // 5. Restore the rotated encrypted backup into a fresh, empty wallet context and verify records survived
    restoredPatient = await openPatientContext(browser, stack);
    const rPage = restoredPatient.page;
    await rPage.getByRole("button", { name: "Restore from backup file" }).click();
    const fileChooserPromise = rPage.waitForEvent("filechooser");
    await rPage.getByRole("button", { name: /Choose \.glnsbk backup file/ }).click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles(backupFilePath);

    await rPage.getByRole("textbox", { name: "Restore recovery code" }).fill(rotatedCode);
    await rPage.getByRole("button", { name: "Verify & restore backup" }).click();

    await expect(
      rPage.getByText("Wallet restored. Re-link each clinic below with a clinician re-link code."),
    ).toBeVisible();
    await expect(rPage.getByText(/Last restored/)).toBeVisible();
    await expect(rPage.getByText("Re-link required")).toBeVisible();

    // Confirm restored clinical record is present before any clinic re-link or sync
    await rPage.getByRole("tab", { name: /^Records/ }).click();
    await expect(rPage.getByText("Sulfa drugs — rash")).toBeVisible();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await restoredPatient?.context.close();
    await patient?.context.close();
    await clinician?.context.close();
    await stack.close();
  }
});
