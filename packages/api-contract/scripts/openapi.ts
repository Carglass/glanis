import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_VERSION } from "../src/api";
import { renderOpenApiSpec } from "../src/openapi";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC_PATH = resolve(HERE, "../openapi.json");
const REPO_SPEC_PATH = "packages/api-contract/openapi.json";

/** Throws when the ref or the file is missing, so a misconfigured CI base ref fails loudly. */
const readBaseSpec = (ref: string) =>
  execFileSync("git", ["show", `${ref}:${REPO_SPEC_PATH}`], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const baseIdx = args.indexOf("--check-version");
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : undefined;

  const rendered = renderOpenApiSpec();

  if (!check) {
    writeFileSync(SPEC_PATH, rendered, "utf8");
    console.log(`Wrote ${REPO_SPEC_PATH} (v${CONTRACT_VERSION})`);
    return;
  }

  const existing = readFileSync(SPEC_PATH, "utf8");

  if (existing !== rendered) {
    console.error(
      `${REPO_SPEC_PATH} is out of date with packages/api-contract. Run \`pnpm openapi\` to regenerate it.`,
    );
    process.exit(1);
  }

  if (baseRef) {
    const baseText = readBaseSpec(baseRef);
    if (baseText !== rendered && JSON.parse(baseText).info.version === CONTRACT_VERSION) {
      console.error(
        `${REPO_SPEC_PATH} changed relative to ${baseRef} without bumping CONTRACT_VERSION (still ${CONTRACT_VERSION}).`,
      );
      process.exit(1);
    }
  }

  console.log(`OpenAPI 3.1 spec is up to date (${REPO_SPEC_PATH}, v${CONTRACT_VERSION}).`);
}

main();
