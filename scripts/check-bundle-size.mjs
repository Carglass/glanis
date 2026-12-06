// Fails when a patient app bundle grows past its budget. Usage: node scripts/check-bundle-size.mjs <export-dir>...
//
// The budget sits above today's ~4.4 MB Hermes bundles (ADR-0008 §2) and far below the
// ~21 MB a single Effect barrel import produces, so it catches that regression without
// tripping on ordinary growth. Raise it deliberately, with the reason in the commit.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const BUDGET_BYTES = 6 * 1024 * 1024;

const bundles = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((f) => join(dir, String(f)))
    .filter((f) => /\.(hbc|js)$/.test(f) && statSync(f).isFile());

const dirs = process.argv.slice(2);
if (dirs.length === 0) throw new Error("usage: check-bundle-size.mjs <export-dir>...");
let failed = false;
for (const dir of dirs) {
  const found = bundles(join(dir, "_expo", "static", "js"));
  if (found.length === 0) throw new Error(`no bundle under ${dir}`);
  for (const file of found) {
    const size = statSync(file).size;
    const over = size > BUDGET_BYTES;
    failed ||= over;
    console.log(`${over ? "OVER" : "ok  "} ${(size / 1024 / 1024).toFixed(2)} MB ${file}`);
  }
}
if (failed) {
  console.error(`A bundle exceeds ${BUDGET_BYTES / 1024 / 1024} MB: look for an \`effect\` barrel import.`);
  process.exit(1);
}
