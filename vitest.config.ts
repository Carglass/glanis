import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "services/*/src/**/*.test.ts", "apps/*/src/**/*.test.{ts,tsx}"],
    // End-to-end node tests sign and verify many ML-DSA-87 objects; shared CI runners need more than 5 s.
    testTimeout: 30_000,
    // Hooks start those nodes, and a file's first one also builds its database.
    hookTimeout: 30_000,
  },
});
