import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["boundaries.test.ts"],
    // Each test cold-starts the depcruise CLI (>5 s on a cold Windows runner).
    testTimeout: 30_000,
  },
});
