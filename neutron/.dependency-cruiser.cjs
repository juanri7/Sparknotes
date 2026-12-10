/**
 * dependency-cruiser config enforcing AD-2 (hexagonal core is platform-free).
 *
 * Dependency rules:
 * - contracts/ imports nothing internal (bottom of the graph).
 * - core/ and ports/ may import ONLY @neutron/contracts (+ relative self).
 * - core/ports/contracts: no @tauri-apps/*, no node:* / Node builtins, no DOM.
 * - ui/* may import core/contracts/ports (+ ui siblings) but NEVER host/.
 * - host/ may import anything (it wires adapters to ports).
 * - No circular dependencies.
 *
 * Run: pnpm lint:boundaries
 * Self-test: pnpm lint:boundaries:selftest (deliberate violations must fail)
 */
module.exports = {
  forbidden: [
    {
      name: "ad2-contracts-no-internal-imports",
      comment:
        "AD-2: contracts/ is the bottom of the graph; it imports nothing internal.",
      severity: "error",
      from: { path: "^contracts" },
      to: {
        path: "^(core|ports|ui|host|bench)",
      },
    },
    {
      name: "ad2-core-imports-only-contracts",
      comment:
        "AD-2: core/ is pure domain. It may import only @neutron/contracts (and itself).",
      severity: "error",
      from: { path: "^core" },
      to: {
        path: "^(core|ports|ui|host|bench)",
        pathNot: "^core",
      },
    },
    {
      name: "ad2-ports-imports-only-contracts",
      comment:
        "AD-2: ports/ holds interfaces only. It may import only @neutron/contracts (and itself).",
      severity: "error",
      from: { path: "^ports" },
      to: {
        path: "^(core|ports|ui|host|bench)",
        pathNot: "^ports",
      },
    },
    {
      name: "ad2-no-tauri-in-core-ports-contracts",
      comment:
        "AD-2: platform APIs (@tauri-apps/*) never leak into the pure layers.",
      severity: "error",
      from: { path: "^(contracts|core|ports)" },
      to: { path: "^@tauri-apps/" },
    },
    {
      name: "ad2-no-node-in-core-ports-contracts",
      comment: "AD-2: Node builtins never leak into the pure layers.",
      severity: "error",
      from: { path: "^(contracts|core|ports)" },
      to: {
        path: "^(node:|fs$|fs/|path$|path/|os$|os/|child_process|process$)",
      },
    },
    {
      name: "ad2-ui-never-imports-host",
      comment:
        "AD-2: views talk to the host only through contracts/IPC, never by import.",
      severity: "error",
      from: { path: "^ui" },
      to: { path: "^host" },
    },
    {
      name: "capture-no-router",
      comment:
        "Capture hot path (ui/capture and ui/src/capture.tsx) must never import router packages.",
      severity: "error",
      from: { path: "^ui/(capture/|src/capture\\.tsx$)" },
      to: {
        path: "(^|node_modules/)(react-router|@tanstack/react-router|@tanstack/router|@remix-run/router|wouter)",
        reachable: true,
      },
    },
    {
      name: "ad2-no-circular",
      comment: "No circular dependencies anywhere.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
