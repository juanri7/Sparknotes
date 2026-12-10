/**
 * DELIBERATE VIOLATION FIXTURE — do not ship.
 *
 * Violates AD-2 (ad2-no-tauri-in-core-ports-contracts): core/ must never
 * import @tauri-apps/*. Used by `pnpm lint:boundaries:selftest`.
 * Excluded from tsc (core tsconfig includes only src/).
 */
import { invoke } from "@tauri-apps/api/core";

export async function violatingInvoke(cmd: string): Promise<unknown> {
  return invoke(cmd);
}
