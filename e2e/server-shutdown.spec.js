import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "@playwright/test";

async function startupEvents(timeoutValue) {
  const environment = { ...process.env, PORT: "0", MONGODB_URI: "" };
  if (timeoutValue === undefined) delete environment.SERVER_SHUTDOWN_TIMEOUT_MS;
  else environment.SERVER_SHUTDOWN_TIMEOUT_MS = timeoutValue;
  const child = spawn(process.execPath, [new URL("../scripts/server.js", import.meta.url).pathname], {
    env: environment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = once(child, "exit");
  let output = "";
  const events = [];
  const started = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Server exited before startup")));
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const lines = output.split("\n");
      output = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        events.push(event);
        if (event.event === "server.started") resolve();
      }
    });
  });
  try {
    await started;
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  return events;
}

test("warns only when a supplied shutdown deadline is invalid", async () => {
  const invalid = await startupEvents("30000");
  assert.equal(invalid.filter((event) => event.event === "server.invalid_shutdown_timeout").length, 1);
  assert.equal(invalid.find((event) => event.event === "server.invalid_shutdown_timeout").fallbackMs, 120_000);
  const valid = await startupEvents("90000");
  assert.equal(valid.some((event) => event.event === "server.invalid_shutdown_timeout"), false);
  const omitted = await startupEvents(undefined);
  assert.equal(omitted.some((event) => event.event === "server.invalid_shutdown_timeout"), false);
});
