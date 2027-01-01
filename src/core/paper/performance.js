import { maxDrawdown, mean, winRate } from "../research/stats.js";
import { summarizePortfolio } from "../trading.js";
import { basketPrices } from "./account.js";
import { taxLots } from "./lots.js";
import { marketSource, priceSource } from "./market.js";

function total(values) {
  return values.reduce((sum, value) => sum + value, 0);
}

function percent(value) {
  return value === null ? null : value * 100;
}

// Comparing an illustrative starting price with a live one would invent a return, so a mixed history has no benchmark.
function benchmarkReturn({ benchmark, equity }, source, sources) {
  if (!benchmark || benchmark.source !== source ||
      equity.some((point) => (Array.isArray(point.marketSources) ? point.marketSources : [point.source])
        .some((historicalSource) => historicalSource !== source)) ||
      [...sources].some((historicalSource) => historicalSource !== source)) return null;
  const prices = basketPrices(source);
  const constituents = Object.entries(benchmark.prices);
  if (constituents.some(([symbol]) => !prices[symbol])) return null;
  const returns = constituents.map(([symbol, price]) => prices[symbol] / price - 1);
  return percent(mean(returns));
}

export function accountPerformance(account) {
  const summary = summarizePortfolio(account.portfolio);
  const source = marketSource();
  const lots = taxLots(account.journal);
  const sales = new Map();
  for (const row of lots.realized) {
    if (row.gain !== null) sales.set(row.saleId, (sales.get(row.saleId) ?? 0) + row.gain);
  }
  const gains = [...sales.values()];
  const value = summary.portfolioValue - account.netFlows;
  const symbols = [...new Set([...lots.open, ...lots.realized].map((row) => row.symbol))];
  const sources = new Set([
    ...(account.sourceHistory ?? []),
    ...account.journal.filter((entry) => entry.kind === "fill" && entry.source).map((entry) => entry.source),
    ...account.equity.flatMap((point) => point.sources ?? []),
    ...summary.positions.map(priceSource)
  ]);
  // Snapshots do not record when external flows occurred, so they cannot be time-weighted.
  const historyAvailable = account.equityHistoryAvailable === true && account.netFlows === 0 &&
    account.equity.every((point) => Number.isFinite(point.portfolioValue) && point.value === point.portfolioValue &&
      (point.clock === "live" || point.clock === "illustrative")) &&
    !account.equity.some((point) => new Set(Array.isArray(point.sources) ? point.sources : []).size > 1) &&
    new Set(summary.positions.map(priceSource)).size <= 1;
  return {
    portfolioValue: summary.portfolioValue,
    netProfit: value - account.startingValue,
    returnPercent: account.startingValue > 0 ? ((value - account.startingValue) / account.startingValue) * 100 : null,
    maxDrawdownPercent: percent(!historyAvailable || account.startingValue <= 0
      ? null
      : maxDrawdown([account.startingValue, ...account.equity.map((point) => point.value), value])),
    winRatePercent: percent(winRate(gains)),
    closedTrades: gains.length,
    averageWin: mean(gains.filter((gain) => gain > 0)),
    averageLoss: mean(gains.filter((gain) => gain <= 0)),
    fees: total(account.journal.map((entry) => entry.fee ?? 0)),
    mixedSources: sources.size > 1,
    benchmarkReturnPercent: benchmarkReturn(account, source, sources),
    bySymbol: symbols.map((symbol) => {
      const realized = total(lots.realized.filter((row) => row.symbol === symbol).map((row) => row.gain ?? 0));
      const cost = total(lots.open.filter((lot) => lot.symbol === symbol).map((lot) => lot.unitCost * lot.quantity));
      const unrealized = (summary.positions.find((position) => position.symbol === symbol)?.value ?? 0) - cost;
      return { symbol, realized, unrealized, total: realized + unrealized };
    }).sort((left, right) => right.total - left.total)
  };
}
