import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_DIR = resolve(HERE, "..");
const DIST_DIR = resolve(CORE_DIR, "dist");

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

/**
 * Fails the build when a bundle reaches test code. The clinic replay (src/test/replay) controls the clock
 * and signs in seeded staff, so none of it may ship.
 */
const refuseTestCode = {
  name: "refuse-test-code",
  setup: (bundle) =>
    bundle.onLoad({ filter: /\/src\/test\// }, ({ path }) => ({
      errors: [{ text: `Test code cannot ship in production: ${path}` }],
    })),
};

// Bundle services/core + workspace TypeScript packages (@glanis/domain, @glanis/api-contract)
// into a single ESM artifact for Node 26 while keeping third-party runtime npm packages external
// (production builds drop the TypeScript loader).
await build({
  entryPoints: [resolve(CORE_DIR, "src/main.ts")],
  outfile: resolve(DIST_DIR, "main.mjs"),
  bundle: true,
  plugins: [refuseTestCode],
  platform: "node",
  format: "esm",
  target: "node26",
  sourcemap: true,
  external: ["effect", "effect/*", "@effect/*", "@electric-sql/pglite", "@electric-sql/pglite/*"],
});

// The operator's replacement-host recovery command (docs/deployment.md §4) ships in the same image.
await build({
  entryPoints: [resolve(CORE_DIR, "src/recover-keyfile.ts")],
  outfile: resolve(DIST_DIR, "recover-keyfile.mjs"),
  bundle: true,
  plugins: [refuseTestCode],
  platform: "node",
  format: "esm",
  target: "node26",
  external: ["effect", "effect/*", "@effect/*", "@electric-sql/pglite", "@electric-sql/pglite/*"],
});

// Copy SQL migrations next to dist/main.mjs so migrate.ts resolves ./migrations/ identically
// in both vpx dev and bundled node dist/main.mjs production runs.
cpSync(resolve(CORE_DIR, "src/db/migrations"), resolve(DIST_DIR, "migrations"), { recursive: true });

console.log("Built services/core/dist/main.mjs, dist/recover-keyfile.mjs + dist/migrations/");
