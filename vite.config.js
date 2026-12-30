import { resolve } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { extractPrecacheAssets } from "./src/service-worker-precache.js";

export function generatedPrecachePlugin(pages) {
  return {
    name: "generated-page-precache",
    async closeBundle() {
      const outDir = resolve(import.meta.dirname, "dist");
      const assets = new Set();
      for (const page of pages) {
        const html = await readFile(resolve(outDir, page), "utf8");
        for (const asset of extractPrecacheAssets(html)) assets.add(asset);
      }
      const workerPath = resolve(outDir, "service-worker.js");
      const worker = await readFile(workerPath, "utf8");
      const generated = `const BUILD_ASSETS = ${JSON.stringify([...assets].sort())};`;
      await writeFile(workerPath, worker.replace("const BUILD_ASSETS = [];", generated));
    }
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), generatedPrecachePlugin([
    "index.html", "learn.html", "research.html", "strategy.html",
    "setup.html", "banking.html", "audit.html"
  ])],
  build: {
    target: "es2022",
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        learn: resolve(import.meta.dirname, "learn.html"),
        research: resolve(import.meta.dirname, "research.html"),
        strategy: resolve(import.meta.dirname, "strategy.html"),
        setup: resolve(import.meta.dirname, "setup.html"),
        banking: resolve(import.meta.dirname, "banking.html"),
        audit: resolve(import.meta.dirname, "audit.html")
      }
    }
  }
});
