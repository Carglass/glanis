import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, expect, type Page } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const RUNNER_PATH = resolve(HERE, "stack-runner.ts");

export interface StackInfo {
  readonly nodeId: string;
  readonly coreUrl: string;
  readonly clinicianUrl: string;
  readonly patientUrl: string;
}

export interface ApiResult<T = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly data: T;
}

export interface GlanisStack extends StackInfo {
  readonly startTime?: string;
  api<T = unknown>(token: string, path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult<T>>;
  close(): Promise<void>;
}

export interface StartStackOptions {
  readonly nodeId?: string;
  /** Optional ISO timestamp to anchor both server and browser clocks (e.g. midday UTC for scheduling). */
  readonly time?: string;
}

export async function startStack(options: StartStackOptions = {}): Promise<GlanisStack> {
  const args = ["--import", "tsx", RUNNER_PATH];
  if (options.nodeId) args.push("--node-id", options.nodeId);
  if (options.time) args.push("--time", options.time);

  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrLines: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => {
    stderrLines.push(chunk.toString("utf8"));
  });

  const info = await new Promise<StackInfo>((resolveInfo, rejectInfo) => {
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectInfo(new Error(`Timed out waiting for E2E stack startup.\nStderr:\n${stderrLines.join("")}`));
    }, 30_000);

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectInfo(
        new Error(`E2E stack exited before ready (code=${code}, signal=${signal}).\nStderr:\n${stderrLines.join("")}`),
      );
    });

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      clearTimeout(timer);
      try {
        resolveInfo(JSON.parse(line) as StackInfo);
      } catch (error) {
        rejectInfo(new Error(`Invalid stack ready payload "${line}": ${String(error)}`));
      }
    });
  });

  return {
    ...info,
    ...(options.time ? { startTime: options.time } : {}),
    async api<T = unknown>(
      token: string,
      path: string,
      init?: { method?: string; body?: unknown },
    ): Promise<ApiResult<T>> {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      let body: string | undefined;
      if (init?.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(init.body);
      }
      const response = await fetch(`${info.coreUrl}/v1${path}`, {
        method: init?.method ?? (body !== undefined ? "POST" : "GET"),
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const text = await response.text();
      let data: unknown;
      if (text.length > 0) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      return { status: response.status, ok: response.ok, text, data: data as T };
    },
    async close(): Promise<void> {
      if (child.exitCode !== null) return;
      child.stdin.end();
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit) => {
        const forceKill = setTimeout(() => {
          child.kill("SIGKILL");
          resolveExit();
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(forceKill);
          resolveExit();
        });
      });
    },
  };
}

export async function openClinicianContext(
  browser: Browser,
  stack: GlanisStack,
  options?: { locale?: string },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: options?.locale ?? "en-US",
    timezoneId: "UTC",
    acceptDownloads: true,
  });
  if (stack.startTime) {
    await context.clock.install({ time: new Date(stack.startTime) });
  }
  const page = await context.newPage();
  await page.goto(stack.clinicianUrl);
  await expect(page.getByText("Clinician sign-in")).toBeVisible();
  return { context, page };
}

export async function openPatientContext(
  browser: Browser,
  stack: GlanisStack,
  options?: { locale?: string },
): Promise<{ context: BrowserContext; page: Page; recoveryCode: string }> {
  // Mobile viewport for the Expo / React Native Patient App.
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: options?.locale ?? "en-US",
    timezoneId: "UTC",
    acceptDownloads: true,
  });
  if (stack.startTime) {
    await context.clock.install({ time: new Date(stack.startTime) });
  }
  const page = await context.newPage();
  await page.goto(stack.patientUrl);
  await expect(page.getByText("Set up your recovery code")).toBeVisible();
  await page.getByRole("button", { name: "Generate recovery code" }).click();
  await expect(page.getByText("Save this recovery code now")).toBeVisible();
  const recoveryCode = await page.evaluate(() => {
    const match = (document.body.textContent ?? "").match(/[A-Z0-9]{4}(?:-[A-Z0-9]{4}){4,}/);
    return match ? match[0] : "";
  });
  await page.getByRole("button", { name: "I saved my recovery code" }).click();
  await expect(page.locator('[role="tablist"]')).toBeVisible();
  await expect(page.getByText("Link a clinic")).toBeVisible();
  return { context, page, recoveryCode };
}

export async function signInClinician(page: Page, buttonName: string): Promise<void> {
  await page.getByRole("button", { name: buttonName }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

export async function signOutClinician(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Clinician sign-in")).toBeVisible();
}

export async function linkClinicInPatientApp(
  patientPage: Page,
  coreUrl: string,
  linkCode: string,
  expectedClinicName: string,
): Promise<void> {
  await patientPage.getByRole("tab", { name: /^Settings/ }).click();
  await patientPage.getByRole("textbox", { name: "Clinic server address", exact: true }).fill(coreUrl);
  await patientPage.getByRole("textbox", { name: "Link code", exact: true }).fill(linkCode);
  await patientPage.getByRole("button", { name: "Link", exact: true }).click();
  await expect(patientPage.getByText(expectedClinicName).first()).toBeVisible();
}

export async function syncPatientWallet(patientPage: Page): Promise<void> {
  const syncBtn = patientPage.getByRole("button", { name: "Sync now" });
  const feedResponse = patientPage.waitForResponse(
    (res) => res.url().includes("/v1/feed") && (res.status() === 200 || res.status() === 304),
    { timeout: 15_000 },
  );
  await syncBtn.click();
  await feedResponse;
  await expect(syncBtn).toHaveText("Sync");
}

export async function readIssuedCode(page: Page, labelPrefix: string): Promise<string> {
  const label = page.getByText(labelPrefix);
  await expect(label).toBeVisible();
  const code = (await label.locator("xpath=following-sibling::code[1]").textContent())?.trim() ?? "";
  expect(code, `Expected issued code after "${labelPrefix}"`).toBeTruthy();
  return code;
}
