import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Only run tests from source; exclude compiled output.
    include: ["**/src/**/*.test.ts", "**/src/**/*.test.tsx"],
    exclude: ["**/node_modules/**", "**/dist/**"],
  },
});
