import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createAccount, costsProblem, fillTerms, parseCosts, recordEquity, startingCashProblem, syncPortfolio } from "../src/core/paper/account.js";
import { cancelOrder, evaluateOrders, placeOrder, triggerPriceOf } from "../src/core/paper/orders.js";
import { applyQuotes, executeOrder, getInstrument, resetQuotes, validateOrder } from "../src/core/trading.js";

const NOW = Date.parse("2026-03-02T12:00:00.000Z");
const ctx = { now: NOW, source: "illustrative" };
const AT = new Date(NOW).toISOString();

function setPrice(symbol, price, source = "illustrative") {
  applyQuotes([{ symbol, price, previousClose: price, asOf: AT }], source);
}

function account(costs) {
  return createAccount({ id: "a", name: "A", startingCash: 10_000, costs, at: AT });
}

function holding(quantity = 10, costs) {
  setPrice("AAPL", 100);
  const value = account(costs);
  assert.equal(placeOrder(value, { symbol: "AAPL", side: "buy", quantity }, ctx), "");
  return value;
}

afterEach(resetQuotes);

test("execution terms change the price and fee without changing the default order path", () => {
  setPrice("AAPL", 100);
  const portfolio = { cash: 1_000, positions: {} };
  const buy = executeOrder(portfolio, { symbol: "AAPL", side: "buy", quantity: 2 }, { price: 101, fee: 3 });
  assert.equal(buy.portfolio.cash, 795);
  assert.equal(buy.portfolio.positions.AAPL.averagePrice, 101);
  assert.equal(executeOrder(portfolio, { symbol: "AAPL", side: "buy", quantity: 10 }).portfolio.cash, 0);
  assert.equal(validateOrder(portfolio, { symbol: "AAPL", side: "buy", quantity: 10 }, { fee: 1 }), "This order exceeds your available cash.");
  assert.equal(
    validateOrder({ cash: 0, positions: { AAPL: { quantity: 1, averagePrice: 1 } } }, { symbol: "AAPL", side: "sell", quantity: 1 }, { fee: 101 }),
    "Your cash cannot cover the fee for this order."
  );
});

test("validates costs and starting cash", () => {
  assert.equal(costsProblem(parseCosts({ commission: "1", feePercent: "0.1", slippagePercent: "0.2" })), "");
  assert.match(costsProblem({ commission: -1, feePercent: 0, slippagePercent: 0 }), /Commission/);
  assert.match(costsProblem({ commission: 0, feePercent: 11, slippagePercent: 0 }), /fee/);
  assert.match(costsProblem({ commission: 0, feePercent: 0, slippagePercent: Number.NaN }), /Slippage/);
  assert.equal(startingCashProblem(500), "");
  assert.match(startingCashProblem(99), /Starting cash/);
});

test("market orders pay slippage, percentage fees, and commission", () => {
  const value = holding(10, { commission: 1, feePercent: 1, slippagePercent: 2 });
  assert.equal(value.portfolio.cash, 10_000 - 1_020 - 11.2);
  assert.deepEqual(value.journal.at(-1), {
    id: "entry-1", kind: "fill", at: AT, symbol: "AAPL", side: "buy", type: "market", quantity: 10, price: 102, fee: 11.2, source: "illustrative", note: ""
  });
  assert.equal(fillTerms(value.costs, { side: "sell", quantity: 1, type: "stop-loss" }, 100).price, 98);
  assert.equal(fillTerms(value.costs, { side: "buy", quantity: 1, type: "limit" }, 100).price, 100);
});

