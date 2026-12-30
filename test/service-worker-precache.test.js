import assert from "node:assert/strict";
import { test } from "node:test";
import { extractPrecacheAssets } from "../src/service-worker-precache.js";

test("extracts strategy entry scripts and dependencies for offline precaching", () => {
  const html = `
    <script type="module" src="./assets/strategy-hash.js"></script>
    <link rel="modulepreload" href="assets/shared-hash.js">
    <link rel="stylesheet" href="./assets/style-hash.css">
    <script src="https://cdn.example.com/ignored.js"></script>
  `;
  assert.deepEqual(extractPrecacheAssets(html), [
    "./assets/shared-hash.js",
    "./assets/strategy-hash.js",
    "./assets/style-hash.css"
  ]);
});
