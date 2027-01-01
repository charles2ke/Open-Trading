import { DATA_AS_OF, DATA_PROVIDER, DATA_SOURCE, priceHistory, securityBySymbol } from "./dataset.js";
import { maxDrawdown, mean, winRate } from "./stats.js";
import { rsi, sma } from "./technicals.js";

export const BACKTEST_RULES = Object.freeze({
  sma: "Moving-average crossover",
  rsi: "RSI reversal"
});

export const BACKTEST_LIMITATIONS = Object.freeze([
  "Prices come from the bundled illustrative dataset. They are generated for practice and are not real market history.",
  "Survivorship: only securities listed in the dataset today are available, so companies that failed or were delisted are missing and results may look better than they would have been.",
  "Monetary amounts are reported in the security's trading currency (native currency); dividends, taxes, borrowing costs, and FX gains or losses are not included.",
  "Signals use each day's close and fill at the next day's open. A position still open at the end is valued at the last close.",
  "Past or simulated results do not predict future returns. This is not investment advice."
]);

const DEFAULTS = Object.freeze({
  rule: "sma", bars: 504, startingCash: 100_000, commission: 0, feePercent: 0, slippagePercent: 0.05, fast: 20, slow: 50, period: 14, buyBelow: 30, sellAbove: 70
});

function whole(value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function between(value, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

function ruleProblem(options) {
  if (options.rule === "sma") {
    return whole(options.fast, 2, 200) && whole(options.slow, 3, 250) && options.fast < options.slow
      ? "" : "The fast average must be shorter than the slow average (2 to 250 days).";
  }
  return whole(options.period, 2, 100) && between(options.buyBelow, 1, 99) && between(options.sellAbove, 1, 99) && options.buyBelow < options.sellAbove
    ? "" : "RSI needs a period of 2 to 100 days and a buy level below the sell level.";
}

function optionsProblem(options) {
  if (!Object.hasOwn(BACKTEST_RULES, options.rule)) return "Choose a supported rule.";
  if (!whole(options.bars, 60, 1_260)) return "The period must be 60 to 1,260 trading days.";
  if (!between(options.startingCash, 100, 100_000_000)) return "Starting cash must be between 100 and 100,000,000 in the security's trading currency.";
  if (!between(options.commission, 0, 1_000) || !between(options.feePercent, 0, 10) || !between(options.slippagePercent, 0, 10)) {
    return "Commission must be 0 to 1,000 in the security's trading currency; fee and slippage must be 0% to 10%.";
  }
  const warmUp = options.rule === "sma" ? options.slow : options.period + 1;
  return ruleProblem(options) || (options.bars > warmUp ? "" : "The period is too short for this rule.");
}

function signalFor(options, closes) {
  if (options.rule === "sma") {
    const slow = sma(closes, options.slow);
    if (slow === null) return "hold";
    return sma(closes, options.fast) > slow ? "buy" : "sell";
  }
  const value = rsi(closes, options.period);
  if (value === null) return "hold";
  if (value <= options.buyBelow) return "buy";
  return value >= options.sellAbove ? "sell" : "hold";
}

function buyAt(open, cash, options) {
  const price = open * (1 + options.slippagePercent / 100);
  const quantity = Math.max(0, Math.floor((cash - options.commission) / (price * (1 + options.feePercent / 100))));
  return { price, quantity, fee: options.commission + price * quantity * options.feePercent / 100 };
}

function closeTrade(entry, bar, price, fee, open) {
  const profit = (price - entry.price) * entry.quantity - entry.fee - fee;
  return {
    entryDate: entry.date,
    entryPrice: entry.price,
    exitDate: bar.date,
    exitPrice: price,
    quantity: entry.quantity,
    fees: entry.fee + fee,
    profit,
    returnPercent: (profit / (entry.price * entry.quantity + entry.fee)) * 100,
    open
  };
}

function simulate(bars, options) {
  const closes = bars.map((bar) => bar.close);
  const equity = [options.startingCash];
  const trades = [];
  let cash = options.startingCash;
  let entry = null;
  let signal = "hold";
  for (const [index, bar] of bars.entries()) {
    if (signal === "buy" && !entry) {
      const fill = buyAt(bar.open, cash, options);
      if (fill.quantity > 0) {
        entry = { ...fill, date: bar.date };
        cash -= fill.price * fill.quantity + fill.fee;
      }
    } else if (signal === "sell" && entry) {
      const price = bar.open * (1 - options.slippagePercent / 100);
      const fee = options.commission + price * entry.quantity * options.feePercent / 100;
      if (cash + price * entry.quantity >= fee) {
        cash += price * entry.quantity - fee;
        trades.push(closeTrade(entry, bar, price, fee, false));
        entry = null;
      }
    }
    equity.push(cash + (entry ? entry.quantity * bar.close : 0));
    signal = signalFor(options, closes.slice(0, index + 1));
  }
  if (entry) trades.push(closeTrade(entry, bars.at(-1), bars.at(-1).close, 0, true));
  return { equity, trades };
}

function buyAndHoldReturn(bars, options) {
  const { price, quantity, fee } = buyAt(bars[0].open, options.startingCash, options);
  return (quantity * (bars.at(-1).close - price) - (quantity > 0 ? fee : 0)) / options.startingCash * 100;
}

export function runBacktest(symbol, input = {}) {
  const options = { ...DEFAULTS, ...input };
  const error = optionsProblem(options);
  if (error) return { available: false, reason: error };
  const security = securityBySymbol(symbol);
  if (!security) return { available: false, reason: `Price history for ${symbol} is unavailable, so it cannot be backtested.` };

  const bars = priceHistory(security.symbol, { bars: options.bars });
  const { equity, trades } = simulate(bars, options);
  const closed = trades.filter((trade) => !trade.open);
  const profits = closed.map((trade) => trade.profit);
  const wins = winRate(profits);
  const netProfit = equity.at(-1) - options.startingCash;
  return {
    available: true,
    symbol: security.symbol,
    currency: security.currency,
    rule: BACKTEST_RULES[options.rule],
    source: { provider: DATA_PROVIDER, source: DATA_SOURCE, asOf: DATA_AS_OF },
    period: { start: bars[0].date, end: bars.at(-1).date, bars: bars.length },
    assumptions: { ...options, currency: security.currency },
    netProfit,
    returnPercent: (netProfit / options.startingCash) * 100,
    buyAndHoldReturnPercent: buyAndHoldReturn(bars, options),
    maxDrawdownPercent: maxDrawdown(equity) * 100,
    winRatePercent: wins === null ? null : wins * 100,
    averageProfit: mean(profits),
    closedTrades: closed.length,
    fees: trades.reduce((sum, trade) => sum + trade.fees, 0),
    trades,
    missing: ["dividends", "delisted securities", ...(closed.length === 0 ? ["win rate", "average profit"] : [])],
    limitations: BACKTEST_LIMITATIONS
  };
}
