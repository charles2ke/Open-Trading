import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createHealthCheck } from "../src/server/healthcheck.js";

async function withHealthEndpoint(healthCheck, callback) {
  const server = createServer(async (request, response) => {
    if (request.url !== "/healthz") {
      response.writeHead(404);
      response.end();
      return;
    }
    const result = await healthCheck();
    response.writeHead(result.statusCode, {
      "Content-Type": "application/json",
      Connection: "close"
    });
    response.end(JSON.stringify(result.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}/healthz`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function assertHealth(url, expectedStatus, expectedBody) {
  const response = await fetch(url);
  assert.equal(response.status, expectedStatus);
  assert.deepEqual(await response.json(), expectedBody);
}

test("health endpoint returns 200 when MongoDB is not configured", async () => {
  const healthCheck = createHealthCheck({
    databaseConfigured: false,
    isInitialized: () => true,
    dataStorePromise: Promise.resolve(null),
    onPingFailure: () => {}
  });

  await withHealthEndpoint(healthCheck, (url) => assertHealth(url, 200, { status: "ok" }));
});

test("health endpoint returns 503 during initialization, then 200 when ready", async () => {
  let initialized = false;
  let resolveDataStore;
  let checks = 0;
  const dataStorePromise = new Promise((resolve) => {
    resolveDataStore = resolve;
  });
  const healthCheck = createHealthCheck({
    databaseConfigured: true,
    isInitialized: () => initialized,
    dataStorePromise,
    onPingFailure: () => {}
  });

  await withHealthEndpoint(healthCheck, async (url) => {
    await assertHealth(url, 503, { status: "unavailable" });
    initialized = true;
    resolveDataStore({ check: async () => { checks += 1; } });
    await assertHealth(url, 200, { status: "ok" });
  });
  assert.equal(checks, 1);
});

test("health endpoint reports initialization and ping failures, then recovers", async () => {
  const failedInitialization = createHealthCheck({
    databaseConfigured: true,
    isInitialized: () => true,
    dataStorePromise: Promise.resolve(null),
    onPingFailure: () => {}
  });
  await withHealthEndpoint(failedInitialization, (url) => assertHealth(url, 503, { status: "unavailable" }));

  const initializationFailure = Promise.reject(new Error("initialization failed"));
  initializationFailure.catch(() => {});
  const rejectedInitialization = createHealthCheck({
    databaseConfigured: true,
    isInitialized: () => true,
    dataStorePromise: initializationFailure,
    onPingFailure: () => {}
  });
  await withHealthEndpoint(rejectedInitialization, (url) => assertHealth(url, 503, { status: "unavailable" }));

  let pingFails = true;
  const failures = [];
  const healthCheck = createHealthCheck({
    databaseConfigured: true,
    isInitialized: () => true,
    dataStorePromise: Promise.resolve({
      check: async () => {
        if (pingFails) throw new Error("temporary ping failure");
      }
    }),
    onPingFailure: (error) => failures.push(error.message)
  });
  await withHealthEndpoint(healthCheck, async (url) => {
    await assertHealth(url, 503, { status: "unavailable" });
    pingFails = false;
    await assertHealth(url, 200, { status: "ok" });
  });
  assert.deepEqual(failures, ["temporary ping failure"]);
});