test("rejects orders that could not work", () => {
  const value = holding();
  const problem = (input) => placeOrder(value, { symbol: "AAPL", side: "sell", quantity: 1, ...input }, ctx);
  assert.match(problem({ type: "iceberg" }), /supported order type/);
  assert.match(problem({ symbol: "NOPE" }), /supported asset/);
  assert.match(problem({ side: "buy", type: "stop-loss", triggerPrice: 90 }), /sell a position you own/);
  assert.match(problem({ type: "trailing-stop", trailPercent: 0 }), /trailing distance/);
  assert.match(problem({ type: "trailing-stop", trailPercent: 51 }), /trailing distance/);
  assert.match(problem({ type: "limit", triggerPrice: "" }), /price above zero/);
  assert.match(problem({ type: "stop-loss", triggerPrice: 100 }), /below the current price/);
  assert.match(problem({ type: "take-profit", triggerPrice: 100 }), /above the current price/);
  assert.match(problem({ stopLoss: 90 }), /only for buy orders/);
  assert.match(problem({ side: "buy", stopLoss: 100 }), /attached stop-loss/);
  assert.match(problem({ side: "buy", takeProfit: 100 }), /attached take-profit/);
  assert.match(problem({ type: "limit", triggerPrice: 110, expiresOn: "2026-03-01" }), /expiry date/);
  assert.match(problem({ type: "limit", triggerPrice: 110, expiresOn: "soon" }), /expiry date/);
  assert.match(problem({ quantity: 11 }), /cannot sell more/);
  assert.equal(value.orders.length, 0);
});

test("a buy limit fills at the observed price or better, then its attached exits cancel each other", () => {
  setPrice("AAPL", 100);
  const value = account();
  assert.equal(placeOrder(value, { symbol: "AAPL", side: "buy", type: "limit", quantity: 5, triggerPrice: 95, stopLoss: 90, takeProfit: 110 }, ctx), "");
  assert.deepEqual(evaluateOrders(value, ctx), []);
  setPrice("AAPL", 94);
  assert.deepEqual(evaluateOrders(value, ctx), ["Paper limit buy filled: 5 AAPL"]);
  assert.equal(value.portfolio.positions.AAPL.averagePrice, 94);
  assert.deepEqual(value.orders.map((order) => [order.type, order.status]), [["limit", "filled"], ["stop-loss", "open"], ["take-profit", "open"]]);
  assert.deepEqual(evaluateOrders(value, ctx), []);
  setPrice("AAPL", 111);
  assert.deepEqual(evaluateOrders(value, ctx), ["Paper take-profit sell filled: 5 AAPL"]);
  assert.equal(value.orders[1].status, "cancelled");
  assert.equal(value.portfolio.cash, 10_000 + 17 * 5);
});

test("linked orders cancel each other even when part of the position remains", () => {
  const value = holding(3);
  placeOrder(value, { symbol: "AAPL", side: "buy", quantity: 2, stopLoss: 90, takeProfit: 110 }, ctx);
  setPrice("AAPL", 89);
  evaluateOrders(value, ctx);
  assert.equal(value.portfolio.positions.AAPL.quantity, 3);
  assert.deepEqual(value.orders.map((order) => order.reason), ["", "Linked order filled"]);
});

test("one attached exit can be used alone", () => {
  const value = holding();
  assert.equal(placeOrder(value, { symbol: "AAPL", side: "buy", quantity: 1, stopLoss: 80 }, ctx), "");
  assert.equal(value.orders.length, 1);
});

test("a trailing stop follows the high and sells only what is still held", () => {
  const value = holding();
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "trailing-stop", quantity: 10, trailPercent: 10 }, ctx);
  setPrice("AAPL", 200);
  evaluateOrders(value, ctx);
  assert.equal(triggerPriceOf(value.orders[0]), 180);
  placeOrder(value, { symbol: "AAPL", side: "sell", quantity: 4 }, ctx);
  setPrice("AAPL", 175);
  assert.deepEqual(evaluateOrders(value, ctx), ["Paper trailing stop sell filled: 6 AAPL"]);
  assert.deepEqual(value.portfolio.positions, {});
});

test("closing a position cancels its remaining exit orders but not buy orders", () => {
  const value = holding();
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "stop-loss", quantity: 10, triggerPrice: 90 }, ctx);
  placeOrder(value, { symbol: "AAPL", side: "buy", type: "limit", quantity: 1, triggerPrice: 50 }, ctx);
  placeOrder(value, { symbol: "AAPL", side: "sell", quantity: 10 }, ctx);
  assert.deepEqual(value.orders.map((order) => order.status), ["cancelled", "open"]);
});

