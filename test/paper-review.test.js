import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createAccount, recordEquity, syncPortfolio } from "../src/core/paper/account.js";
import { journalCsv, openLotsCsv, realizedCsv, taxLots } from "../src/core/paper/lots.js";
import { placeOrder } from "../src/core/paper/orders.js";
import { accountPerformance } from "../src/core/paper/performance.js";
import { applyQuotes, getInstrument, resetQuotes } from "../src/core/trading.js";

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

test("external snapshots update aggregate basis separately from market-valued flows", () => {
  const value = account({ cash: 0, positions: { AAPL: { quantity: 10, averagePrice: 100 } } });
  const snapshot = (quantity, averagePrice) => ({
    cash: value.portfolio.cash,
    positions: { AAPL: { quantity, averagePrice } }
  });

  syncPortfolio(value, snapshot(20, 150), new Date(NOW).toISOString());
  let open = taxLots(value.journal).open;
  assert.equal(open.reduce((sum, lot) => sum + lot.quantity, 0), 20);
  assert.ok(Math.abs(open.reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0) - 3_000) < 1e-8);
  assert.equal(value.netFlows, 10 * 232.14);

  const previousFlow = value.netFlows;
  syncPortfolio(value, snapshot(20, 160), new Date(NOW).toISOString());
  open = taxLots(value.journal).open;
  assert.ok(Math.abs(open.reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0) - 3_200) < 1e-8);
  assert.equal(value.netFlows, previousFlow);

  syncPortfolio(value, snapshot(10, 160), new Date(NOW).toISOString());
  open = taxLots(value.journal).open;
  assert.equal(open.reduce((sum, lot) => sum + lot.quantity, 0), 10);
  assert.ok(Math.abs(open.reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0) - 1_600) < 1e-8);

  const lowerBasis = account({ cash: 0, positions: { AAPL: { quantity: 10, averagePrice: 200 } } });
  syncPortfolio(lowerBasis, { cash: 0, positions: { AAPL: { quantity: 20, averagePrice: 100 } } }, new Date(NOW).toISOString());
  open = taxLots(lowerBasis.journal).open;
  assert.equal(open.reduce((sum, lot) => sum + lot.quantity, 0), 20);
  assert.ok(Math.abs(open.reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0) - 2_000) < 1e-8);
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
  assert.equal(result.maxDrawdownPercent, null);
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
  assert.equal(accountPerformance(value).benchmarkReturnPercent, null);

  const liveOnly = account();
  liveOnly.equityHistoryAvailable = true;
  liveOnly.sourceHistory.push("live");
  recordEquity(liveOnly, context(1, "live"));
  liveOnly.benchmark = { source: "live", prices: { AAPL: 100, MSFT: 100 } };
  liveOnly.benchmark.prices = {};
  assert.equal(accountPerformance(liveOnly).benchmarkReturnPercent, null);
  liveOnly.benchmark.prices = { AAPL: 100, MSFT: 100 };
  liveOnly.benchmark.prices.MISSING = 50;
  assert.equal(accountPerformance(liveOnly).benchmarkReturnPercent, null);
  delete liveOnly.benchmark.prices.MISSING;
  assert.equal(accountPerformance(liveOnly).benchmarkReturnPercent, 75);
});

test("mixed holding sources persist across same-day equity replacement", () => {
  const value = account({ cash: 5_000, positions: { AAPL: { quantity: 1, averagePrice: 100 } } });
  applyQuotes([{ symbol: "AAPL", price: 200, previousClose: 200, asOf: new Date(NOW).toISOString() }], "live");
  recordEquity(value, context(1, "live"));
  resetQuotes();
  placeOrder(value, { symbol: "BTC", side: "buy", quantity: 0.00001 }, context(1, "illustrative"));
  recordEquity(value, context(1, "illustrative"));

  const result = accountPerformance(value);
  assert.equal(result.mixedSources, true);
  assert.equal(result.benchmarkReturnPercent, null);
  assert.equal(value.equity.length, 2);
  assert.deepEqual(new Set(value.sourceHistory), new Set(["live", "illustrative"]));
});

