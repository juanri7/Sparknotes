/**
 * Emits the contracts JSON Schema document to
 * `neutron/contracts/schema/contracts.schema.json`.
 *
 * Run: `pnpm gen:contracts-schema` (from the neutron workspace root).
 * Plain .mjs on purpose: it runs on the CI Node 20 runtime, importing the
 * compiled contracts output (tsc -p contracts/tsconfig.schema.json).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";
import { buildContractsDocument } from "../contracts/dist-schema/schema.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "contracts", "schema");

mkdirSync(outDir, { recursive: true });
const doc = buildContractsDocument();
// Prettier-formatted so `pnpm format:check` passes on the checked-in file and
// regeneration stays byte-stable (prettier.format is deterministic).
const formatted = await prettier.format(`${JSON.stringify(doc, null, 2)}\n`, { parser: "json" });
writeFileSync(join(outDir, "contracts.schema.json"), formatted);
console.log(
  `wrote contracts/schema/contracts.schema.json (${Object.keys(doc.definitions).length} definitions)`,
);