test("orders expire before they can fill and can be cancelled once", () => {
  const value = holding();
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "limit", quantity: 1, triggerPrice: 110, expiresOn: "2026-03-02" }, ctx);
  setPrice("AAPL", 120);
  assert.deepEqual(evaluateOrders(value, { ...ctx, now: NOW + 86_400_000 }), ["Paper limit order for AAPL expired"]);
  assert.equal(value.orders[0].status, "expired");
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "limit", quantity: 1, triggerPrice: 130, expiresOn: "2026-03-04" }, ctx);
  assert.deepEqual(evaluateOrders(value, ctx), []);
  assert.equal(cancelOrder(value, value.orders[1].id, ctx), "");
  assert.match(cancelOrder(value, value.orders[1].id, ctx), /no longer open/);
  assert.equal(value.journal.at(-1).message, "Limit order cancelled.");
});

test("a triggered order that no longer fits the cash is rejected and journalled", () => {
  setPrice("AAPL", 100);
  const value = account();
  placeOrder(value, { symbol: "AAPL", side: "buy", type: "limit", quantity: 90, triggerPrice: 95 }, ctx);
  placeOrder(value, { symbol: "AAPL", side: "buy", quantity: 50 }, ctx);
  setPrice("AAPL", 94);
  assert.match(evaluateOrders(value, ctx)[0], /was rejected: This order exceeds your available cash/);
  assert.equal(value.orders[0].status, "rejected");
  assert.equal(value.journal.at(-1).status, "failure");
});

test("orders never trigger on a price from another source", () => {
  const value = holding();
  setPrice("AAPL", 100, "live");
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "stop-loss", quantity: 10, triggerPrice: 90 }, ctx);
  setPrice("AAPL", 50, "illustrative");
  assert.deepEqual(evaluateOrders(value, ctx), []);
  setPrice("AAPL", 89, "live");
  assert.equal(evaluateOrders(value, ctx).length, 1);
});

test("expiry uses the order source clock", () => {
  const value = holding();
  setPrice("AAPL", 100, "live");
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "limit", quantity: 1, triggerPrice: 110, expiresOn: "2026-03-10" }, {
    now: NOW,
    liveNow: NOW,
    illustrativeNow: NOW + 30 * 86_400_000,
    source: "live"
  });
  assert.equal(value.orders[0].status, "open");
  assert.equal(
    evaluateOrders(value, { now: NOW + 30 * 86_400_000, liveNow: NOW, illustrativeNow: NOW + 30 * 86_400_000, source: "illustrative" }).length,
    0
  );
  assert.equal(value.orders[0].status, "open");
  resetQuotes();
  assert.equal(
    evaluateOrders(value, { now: NOW, liveNow: Date.parse("2026-03-11T00:00:00Z"), illustrativeNow: NOW, source: "illustrative" }).length,
    1
  );
  assert.equal(value.orders[0].status, "expired");
});

test("outside changes are adopted as flows, not profit", () => {
  const value = holding();
  placeOrder(value, { symbol: "AAPL", side: "sell", type: "stop-loss", quantity: 10, triggerPrice: 90 }, ctx);
  syncPortfolio(value, structuredClone(value.portfolio), AT);
  assert.equal(value.netFlows, 0);
  syncPortfolio(value, { cash: 8_500, positions: { MSFT: { quantity: 2, averagePrice: 50 } } }, AT);
  assert.equal(value.netFlows, -500 - 10 * getInstrument("AAPL").price + 2 * getInstrument("MSFT").price);
  assert.equal(value.orders[0].status, "cancelled");
  assert.deepEqual(value.journal.slice(-2).map((entry) => [entry.kind, entry.side, entry.symbol]), [["adjustment", "sell", "AAPL"], ["adjustment", "buy", "MSFT"]]);
});

test("equity keeps one valuation per day", () => {
  const value = holding();
  recordEquity(value, ctx);
  setPrice("AAPL", 110);
  recordEquity(value, { ...ctx, now: NOW + 1 });
  recordEquity(value, { ...ctx, now: NOW + 86_400_000 });
  assert.deepEqual(value.equity.map((point) => point.value), [10_100, 10_100]);
  assert.equal(value.benchmark.prices.AAPL, 100);
});
