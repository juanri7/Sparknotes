import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const CAPTURE_ENTRY = path
  .resolve(__dirname, "capture.html")
  .replaceAll("\\", "/");
const MAIN_ENTRY = path.resolve(__dirname, "main.html").replaceAll("\\", "/");

// Two entry points, one build. capture.html is the cold-start/F2 hot path:
// keep its import graph tiny (no router, no heavy libs). main.html may use
// the full app shell. manualChunks keeps main-only deps out of capture.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    manifest: true,
    rollupOptions: {
      input: {
        capture: path.resolve(__dirname, "capture.html"),
        main: path.resolve(__dirname, "main.html"),
      },
      output: {
        manualChunks(id, { getModuleInfo }) {
          const normalized = id.replaceAll("\\", "/");
          const isVendor =
            normalized.includes("/node_modules/") ||
            normalized.startsWith("\0");
          if (!isVendor) {
            return undefined;
          }
          // Walk importers to distinguish main-only vendor deps (e.g.
          // @tanstack/react-virtual, @tauri-apps/api/window) from packages
          // shared with capture. Works across pnpm's `.pnpm/` layout.
          const visited = new Set<string>();
          const stack = [id];
          let reachesCapture = false;
          let reachesMain = false;
          while (stack.length > 0) {
            const cur = stack.pop();
            if (cur === undefined || visited.has(cur)) continue;
            visited.add(cur);
            const info = getModuleInfo(cur);
            if (!info) continue;
            const base = cur.replaceAll("\\", "/").split("?")[0] ?? "";
            if (base === CAPTURE_ENTRY || base.endsWith("/src/capture.tsx")) {
              reachesCapture = true;
            } else if (base === MAIN_ENTRY || base.endsWith("/src/main.tsx")) {
              reachesMain = true;
            }
            for (const imp of info.importers) stack.push(imp);
            for (const imp of info.dynamicImporters) stack.push(imp);
          }
          // Explicitly name the shared vendor chunk so Rollup does not pull
          // shared dependencies (e.g. react, @tauri-apps/api/core, CJS helpers)
          // transitively into `main-vendor`.
          if (reachesMain && !reachesCapture) {
            return "main-vendor";
          }
          if (reachesMain && reachesCapture) {
            return "vendor";
          }
          return undefined;
        },
      },
    },
  },
});
