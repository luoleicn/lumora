// Build an isolated, non-shipping Tauri entry point for the two checkouts.
// The benchmark uses the real IPC commands and never starts the library UI.
import { execFileSync } from "node:child_process";
import { mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";

if (!process.argv[2] || process.platform !== "darwin") throw Error("Pass the PDF.js checkout path on macOS.");
const root = fileURLToPath(new URL(".", import.meta.url));
const desktop = resolve(root, "../../apps/desktop");
const dir = mkdtempSync(join(tmpdir(), "lumora-compare-"));
const outDir = join(dir, "dist");
await build({
  root, configFile: false, plugins: [react(), {
    name: "measure-pdf-commands",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "@tauri-apps/api/core" &&
          (importer?.endsWith("/nativePdfRenderer.ts") || importer?.endsWith("/usePdfKitLayers.ts"))) {
        return resolve(root, "measure.js");
      }
    }
  }],
  resolve: {
    alias: { baseline: resolve(process.argv[2], "apps/desktop/src/components/PdfReader.tsx") },
    dedupe: ["react", "react-dom", "react-pdf", "@lumora/shared"]
  },
  define: { __BENCH_DIR__: JSON.stringify(dir) },
  build: { outDir }
});
const config = {
  identifier: "com.lumora.pdfkit-benchmark",
  build: { frontendDist: outDir, beforeBuildCommand: null },
  app: { windows: [{
    title: "Lumora PDF comparison", width: 856, height: 700, resizable: false,
    alwaysOnTop: process.argv.includes("--keep-visible")
  }] }
};
execFileSync(resolve(desktop, "../../node_modules/.bin/tauri"),
  ["build", "--no-bundle", "--config", JSON.stringify(config)], { cwd: desktop, stdio: "inherit" });
const binary = join(dir, "compare");
copyFileSync(resolve(desktop, "src-tauri/target/release/lumora"), binary);
console.log("Run node scripts/pdfkit-compare/run.mjs", dir);
