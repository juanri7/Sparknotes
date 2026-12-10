# Spark monorepo

Spark is the product. "Neutron" was the old app's name and still appears in internal identifiers (package scope, crate, types, env vars, this directory).

Tauri 2 desktop app — capture-first notes. Mac (arm64) + Windows (x64) only.

## Layout (AD-2 hexagonal)

```
neutron/
  contracts/   # @neutron/contracts — IPC commands/events, NeutronError (AD-4)
  core/        # @neutron/core — pure domain, no I/O/DOM/Node
  ports/       # @neutron/ports — port interfaces (NoteRepo, …)
  ui/
    tokens/    # @neutron/ui-tokens — CSS variables + TS tokens
    motion/    # @neutron/ui-motion — the ONLY animation module (AD-11)
    capture/   # @neutron/ui-capture — F2 hot-path view, tiny bundle, no router
    main/      # @neutron/ui-main — main window (S2–S18), router allowed here
  host/tauri/  # Tauri 2 Rust host (single-writer, AD-3)
  bench/       # bundle-size reporting
```

## Dependency rules (AD-2)

Enforced by dependency-cruiser (`.dependency-cruiser.cjs`) + tsc + ESLint:

| From              | May import                                                    |
| ----------------- | ------------------------------------------------------------- |
| `contracts/`      | nothing internal                                              |
| `core/`, `ports/` | only `@neutron/contracts`                                     |
| `ui/*`            | `core`, `contracts`, `ports`, ui siblings — **never `host/`** |
| `host/`           | anything (wires adapters to ports)                            |

Additionally: no `@tauri-apps/*`, `node:*`, or Node builtins in
`contracts/`/`core/`/`ports/`; no DOM there either (tsc `lib` blocks it).

Verify: `pnpm lint:boundaries` · Self-test: `pnpm lint:boundaries:selftest`

## Scripts

| Script                                          | What                                        |
| ----------------------------------------------- | ------------------------------------------- |
| `pnpm typecheck`                                | tsc on pure layers (no DOM) + UI (DOM)      |
| `pnpm lint`                                     | eslint + dependency-cruiser                 |
| `pnpm test`                                     | vitest                                      |
| `pnpm check`                                    | typecheck + lint + selftest + test + format |
| `pnpm --filter @neutron/ui build`               | Vite dual-entry build                       |
| `node bench/src/bundle-size.mjs --dist ui/dist` | capture/main size report                    |

## Perf budgets (steering)

- Cold start ≤ 500ms (stretch 300ms) · Warm F2 p95 ≤ 100ms · Idle RAM well under 200MB.
- The capture bundle is the F2 hot path — keep it lean. CI fails if
  `CAPTURE_JS_BUDGET_KB` is exceeded.