test("same-day replacement deduplicates by valuation clock and retains benchmark provenance", () => {
  const value = account({ cash: 5_000, positions: { BTC: { quantity: 1, averagePrice: 100 } } });
  recordEquity(value, { now: NOW, liveNow: NOW, illustrativeNow: NOW, source: "illustrative" });
  applyQuotes([{ symbol: "AAPL", price: 100, previousClose: 100, asOf: new Date(NOW).toISOString() }], "live");
  recordEquity(value, { now: NOW, liveNow: NOW, illustrativeNow: NOW, source: "live" });
  resetQuotes();
  recordEquity(value, { now: NOW, liveNow: NOW, illustrativeNow: NOW, source: "illustrative" });

  assert.equal(value.equity.length, 1);
  assert.deepEqual(value.equity[0].marketSources, ["illustrative", "live"]);
  assert.equal(accountPerformance(value).benchmarkReturnPercent, null);
});

test("valuations handle invalid time and older points without market-source history", () => {
  const value = account();
  recordEquity(value, { now: Number.NaN, source: "illustrative" });
  assert.equal(value.equity.length, 0);
  assert.equal(value.equityHistoryAvailable, false);

  const stored = account();
  recordEquity(stored, context());
  delete stored.equity[0].marketSources;
  delete stored.equity[0].sources;
  assert.notEqual(accountPerformance(stored).benchmarkReturnPercent, null);
  stored.equity[0].marketSources = "invalid";
  assert.notEqual(accountPerformance(stored).benchmarkReturnPercent, null);
  stored.equity[0].sources = {};
  assert.doesNotThrow(() => accountPerformance(stored));
  recordEquity(stored, context());
  assert.deepEqual(stored.equity[0].marketSources, ["illustrative"]);
});

test("equity history ignores out-of-order valuations", () => {
  const value = account();
  recordEquity(value, context(10, "illustrative"));
  recordEquity(value, context(5, "illustrative"));
  assert.equal(value.equity.length, 1);
  assert.equal(value.equity[0].at, new Date(NOW + 10 * DAY).toISOString());
});

