/**
 * DELIBERATE VIOLATION FIXTURE — do not ship.
 *
 * Violates AD-2 (ad2-ui-never-imports-host): ui/ must never import host/.
 * Used by `pnpm lint:boundaries:selftest`.
 * Excluded from tsc (ui tsconfig includes only src/ and vite.config.ts).
 */
import { hostDummy } from "../../host/__fixtures__/dummy.js";

export const violating = hostDummy;
