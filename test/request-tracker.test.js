import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import test from "node:test";
import { createRequestTracker } from "../src/server/request-tracker.js";

test("drains disconnected request handlers before datastore cleanup", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let started;
  const handlerStarted = new Promise((resolve) => { started = resolve; });
  let completed = false;
  const tracker = createRequestTracker(async () => {
    started();
    await pending;
    completed = true;
  }, () => {});
  const server = createServer(tracker.handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = request({ host: "127.0.0.1", port: server.address().port });
  client.on("error", () => {});
  client.end();
  await handlerStarted;
  client.destroy();
  await new Promise((resolve) => server.close(resolve));

  let drained = false;
  const drain = tracker.drain().then(() => { drained = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  release();
  await drain;
  assert.equal(completed, true);
  assert.equal(drained, true);
});

test("drain handles rejected and completed request handlers", async () => {
  let rejectHandler;
  const errors = [];
  const tracker = createRequestTracker(() => new Promise((resolve, reject) => {
    rejectHandler = reject;
  }), (error) => errors.push(error.message));
  tracker.handle({}, {});
  await new Promise((resolve) => setImmediate(resolve));
  const drain = tracker.drain();
  rejectHandler(new Error("handler failed"));
  await drain;
  await tracker.drain();
  assert.deepEqual(errors, ["handler failed"]);
});

test("drain handles a failing error callback", async () => {
  const tracker = createRequestTracker(
    () => { throw new Error("handler failed"); },
    () => { throw new Error("error callback failed"); }
  );
  tracker.handle({}, {});
  await tracker.drain();
  await tracker.drain();
});
