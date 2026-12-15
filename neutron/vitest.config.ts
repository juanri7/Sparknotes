import { defineConfig } from "vitest/config";

// Newer Node (on by default from 25) has its own localStorage, which shadows
// jsdom's and has no clear(): tests that use it crash and leave their screens
// mounted for the next test. Turn it off where Node knows the flag; CI's
// Node 20 doesn't, and would refuse to start a worker given it.
const noNodeStorage = process.allowedNodeEnvironmentFlags.has(
  "--no-experimental-webstorage",
)
  ? ["--no-experimental-webstorage"]
  : [];

export default defineConfig({
  test: {
    // Only run tests from source; exclude compiled output.
    include: ["**/src/**/*.test.ts", "**/src/**/*.test.tsx"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    poolOptions: { forks: { execArgv: noNodeStorage } },
  },
});
