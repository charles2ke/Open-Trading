import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createAccount, recordEquity, syncPortfolio } from "../src/core/paper/account.js";
import { journalCsv, openLotsCsv, realizedCsv, taxLots } from "../src/core/paper/lots.js";
import { placeOrder } from "../src/core/paper/orders.js";
import { accountPerformance } from "../src/core/paper/performance.js";
import { applyQuotes, resetQuotes } from "../src/core/trading.js";

const NOW = Date.parse("2026-03-02T12:00:00.000Z");
const DAY = 86_400_000;
const context = (day = 0, source = "illustrative") => ({ now: NOW + day * DAY, source });

function trade(account, side, quantity, price, day, source = "illustrative") {
  applyQuotes([{ symbol: "AAPL", price, previousClose: price, asOf: new Date(NOW).toISOString() }], source);
  assert.equal(placeOrder(account, { symbol: "AAPL", side, quantity }, context(day)), "");
  recordEquity(account, context(day, source));
}

function account(portfolio) {
  return createAccount({ id: "a", name: "A", startingCash: 10_000, costs: { commission: 1, feePercent: 0, slippagePercent: 0 }, portfolio, at: new Date(NOW).toISOString() });
}

afterEach(resetQuotes);

test("matches lots first in, first out with fees in cost and proceeds", () => {
  const value = account();
  trade(value, "buy", 10, 100, 0);
  trade(value, "buy", 10, 120, 10);
  trade(value, "sell", 15, 130, 40);
  const { open, realized } = taxLots(value.journal);
  assert.deepEqual(realized.map((row) => [row.quantity, row.heldDays]), [[10, 40], [5, 30]]);
  const gain = realized.reduce((sum, row) => sum + row.gain, 0);
  assert.ok(Math.abs(gain - (15 * 130 - 1 - 1_001 - 600.5)) < 1e-9);
  assert.equal(open.length, 1);
  assert.equal(open[0].quantity, 5);

  const result = accountPerformance(value);
  assert.equal(result.closedTrades, 1);
  assert.ok(Math.abs(result.averageWin - gain) < 1e-9);
  assert.match(realizedCsv({ realized }), /^symbol,quantity,acquiredAt.*\r\nAAPL,10,2026-03-02T12:00:00.000Z/);
  assert.match(openLotsCsv({ open }), /AAPL,5,.*,120\.1,600\.5,FIFO,illustrative,yes$/);
});

test("reports unknown dates, unmatched quantities, and mixed sources as missing", () => {
  const value = account({ cash: 1_000, positions: { AAPL: { quantity: 2, averagePrice: 50 } } });
  trade(value, "sell", 1, 100, 1);
  const [row] = taxLots(value.journal).realized;
  assert.deepEqual([row.acquiredAt, row.heldDays, row.source], [null, null, "mixed"]);
  assert.match(realizedCsv(taxLots(value.journal)), /AAPL,1,unavailable,/);

  const sale = { id: "entry-9", kind: "fill", at: "2026-01-01", symbol: "AAPL", side: "sell", quantity: 1, price: 10, fee: 0, source: "live" };
  const [unmatched] = taxLots([sale]).realized;
  assert.deepEqual([unmatched.costBasis, unmatched.gain, unmatched.source], [null, null, "live"]);
  const future = { ...sale, id: "entry-8", side: "buy", at: "2027-01-01" };
  assert.equal(taxLots([future, sale]).realized[0].heldDays, null);
});

test("holdings removed outside the journal use up lots without a realized gain", () => {
  const value = account();
  trade(value, "buy", 2, 100, 0);
  syncPortfolio(value, { cash: value.portfolio.cash, positions: {} }, new Date(NOW).toISOString());
  assert.deepEqual(taxLots(value.journal), { open: [], realized: [] });
});

test("journal export neutralizes spreadsheet formulas", () => {
  const value = account();
  trade(value, "buy", 1, 100, 0);
  value.journal[0].note = "=HYPERLINK(\"x\")";
  value.journal.push({ kind: "event", at: "2026-03-02", symbol: "AAPL", message: "Order cancelled.", note: "" });
  const csv = journalCsv(value.journal);
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
  assert.match(csv, /event,AAPL,,,,,,,Order cancelled\.,,yes$/);
});

test("performance separates trading results from outside flows", () => {
  const value = account();
  trade(value, "buy", 10, 100, 0);
  trade(value, "sell", 5, 120, 1);
  trade(value, "sell", 2, 80, 2);
  syncPortfolio(value, { ...value.portfolio, cash: value.portfolio.cash + 5_000 }, new Date(NOW).toISOString());
  const result = accountPerformance(value);
  assert.equal(result.closedTrades, 2);
  assert.equal(result.winRatePercent, 50);
  assert.ok(Math.abs(result.averageWin - 98.5) < 1e-9);
  assert.ok(Math.abs(result.averageLoss + 41.2) < 1e-9);
  assert.equal(result.fees, 3);
  assert.ok(Math.abs(result.netProfit - (100 - 40 - 60 - 3)) < 1e-9);
  assert.ok(result.maxDrawdownPercent < 0);
  assert.ok(Math.abs(result.bySymbol[0].total - result.netProfit) < 1e-9);
  assert.equal(result.mixedSources, false);
  assert.notEqual(result.benchmarkReturnPercent, null);
});

test("performance leaves out figures that cannot be measured", () => {
  const empty = accountPerformance(account({ cash: 0, positions: {} }));
  assert.deepEqual(
    [empty.returnPercent, empty.maxDrawdownPercent, empty.winRatePercent, empty.averageWin, empty.benchmarkReturnPercent],
    [null, null, null, null, null]
  );
  const value = account();
  trade(value, "buy", 1, 100, 0);
  applyQuotes([{ symbol: "AAPL", price: 200, previousClose: 200, asOf: new Date(NOW).toISOString() }], "live");
  assert.equal(accountPerformance(value).benchmarkReturnPercent, null);
  assert.equal(accountPerformance(value).mixedSources, true);
  recordEquity(value, context(1, "live"));
  value.benchmark = { source: "live", prices: { AAPL: 100, MSFT: 100 } };
  assert.equal(accountPerformance(value).benchmarkReturnPercent, null);
  value.equity = value.equity.slice(-1);
  assert.equal(accountPerformance(value).benchmarkReturnPercent, null);
  applyQuotes([
    { symbol: "AAPL", price: 200, previousClose: 200, asOf: new Date(NOW).toISOString() },
    { symbol: "MSFT", price: 150, previousClose: 150, asOf: new Date(NOW).toISOString() }
  ], "live");
  assert.equal(accountPerformance(value).benchmarkReturnPercent, 75);
});

test("attribution ranks symbols and counts unmatched or closed ones", () => {
  const value = account();
  trade(value, "buy", 1, 100, 0);
  placeOrder(value, { symbol: "MSFT", side: "buy", quantity: 1 }, context());
  trade(value, "sell", 1, 150, 1);
  value.journal.push({ id: "entry-99", kind: "fill", at: "2026-03-04", symbol: "NVDA", side: "sell", quantity: 1, price: 5, fee: 0, source: "illustrative", note: "" });
  value.journal.push({ id: "entry-100", kind: "event", at: "2026-03-04", symbol: "TSLA", message: "Order cancelled.", note: "" });
  const { bySymbol } = accountPerformance(value);
  assert.equal(bySymbol.some((row) => row.symbol === "TSLA"), false);
  assert.equal(bySymbol[0].symbol, "AAPL");
  assert.equal(bySymbol.find((row) => row.symbol === "NVDA").total, 0);
});