test("valuation clock changes preserve actual timestamps and invalidate mixed-clock history", () => {
  const value = account();
  value.portfolio.positions.BTC = { quantity: 1, averagePrice: getInstrument("BTC").price };
  const legacyAt = new Date(NOW + 20 * DAY).toISOString();
  value.equity.push({
    at: legacyAt, source: "live", sources: ["illustrative"], portfolioValue: 10_000, value: 10_000
  });
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
  const record = (illustrativeDay, liveDay = 20) => recordEquity(value, {
    now: NOW + liveDay * DAY,
    liveNow: NOW + liveDay * DAY,
    illustrativeNow: NOW + illustrativeDay * DAY,
    source: "live"
  });

  record(2);
  assert.equal(value.equity.length, 2);
  assert.equal(value.equity[0].at, legacyAt);
  assert.equal(value.equity[1].at, new Date(NOW + 2 * DAY).toISOString());
  assert.equal(value.equity[1].clock, "illustrative");
  record(3);
  assert.equal(value.equity[2].at, new Date(NOW + 3 * DAY).toISOString());

  applyQuotes([{ symbol: "AAPL", price: 100, previousClose: 100, asOf: new Date(NOW).toISOString() }], "live");
  value.portfolio.positions.AAPL = { quantity: 1, averagePrice: 100 };
  record(4, 22);
  assert.equal(value.equity.at(-1).clock, "live");
  delete value.portfolio.positions.AAPL;
  record(5, 22);
  assert.equal(value.equity.at(-1).clock, "illustrative");
  record(6, 22);
  assert.equal(value.equity.length, 6);
  assert.equal(value.equity[4].at, new Date(NOW + 5 * DAY).toISOString());
  assert.equal(value.equity[5].at, new Date(NOW + 6 * DAY).toISOString());
  assert.equal(value.equityHistoryAvailable, false);
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("forward clock transitions keep drawdown unavailable", () => {
  const value = account({ cash: 5_000, positions: { BTC: { quantity: 1, averagePrice: 100 } } });
  recordEquity(value, { now: NOW, illustrativeNow: NOW, liveNow: NOW, source: "live" });
  applyQuotes([{ symbol: "AAPL", price: 100, previousClose: 100, asOf: new Date(NOW).toISOString() }], "live");
  value.portfolio.positions = { AAPL: { quantity: 1, averagePrice: 100 } };
  recordEquity(value, { now: NOW + DAY, illustrativeNow: NOW + DAY, liveNow: NOW + DAY, source: "live" });

  assert.deepEqual(value.equity.map((point) => point.clock), ["illustrative", "live"]);
  assert.equal(value.equityHistoryAvailable, false);
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("mixed current holdings have no drawdown before their first valuation", () => {
  const value = account({
    cash: 5_000,
    positions: { AAPL: { quantity: 1, averagePrice: 100 }, BTC: { quantity: 1, averagePrice: 100 } }
  });
  applyQuotes([{ symbol: "AAPL", price: 100, previousClose: 100, asOf: new Date(NOW).toISOString() }], "live");
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("legacy same-day valuation keeps drawdown unavailable", () => {
  const value = account();
  value.portfolio.positions.BTC = { quantity: 1, averagePrice: getInstrument("BTC").price };
  const legacy = {
    at: new Date(NOW).toISOString(), source: "live", sources: ["illustrative"],
    portfolioValue: 10_000, value: 10_000
  };
  value.equity.push(legacy);

  recordEquity(value, { now: NOW, liveNow: NOW, illustrativeNow: NOW, source: "live" });

  assert.equal(value.equity.length, 2);
  assert.equal(value.equity[0], legacy);
  assert.equal(value.equityHistoryAvailable, false);
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("legacy equity snapshots do not produce an unsupported drawdown", () => {
  const value = account();
  delete value.sourceHistory;
  value.equity.push({ at: new Date(NOW).toISOString(), source: "illustrative", value: -2_000 });
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("drawdown rejects legacy or inconsistent flow-adjusted history", () => {
  const value = account();
  value.netFlows = 10_000;
  value.portfolio.cash = 8_000;
  value.equity.push({ at: new Date(NOW).toISOString(), source: "illustrative", portfolioValue: 8_000, value: -2_000 });
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);

  value.netFlows = 0;
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
  value.equity = [];
  delete value.equityHistoryAvailable;
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("drawdown remains available for explicitly flow-free history", () => {
  const value = account();
  value.portfolio.cash = 8_000;
  recordEquity(value, context());
  assert.ok(Math.abs(accountPerformance(value).maxDrawdownPercent - (-20)) < 1e-9);
  syncPortfolio(value, { cash: 18_000, positions: {} }, new Date(NOW).toISOString());
  syncPortfolio(value, { cash: 8_000, positions: {} }, new Date(NOW).toISOString());
  assert.equal(value.netFlows, 0);
  assert.equal(accountPerformance(value).maxDrawdownPercent, null);
});

test("drawdown stays unavailable when a deposit precedes a market loss", () => {
  const value = account();
  value.costs.commission = 0;
  trade(value, "buy", 100, 100, 0);
  syncPortfolio(value, { ...value.portfolio, cash: value.portfolio.cash + 10_000 }, new Date(NOW + DAY).toISOString());
  trade(value, "buy", 100, 100, 1);
  applyQuotes([{ symbol: "AAPL", price: 40, previousClose: 100, asOf: new Date(NOW).toISOString() }], "illustrative");
  recordEquity(value, context(2));
  const result = accountPerformance(value);
  assert.equal(result.portfolioValue, 8_000);
  assert.equal(result.maxDrawdownPercent, null);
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
