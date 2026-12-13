import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_VERSION } from "../src/api";
import { buildOpenApiSpec, renderOpenApiSpec } from "../src/openapi";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC_PATH = resolve(HERE, "../openapi.json");
const REPO_SPEC_PATH = "packages/api-contract/openapi.json";

function readBaseSpec(ref: string): string | undefined {
  // Verify the ref itself exists so a misconfigured CI base ref fails loudly instead of skipping the check.
  execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { stdio: "ignore" });
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${REPO_SPEC_PATH}`], { stdio: "ignore" });
  } catch {
    return undefined;
  }
  return execFileSync("git", ["show", `${ref}:${REPO_SPEC_PATH}`], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    // The spec outgrew the 1 MiB default buffer.
    maxBuffer: 64 * 1024 * 1024,
  });
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const baseIdx = args.indexOf("--check-version");
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : undefined;

  const rendered = renderOpenApiSpec();

  if (!check) {
    writeFileSync(SPEC_PATH, rendered, "utf8");
    const spec = buildOpenApiSpec();
    const operations = Object.values(spec.paths).reduce(
      (n, item) => n + Object.keys(item).filter((k) => !k.startsWith("$") && k !== "parameters").length,
      0,
    );
    console.log(
      `Wrote ${REPO_SPEC_PATH} (OpenAPI ${spec.openapi}, v${spec.info.version}, ${Object.keys(spec.paths).length} paths, ${operations} operations)`,
    );
    return;
  }

  let existing: string;
  try {
    existing = readFileSync(SPEC_PATH, "utf8");
  } catch {
    console.error(`Missing ${REPO_SPEC_PATH}. Run \`pnpm openapi\` to generate it.`);
    process.exit(1);
  }

  if (existing !== rendered) {
    console.error(
      `${REPO_SPEC_PATH} is out of date with packages/api-contract. Run \`pnpm openapi\` to regenerate it.`,
    );
    process.exit(1);
  }

  if (baseRef) {
    const baseText = readBaseSpec(baseRef);
    if (baseText !== undefined && baseText !== rendered) {
      const baseSpec = JSON.parse(baseText) as { info?: { version?: string } };
      const currentSpec = JSON.parse(rendered) as { info?: { version?: string } };
      if (baseSpec.info?.version === currentSpec.info?.version) {
        console.error(
          `${REPO_SPEC_PATH} changed relative to ${baseRef} without bumping CONTRACT_VERSION (still ${currentSpec.info?.version}).`,
        );
        process.exit(1);
      }
    }
  }

  console.log(`OpenAPI 3.1 spec is up to date (${REPO_SPEC_PATH}, v${CONTRACT_VERSION}).`);
}

main();
