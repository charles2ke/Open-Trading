import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "@playwright/test";

async function startupEvents(timeoutValue) {
  const environment = { ...process.env, PORT: "0", MONGODB_URI: "" };
  if (timeoutValue === undefined) delete environment.SERVER_SHUTDOWN_TIMEOUT_MS;
  else environment.SERVER_SHUTDOWN_TIMEOUT_MS = timeoutValue;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/server.js", import.meta.url))], {
    env: environment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = once(child, "close");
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
  let exit;
  let signalled;
  try {
    await started;
  } finally {
    signalled = child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      exit = await closed;
    } finally {
      clearTimeout(deadline);
    }
  }
  assert.ok(signalled, "Server exited before SIGTERM could be sent");
  // Node terminates child processes forcibly on Windows rather than delivering SIGTERM.
  if (process.platform !== "win32") {
    assert.deepEqual(exit, [0, null]);
    assert.ok(events.some((event) => event.event === "server.shutdown_complete"));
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
