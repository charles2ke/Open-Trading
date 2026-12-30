import assert from "node:assert/strict";
import { test } from "node:test";
import { runBacktest } from "../src/core/research/backtest.js";
import { DATA_AS_OF, priceHistory } from "../src/core/research/dataset.js";

test("reports trades that reconcile with net profit and discloses its assumptions", () => {
  const options = { rule: "sma", fast: 10, slow: 30, commission: 1, feePercent: 0.1, slippagePercent: 0.1 };
  const result = runBacktest("aapl", options);
  assert.equal(result.available, true);
  assert.equal(result.currency, "USD");
  assert.deepEqual(runBacktest("AAPL", options), result);
  assert.ok(result.closedTrades > 0);
  assert.ok(Math.abs(result.trades.reduce((sum, trade) => sum + trade.profit, 0) - result.netProfit) < 1e-6);
  assert.equal(result.source.asOf, DATA_AS_OF);
  assert.equal(result.period.bars, 504);
  assert.equal(result.assumptions.feePercent, 0.1);
  assert.ok(result.maxDrawdownPercent <= 0);
  assert.ok(result.limitations.some((item) => item.startsWith("Survivorship")));
  assert.ok(result.missing.includes("dividends"));
});

test("labels monetary results with the security native trading currency", () => {
  const eur = runBacktest("SAP");
  const gbp = runBacktest("HSBA");
  const jpy = runBacktest("7203");
  assert.equal(eur.currency, "EUR");
  assert.equal(eur.assumptions.currency, "EUR");
  assert.equal(gbp.currency, "GBP");
  assert.equal(jpy.currency, "JPY");
  assert.ok(eur.limitations.some((item) => item.includes("native currency")));
});

test("fills at the open after the signal, never on the signal bar", () => {
  const { trades } = runBacktest("AAPL", { rule: "sma", fast: 10, slow: 30, slippagePercent: 0 });
  const bars = priceHistory("AAPL");
  const [first] = trades;
  const index = bars.findIndex((bar) => bar.date === first.entryDate);
  assert.ok(index >= 30);
  assert.equal(first.entryPrice, bars[index].open);
});

test("a position still open at the end is valued at the last close", () => {
  const { trades, closedTrades } = runBacktest("TSLA", { rule: "sma", fast: 10, slow: 30 });
  assert.equal(trades.at(-1).open, true);
  assert.equal(trades.at(-1).exitPrice, priceHistory("TSLA").at(-1).close);
  assert.equal(closedTrades, trades.length - 1);
});

test("RSI rules buy weakness and report missing statistics when nothing closes", () => {
  const active = runBacktest("TSLA", { rule: "rsi", buyBelow: 45, sellAbove: 55 });
  assert.ok(active.closedTrades > 0);
  const idle = runBacktest("AAPL", { rule: "rsi", buyBelow: 1, sellAbove: 99 });
  assert.equal(idle.winRatePercent, null);
  assert.equal(idle.netProfit, 0);
  assert.ok(idle.missing.includes("win rate"));
});

test("a budget below one share makes no trades", () => {
  const result = runBacktest("MSFT", { startingCash: 100 });
  assert.equal(result.trades.length, 0);
  assert.equal(result.buyAndHoldReturnPercent, 0);
});

test("explains invalid settings and unavailable history", () => {
  const reason = (options, symbol = "AAPL") => runBacktest(symbol, options).reason;
  assert.match(reason({ rule: "magic" }), /supported rule/);
  assert.match(reason({ bars: 10 }), /60 to 1,260/);
  assert.match(reason({ startingCash: 1 }), /Starting cash/);
  assert.match(reason({ commission: -1 }), /Commission/);
  assert.match(reason({ feePercent: 11 }), /Commission/);
  assert.match(reason({ slippagePercent: 11 }), /Commission/);
  assert.match(reason({ fast: 50, slow: 20 }), /shorter/);
  assert.match(reason({ rule: "rsi", buyBelow: 80 }), /RSI/);
  assert.match(reason({ bars: 60, slow: 100 }), /too short/);
  assert.match(reason({ bars: 60, rule: "rsi", period: 80 }), /too short/);
  assert.match(reason({}, "BTC"), /unavailable/);
  assert.equal(runBacktest("AAPL").available, true);
});
