/**
 * @neutron/ports — barrel for the port interfaces, in-memory fakes, and
 * generic contract test suites (AD-2, task 7.1).
 *
 * The interfaces live in `ports.ts` (imported by `fakes.ts`/`suites.ts`);
 * this barrel re-exports everything without creating import cycles.
 */
export * from "./ports.js";
export * from "./fakes.js";
export * from "./suites.js";
