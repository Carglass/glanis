import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
export const CLINICIAN_DIST = resolve(REPO_ROOT, "e2e/.dist-clinician-web");
export const PATIENT_WEB_DIST = resolve(REPO_ROOT, "e2e/.dist-patient-web");

function run(command: string, args: readonly string[], cwd: string): void {
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      EXPO_NO_TELEMETRY: "1",
      BROWSER: "none",
      // Override both shell env and any apps/clinician-web/.env.local so the E2E build always uses same-origin proxy.
      VITE_GLANIS_NODE_URL: "",
    },
  });
}

export default async function globalSetup(): Promise<void> {
  // Build both web apps into isolated E2E output directories once for all parallel Playwright workers (~2s total).
  run(
    "pnpm",
    ["--filter", "@glanis/clinician-web", "exec", "vite", "build", "--outDir", CLINICIAN_DIST, "--emptyOutDir"],
    REPO_ROOT,
  );
  run(
    "pnpm",
    ["exec", "expo", "export", "--platform", "web", "--output-dir", PATIENT_WEB_DIST],
    resolve(REPO_ROOT, "apps/patient-mobile"),
  );
}
