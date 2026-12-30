import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { placeOrder } from "../src/core/paper/orders.js";
import { createPlan } from "../src/core/paper/plans.js";
import { advanceDays, evaluateWorkspace, findAccount, loadWorkspace, marketContext } from "../src/core/paper/workspace.js";
import { applyQuotes, getInstrument, resetQuotes } from "../src/core/trading.js";

const NOW = Date.parse("2026-01-31T12:00:00Z");
const storage = { getItem: () => null };

function quote(at) {
  applyQuotes([{ symbol: "AAPL", price: 100, previousClose: 100, asOf: new Date(at).toISOString() }], "live");
}

function workspaceWithAutomation(expiresOn) {
  quote(NOW);
  const workspace = loadWorkspace(storage, NOW);
  const account = findAccount(workspace);
  const context = marketContext(workspace, NOW);
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "buy", type: "limit", quantity: 1, triggerPrice: 110, expiresOn }, context), "");
  assert.equal(createPlan(account, { symbol: "AAPL", amount: 100, frequency: "weekly" }, context), "");
  return workspace;
}

afterEach(resetQuotes);

test("live orders and plans require a current, non-future quote", () => {
  const initial = workspaceWithAutomation();
  for (const [age, fills] of [[0, true], [120_000, true], [120_001, false], [-1, false]]) {
    quote(NOW - age);
    const result = evaluateWorkspace(initial, NOW);
    assert.equal(result.notices.length, fills ? 2 : 0, `quote age ${age}`);
    assert.equal(findAccount(result.workspace).orders[0].status, fills ? "filled" : "open");
    assert.equal(findAccount(result.workspace).plans[0].next, fills ? 1 : 0);
  }
  resetQuotes();
  const unavailable = evaluateWorkspace(initial, NOW);
  assert.equal(unavailable.notices.length, 0);
  assert.equal(findAccount(unavailable.workspace).orders[0].status, "open");
  assert.equal(findAccount(unavailable.workspace).plans[0].next, 0);
});

test("live orders expire without a fresh quote", () => {
  const initial = workspaceWithAutomation("2026-01-31");
  resetQuotes();
  const result = evaluateWorkspace(initial, Date.parse("2026-02-01T00:00:00Z"));
  assert.equal(findAccount(result.workspace).orders[0].status, "expired");
  assert.equal(findAccount(result.workspace).plans[0].next, 0);
  assert.match(result.notices[0], /expired/);
});

test("mixed live and illustrative markets advance fallback assets independently", () => {
  quote(NOW);
  const workspace = loadWorkspace(storage, NOW);
  const account = findAccount(workspace);
  assert.equal(createPlan(account, { symbol: "BTC", amount: 100, frequency: "weekly" }, marketContext(workspace, NOW)), "");

  const result = advanceDays(workspace, 7, NOW);
  assert.equal(result.error, "");
  assert.equal(result.workspace.day, 7);
  assert.equal(findAccount(result.workspace).plans[0].status, "active");
  assert.match(result.notices.join(" "), /BTC/);
  assert.equal(getInstrument("AAPL").price, 100);
  assert.equal(getInstrument("AAPL").source, "live");
  assert.equal(getInstrument("BTC").source, "illustrative");
});

test("illustrative and live exits do not leave an orphan live exit open", () => {
  const workspace = loadWorkspace(storage, NOW);
  const account = findAccount(workspace);
  const illustrative = marketContext(workspace, NOW);
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "buy", quantity: 1 }, illustrative), "");
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "sell", type: "stop-loss", quantity: 1, triggerPrice: 90 }, illustrative), "");

  quote(NOW);
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "sell", type: "stop-loss", quantity: 1, triggerPrice: 90 }, marketContext(workspace, NOW)), "");

  applyQuotes([{ symbol: "AAPL", price: 89, previousClose: 100, asOf: new Date(NOW).toISOString() }], "illustrative");
  const result = evaluateWorkspace(workspace, NOW);
  assert.deepEqual(findAccount(result.workspace).orders.map((order) => order.status), ["filled", "cancelled"]);
  assert.equal(findAccount(result.workspace).portfolio.positions.AAPL, undefined);
});

test("an orphaned live limit sell is cancelled before trigger evaluation", () => {
  const workspace = loadWorkspace(storage, NOW);
  const account = findAccount(workspace);
  quote(NOW);
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "buy", quantity: 1 }, marketContext(workspace, NOW)), "");
  assert.equal(placeOrder(account, { symbol: "AAPL", side: "sell", type: "limit", quantity: 1, triggerPrice: 110 }, marketContext(workspace, NOW)), "");
  account.portfolio.positions = {};
  const result = evaluateWorkspace(workspace, NOW);
  assert.equal(findAccount(result.workspace).orders[0].status, "cancelled");
  assert.equal(findAccount(result.workspace).orders[0].reason, "Position closed");
});
