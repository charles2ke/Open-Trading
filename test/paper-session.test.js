import assert from "node:assert/strict";
import { test } from "node:test";
import { createPaperSession, PENDING_REMOTE_KEY } from "../src/paper-session.js";
import { WORKSPACE_KEY } from "../src/core/paper/workspace.js";
import { STORAGE_KEY } from "../src/core/storage.js";
import { resetQuotes } from "../src/core/trading.js";

function memoryStorage(values = {}) {
  const map = new Map(Object.entries(values));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
    value: map
  };
}

function installBrowser(storage, fetchImpl, locks) {
  globalThis.localStorage = storage;
  globalThis.fetch = fetchImpl;
  globalThis.window = {
    addEventListener() {},
    setInterval() {}
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: locks ? { locks } : {}
  });
}

test("serializes two cross-tab updates through one Web Lock", async () => {
  const storage = memoryStorage();
  let tail = Promise.resolve();
  const names = [];
  const locks = {
    request(name, options, operation) {
      assert.equal(name, "opentrading.paper.session");
      assert.equal(options.mode, "exclusive");
      names.push(name);
      tail = tail.then(() => operation({ name }));
      return tail;
    }
  };
  installBrowser(storage, async () => ({ ok: false, status: 503 }), locks);

  const first = createPaperSession({ onChange() {}, onNotices() {} });
  const second = createPaperSession({ onChange() {}, onNotices() {} });

  assert.equal(await first.update((draft) => { draft.accounts[0].portfolio.cash += 1; }), "");
  assert.equal(await second.update((draft) => { draft.accounts[0].portfolio.cash += 2; }), "");
  await Promise.all([first.idle(), second.idle()]);

  const workspace = JSON.parse(storage.getItem(WORKSPACE_KEY));
  assert.equal(workspace.accounts[0].portfolio.cash, 100003);
  assert.equal(names.length, 2);
  resetQuotes();
});

test("flushes a pending remote portfolio before adopting a remote snapshot", async () => {
  const storage = memoryStorage();
  const pending = { cash: 125, positions: {} };
  storage.setItem(PENDING_REMOTE_KEY, JSON.stringify(pending));
  let puts = 0;
  let gets = 0;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return { ok: false, status: 503 };
    if (options.method === "PUT") {
      puts += 1;
      assert.deepEqual(JSON.parse(options.body), pending);
      return { ok: true, status: 204 };
    }
    gets += 1;
    return { ok: true, status: 200, json: async () => pending };
  }, undefined);

  const session = createPaperSession({ onChange() {}, onNotices() {}, onRemoteLoad() {} });
  await session.start();

  assert.equal(puts, 1);
  assert.equal(gets, 1);
  assert.equal(storage.getItem(PENDING_REMOTE_KEY), null);
  assert.equal(session.account().portfolio.cash, 125);
  resetQuotes();
});

test("does not adopt an older remote snapshot while a pending save remains", async () => {
  const storage = memoryStorage();
  const pending = { cash: 130, positions: {} };
  storage.setItem(PENDING_REMOTE_KEY, JSON.stringify(pending));
  let puts = 0;
  let gets = 0;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return { ok: false, status: 503 };
    if (options.method === "PUT") {
      puts += 1;
      return { ok: false, status: 503 };
    }
    gets += 1;
    return { ok: true, status: 200, json: async () => ({ cash: 99, positions: {} }) };
  }, undefined);

  const session = createPaperSession({ onChange() {}, onNotices() {} });
  await session.start();

  assert.equal(puts, 1);
  assert.equal(gets, 0);
  assert.equal(JSON.stringify(JSON.parse(storage.getItem(PENDING_REMOTE_KEY))), JSON.stringify(pending));
  resetQuotes();
});

test("refreshes quotes and adopts only valid remote portfolios", async () => {
  const storage = memoryStorage();
  let quotesSeen = 0;
  let remoteSeen = 0;
  let changed = 0;
  let interval = 0;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return {
      ok: true,
      status: 200,
      json: async () => ({ quotes: [{ symbol: "AAPL", price: 250, previousClose: 248, asOf: "2026-01-05T09:00:00Z" }] })
    };
    if (options.method === "PUT") return { ok: true, status: 204 };
    return { ok: true, status: 200, json: async () => ({ cash: 140, positions: {} }) };
  }, undefined);
  globalThis.window.setInterval = () => { interval += 1; };

  const session = createPaperSession({
    onChange() { changed += 1; },
    onNotices() {},
    onQuotes() { quotesSeen += 1; },
    onRemoteLoad() { remoteSeen += 1; }
  });
  await session.start();

  assert.equal(quotesSeen, 1);
  assert.equal(remoteSeen, 1);
  assert.equal(changed >= 1, true);
  assert.equal(interval, 1);
  assert.equal(session.account().portfolio.cash, 140);

  assert.equal(await session.update((draft) => "validation failed"), "validation failed");
  assert.match(await session.advance(1), /illustrative prices/);
  await session.idle();
  resetQuotes();
});

test("keeps local state after quote and remote request failures", async () => {
  const storage = memoryStorage();
  installBrowser(storage, async (url) => {
    if (url === "./api/quotes") throw new Error("offline");
    throw new Error("server unavailable");
  }, undefined);

  const session = createPaperSession({ onChange() {}, onNotices() {} });
  await session.start();
  assert.equal(session.account().portfolio.cash, 100000);
  assert.equal(await session.update((draft) => { draft.accounts[0].portfolio.cash += 10; }), "");
  assert.equal(session.day(), 0);
  resetQuotes();
});

test("notifies for evaluated automation notices and reloads on storage events", async () => {
  const storage = memoryStorage();
  storage.setItem(PENDING_REMOTE_KEY, "{");
  let listener;
  let intervalCallback;
  installBrowser(storage, async (url) => {
    if (url === "./api/quotes") return { ok: false, status: 503 };
    return { ok: false, status: 503 };
  }, undefined);
  globalThis.window.addEventListener = (name, handler) => { if (name === "storage") listener = handler; };
  globalThis.window.setInterval = (callback) => { intervalCallback = callback; };
  globalThis.Notification = class {};
  globalThis.Notification.permission = "granted";
  globalThis.window.Notification = globalThis.Notification;
  let noticeCount = 0;

  const session = createPaperSession({ onChange() {}, onNotices() { noticeCount += 1; } });
  await session.start();
  await session.update((draft) => {
    draft.alerts.push({
      id: "alert-test", symbol: "AAPL", metric: "price", direction: "above", threshold: 1,
      repeat: "once", source: "illustrative", status: "active", armed: true
    });
  });
  if (listener) listener({ key: WORKSPACE_KEY });
  if (intervalCallback) await intervalCallback();
  await session.idle();
  assert.equal(noticeCount, 1);
  resetQuotes();
});
