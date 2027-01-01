import assert from "node:assert/strict";
import { test } from "node:test";
import { createPaperSession, PENDING_REMOTE_KEY } from "../src/paper-session.js";
import { WORKSPACE_KEY } from "../src/core/paper/workspace.js";
import { placeOrder } from "../src/core/paper/orders.js";
import { STORAGE_KEY } from "../src/core/storage.js";
import { getInstrument, resetQuotes } from "../src/core/trading.js";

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
  assert.equal(await session.advance(1), "");
  assert.equal(session.day(), 1);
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

test("flushes the initial fill and sends its notification through the service worker when quotes are empty", async () => {
  const storage = memoryStorage();
  const saves = [];
  const notifications = [];
  let quotesSeen = 0;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return { ok: true, json: async () => ({ quotes: [] }) };
    if (options.method === "PUT") {
      saves.push(JSON.parse(options.body));
      return { ok: true, status: 204 };
    }
    return { ok: false, status: 404 };
  });
  globalThis.Notification = class {
    constructor() { assert.fail("Service worker should deliver the notification"); }
  };
  globalThis.Notification.permission = "granted";
  globalThis.window.Notification = globalThis.Notification;
  navigator.serviceWorker = {
    async getRegistration() {
      return { async showNotification(title, options) { notifications.push({ title, options }); } };
    }
  };
  const session = createPaperSession({ onChange() {}, onNotices() {}, onQuotes() { quotesSeen += 1; } });
  assert.equal(await session.update((draft, ctx, account) => placeOrder(account, {
    symbol: "AAPL", side: "buy", type: "limit", quantity: 1, triggerPrice: 1000
  }, ctx)), "");
  assert.equal(saves.length, 0);

  await session.start();

  assert.equal(quotesSeen, 0);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].positions.AAPL.quantity, 1);
  assert.equal(storage.getItem(PENDING_REMOTE_KEY), null);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].options.body, /Paper limit buy filled/);
  resetQuotes();
});

test("retains an initial fill when its remote save fails", async () => {
  const storage = memoryStorage();
  let saves = 0;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return { ok: false, status: 503 };
    if (options.method === "PUT") {
      saves += 1;
      return { ok: false, status: 503 };
    }
    return { ok: false, status: 404 };
  });
  const session = createPaperSession({ onChange() {}, onNotices() {} });
  assert.equal(await session.update((draft, ctx, account) => placeOrder(account, {
    symbol: "AAPL", side: "buy", type: "limit", quantity: 1, triggerPrice: 1000
  }, ctx)), "");

  await session.start();

  assert.equal(saves, 1);
  assert.equal(JSON.parse(storage.getItem(PENDING_REMOTE_KEY)).positions.AAPL.quantity, 1);
  resetQuotes();
});

test("uses default callbacks, ignores unrelated storage events and runs interval evaluations", async () => {
  const storage = memoryStorage();
  let storageListener;
  let interval;
  let changed = 0;
  let requests = 0;
  installBrowser(storage, async (url) => {
    if (url === "./api/quotes") {
      requests += 1;
      return { ok: true, json: async () => ({ quotes: [{ symbol: "AAPL", price: 250, previousClose: 248, asOf: new Date().toISOString() }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ cash: 140, positions: {} }) };
  });
  window.addEventListener = (name, callback) => { if (name === "storage") storageListener = callback; };
  window.setInterval = (callback, delay) => { assert.equal(delay, 60_000); interval = callback; };
  const session = createPaperSession({ onChange() { changed += 1; }, onNotices() {} });
  await session.start();
  assert.equal(session.workspace().accounts[0].portfolio.cash, 140);
  assert.equal(session.context().source, "live");
  const before = changed;
  storageListener({ key: "unrelated" });
  await session.idle();
  assert.equal(changed, before);
  storage.setItem(STORAGE_KEY, JSON.stringify({ cash: 150, positions: {} }));
  storageListener({ key: STORAGE_KEY });
  await session.idle();
  assert.equal(session.account().portfolio.cash, 150);
  assert.equal(await session.advance(1), "");
  delete session.workspace().epoch;
  await interval();
  assert.equal(getInstrument("AAPL").price, 250);
  assert.equal(requests, 2);
  resetQuotes();
});

test("notifies without a service worker and suppresses notifications without permission", async () => {
  const storage = memoryStorage();
  const delivered = [];
  installBrowser(storage, async (url) => url === "./api/quotes"
    ? { ok: false, status: 503 }
    : { ok: false, status: 404 });
  const session = createPaperSession({ onChange() {}, onNotices() {} });
  await session.start();
  const addAlert = (id) => session.update((draft) => {
    draft.alerts.push({
      id, symbol: "AAPL", metric: "price", direction: "above", threshold: 1,
      repeat: "once", source: "illustrative", status: "active", armed: true
    });
  });
  await addAlert("no-api");
  globalThis.Notification = class {
    constructor(title, options) { delivered.push({ title, options }); }
  };
  window.Notification = globalThis.Notification;
  Notification.permission = "denied";
  await addAlert("denied");
  assert.equal(delivered.length, 0);
  Notification.permission = "granted";
  await session.update((draft) => {
    for (const id of ["one", "two"]) draft.alerts.push({
      id, symbol: "AAPL", metric: "price", direction: "above", threshold: 1,
      repeat: "once", source: "illustrative", status: "active", armed: true
    });
  });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].options.body, /\(\+1 more on the Strategy page\)/);
  resetQuotes();
});

test("recovers its queue after errors and tolerates notification failures", async () => {
  const storage = memoryStorage();
  let listener;
  let failChange = false;
  installBrowser(storage, async (url, options = {}) => {
    if (url === "./api/quotes") return { ok: true, json: async () => ({ quotes: null }) };
    if (options.method === "PUT") throw new Error("offline");
    return { ok: false, status: 500 };
  });
  window.addEventListener = (_name, callback) => { listener = callback; };
  globalThis.Notification = class {};
  Notification.permission = "granted";
  window.Notification = Notification;
  navigator.serviceWorker = { async getRegistration() { throw new Error("unavailable"); } };
  const session = createPaperSession({
    onChange() { if (failChange) throw new Error("render failed"); },
    onNotices() {}
  });
  await session.start();
  await assert.rejects(session.update(() => { throw new Error("invalid change"); }), /invalid change/);
  assert.equal(await session.update((draft) => { draft.accounts[0].portfolio.cash += 1; }), "");
  failChange = true;
  listener({ key: WORKSPACE_KEY });
  await assert.rejects(session.idle(), /render failed/);
  failChange = false;
  await session.update((draft) => {
    draft.alerts.push({
      id: "notification-error", symbol: "AAPL", metric: "price", direction: "above", threshold: 1,
      repeat: "once", source: "illustrative", status: "active", armed: true
    });
  });
  await session.idle();
  assert.equal(session.account().portfolio.cash, 100001);
  resetQuotes();
});
