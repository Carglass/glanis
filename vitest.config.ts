import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "services/*/src/**/*.test.ts", "apps/clinician-web/src/**/*.test.ts"],
    // End-to-end node tests sign and verify many ML-DSA-87 objects; shared CI runners need more than 5 s.
    testTimeout: 30_000,
  },
});
