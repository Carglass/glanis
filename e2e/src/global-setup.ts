import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CLINICIAN_DIST = resolve(REPO_ROOT, "apps/clinician-web/dist");
const PATIENT_WEB_DIST = resolve(REPO_ROOT, "e2e/.dist-patient-web");

function run(command: string, args: readonly string[], cwd: string): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    EXPO_NO_TELEMETRY: "1",
    BROWSER: "none",
  };
  // Ensure Clinician Workspace always talks to each scenario's same-origin proxy.
  delete env.VITE_GLANIS_NODE_URL;
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    env,
  });
}

export default async function globalSetup(): Promise<void> {
  if (process.env.GLANIS_E2E_SKIP_BUILD === "1" && existsSync(CLINICIAN_DIST) && existsSync(PATIENT_WEB_DIST)) {
    return;
  }

  // Build both web apps once for all parallel Playwright workers (~2s total).
  run("pnpm", ["--filter", "@glanis/clinician-web", "build"], REPO_ROOT);
  run(
    "pnpm",
    ["exec", "expo", "export", "--platform", "web", "--output-dir", PATIENT_WEB_DIST],
    resolve(REPO_ROOT, "apps/patient-mobile"),
  );
}
