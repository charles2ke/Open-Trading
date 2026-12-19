import assert from "node:assert/strict";
import test from "node:test";
import { brokerOrderLimiters, ConfirmationStore, isRecentSignIn, isSameOrigin, isStateChanging, RateLimiter, realMoneySettings, trustedHosts } from "../src/server/trade-security.js";

test("reads real-money settings with safe defaults and bounds", () => {
  assert.deepEqual(realMoneySettings({}), { reauthMs: 15 * 60_000, rateLimit: 5, rateWindowMs: 10 * 60_000 });
  assert.deepEqual(realMoneySettings({ REAL_MONEY_REAUTH_MINUTES: "5", REAL_MONEY_RATE_LIMIT: "3" }), { reauthMs: 5 * 60_000, rateLimit: 3, rateWindowMs: 10 * 60_000 });
  assert.deepEqual(realMoneySettings({ REAL_MONEY_REAUTH_MINUTES: "9999", REAL_MONEY_RATE_LIMIT: "9999" }), { reauthMs: 480 * 60_000, rateLimit: 100, rateWindowMs: 10 * 60_000 });
  assert.deepEqual(realMoneySettings({ REAL_MONEY_REAUTH_MINUTES: "-1", REAL_MONEY_RATE_LIMIT: "1.5" }), { reauthMs: 15 * 60_000, rateLimit: 5, rateWindowMs: 10 * 60_000 });
  assert.deepEqual(realMoneySettings({ REAL_MONEY_REAUTH_MINUTES: "abc", REAL_MONEY_RATE_LIMIT: "0" }), { reauthMs: 15 * 60_000, rateLimit: 5, rateWindowMs: 10 * 60_000 });
});

test("classifies state-changing methods", () => {
  for (const method of ["GET", "head", "OPTIONS"]) assert.equal(isStateChanging(method), false);
  for (const method of ["POST", "put", "DELETE", "PATCH", undefined]) assert.equal(isStateChanging(method), true);
});

test("derives trusted hosts from the public base URL", () => {
  assert.deepEqual(trustedHosts("https://Trade.Example.com/app"), ["trade.example.com"]);
  assert.deepEqual(trustedHosts(""), []);
  assert.deepEqual(trustedHosts(undefined), []);
  assert.deepEqual(trustedHosts("not a url"), []);
});

test("accepts only same-origin browser requests", () => {
  assert.equal(isSameOrigin({ origin: "http://127.0.0.1:4173", host: "127.0.0.1:4173" }), true);
  assert.equal(isSameOrigin({ origin: "https://trade.example.com", host: "Trade.Example.com", "sec-fetch-site": "same-origin" }), true);
  assert.equal(isSameOrigin({ origin: "https://trade.example.com", host: "internal:8080" }, ["trade.example.com"]), true);
  assert.equal(isSameOrigin({ origin: "https://evil.example", host: "trade.example.com" }), false);
  assert.equal(isSameOrigin({ origin: "https://trade.example.com", host: "trade.example.com", "sec-fetch-site": "cross-site" }), false);
  assert.equal(isSameOrigin({ host: "trade.example.com" }), false);
  assert.equal(isSameOrigin({ origin: "null", host: "trade.example.com" }), false);
  assert.equal(isSameOrigin({ origin: "https://trade.example.com" }), false);
  assert.equal(isSameOrigin(), false);
});

test("requires a recent sign-in for real-money actions", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  assert.equal(isRecentSignIn(new Date(now - 60_000), now, 15 * 60_000), true);
  assert.equal(isRecentSignIn(new Date(now - 16 * 60_000), now, 15 * 60_000), false);
  assert.equal(isRecentSignIn(new Date(now + 60_000), now, 15 * 60_000), false);
  assert.equal(isRecentSignIn(new Date("invalid"), now, 15 * 60_000), false);
  assert.equal(isRecentSignIn("2026-01-01T12:00:00Z", now, 15 * 60_000), false);
  assert.equal(isRecentSignIn(undefined, now, 15 * 60_000), false);
});

test("rate limits attempts per key within a sliding window", () => {
  let time = 0;
  const limiter = new RateLimiter(2, 1_000, () => time, 2);
  assert.equal(limiter.attempt("a"), true);
  assert.equal(limiter.attempt("a"), true);
  assert.equal(limiter.attempt("a"), false);
  assert.equal(limiter.attempt("b"), true);
  time = 1_000;
  assert.equal(limiter.attempt("a"), true);
  assert.equal(limiter.attempt("c"), true);
  assert.equal(limiter.hits.size, 2);
  assert.equal(limiter.hits.has("b"), false);
  assert.equal(new RateLimiter(1, 1_000).attempt("x"), true);
});

test("limits previews and placements independently per user", () => {
  const limiters = brokerOrderLimiters(realMoneySettings({ REAL_MONEY_RATE_LIMIT: "1" }));
  assert.equal(limiters["broker.order.preview"].attempt("user:a"), true);
  assert.equal(limiters["broker.order.preview"].attempt("user:a"), false);
  assert.equal(limiters["broker.order"].attempt("user:a"), true);
  assert.equal(limiters["broker.order"].attempt("user:a"), false);
  assert.equal(limiters["broker.order.preview"].attempt("user:b"), true);
  assert.equal(limiters["broker.order"].attempt("user:b"), true);
});

test("issues single-use, owner-bound, expiring confirmation tokens", () => {
  let time = 1_000;
  let counter = 0;
  const store = new ConfirmationStore(100, () => time, () => `token-${++counter}`, 2);
  const first = store.issue("user:a", { order: 1 });
  assert.deepEqual(first, { token: "token-1", expiresAt: new Date(1_100) });
  assert.equal(store.consume("user:b", "token-1"), null);
  assert.equal(store.consume("user:a", "token-1"), null, "a token is discarded after any attempt");

  store.issue("user:a", { order: 2 });
  assert.deepEqual(store.consume("user:a", "token-2"), { order: 2 });
  assert.equal(store.consume("user:a", "token-2"), null);
  assert.equal(store.consume("user:a", ""), null);
  assert.equal(store.consume("user:a", undefined), null);

  store.issue("user:a", { order: 3 });
  time += 100;
  assert.equal(store.consume("user:a", "token-3"), null);

  store.issue("user:a", { order: 4 });
  time += 200;
  store.issue("user:a", { order: 5 });
  assert.equal(store.entries.has("token-4"), false, "expired tokens are pruned");
  store.issue("user:a", { order: 6 });
  store.issue("user:a", { order: 7 });
  assert.equal(store.entries.size, 2);
  assert.equal(store.consume("user:a", "token-5"), null);

  const real = new ConfirmationStore();
  const issued = real.issue("user:a", {});
  assert.match(issued.token, /^[\w-]{43}$/);
  assert.deepEqual(real.consume("user:a", issued.token), {});
});
