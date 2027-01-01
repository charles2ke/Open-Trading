import { executeOrder, getInstrument, marketInstruments, STARTING_CASH, summarizePortfolio } from "../trading.js";
import { taxLots } from "./lots.js";
import { priceSource, sourceTime } from "./market.js";

export const NO_COSTS = Object.freeze({ commission: 0, feePercent: 0, slippagePercent: 0 });
export const MIN_STARTING_CASH = 100;
export const MAX_STARTING_CASH = 100_000_000;
const MAX_EQUITY_POINTS = 1_000;

function within(value, minimum, maximum) {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

export function parseCosts(input) {
  return {
    commission: Number(input.commission),
    feePercent: Number(input.feePercent),
    slippagePercent: Number(input.slippagePercent)
  };
}

export function costsProblem(costs) {
  if (!within(costs.commission, 0, 1_000)) return "Commission must be between $0 and $1,000 per order.";
  if (!within(costs.feePercent, 0, 10)) return "The fee must be between 0% and 10%.";
  if (!within(costs.slippagePercent, 0, 10)) return "Slippage must be between 0% and 10%.";
  return "";
}

export function startingCashProblem(cash) {
  return within(cash, MIN_STARTING_CASH, MAX_STARTING_CASH) ? "" : "Starting cash must be between $100 and $100,000,000.";
}

export function nextId(holder, prefix) {
  holder.sequence += 1;
  return `${prefix}-${holder.sequence}`;
}

function addAdjustment(account, side, symbol, quantity, price, at) {
  account.journal.push({ id: nextId(account, "entry"), kind: "adjustment", at, symbol, side, quantity, price, note: "" });
}

function rebaseLots(account, symbol, quantity, price, at) {
  if (quantity > 0) addAdjustment(account, "sell", symbol, quantity, price, at);
  if (quantity > 0) addAdjustment(account, "buy", symbol, quantity, price, at);
}

function openBasis(account, symbol) {
  return taxLots(account.journal).open
    .filter((lot) => lot.symbol === symbol)
    .reduce((sum, lot) => sum + lot.quantity * lot.unitCost, 0);
}

// Holdings that predate the journal are opened at their recorded average price with an unknown purchase date.
export function createAccount({ id, name, startingCash = STARTING_CASH, costs = NO_COSTS, portfolio, at }) {
  const holdings = portfolio ?? { cash: startingCash, positions: {} };
  const account = {
    id, name, costs: { ...costs }, portfolio: holdings, startingValue: holdings.cash, netFlows: 0, sequence: 0,
    orders: [], plans: [], journal: [], equity: [], benchmark: null, sourceHistory: [], equityHistoryAvailable: true
  };
  for (const [symbol, position] of Object.entries(holdings.positions)) {
    account.startingValue += position.quantity * position.averagePrice;
    addAdjustment(account, "buy", symbol, position.quantity, position.averagePrice, at);
  }
  return account;
}

export function addEvent(account, ctx, symbol, message, status = "info") {
  account.journal.push({ id: nextId(account, "entry"), kind: "event", at: new Date(ctx.now).toISOString(), symbol, message, status, note: "" });
}

export function cancelOrphanedExits(account, at) {
  for (const order of account.orders) {
    if (order.status !== "open" || order.side !== "sell" || account.portfolio.positions[order.symbol]) continue;
    Object.assign(order, { status: "cancelled", closedAt: at, reason: "Position closed" });
  }
}

// Adopts a portfolio changed outside the journal (bank transfer, another device) without counting it as trading profit.
export function syncPortfolio(account, portfolio, at) {
  const current = account.portfolio.positions;
  const cashChange = portfolio.cash - account.portfolio.cash;
  let externalFlow = portfolio.cash - account.portfolio.cash;
  let changed = cashChange !== 0;
  for (const symbol of new Set([...Object.keys(current), ...Object.keys(portfolio.positions)])) {
    const change = Number(((portfolio.positions[symbol]?.quantity ?? 0) - (current[symbol]?.quantity ?? 0)).toFixed(8));
    const oldPosition = current[symbol];
    const newPosition = portfolio.positions[symbol];
    const instrument = getInstrument(symbol);
    if (change !== 0) {
      changed = true;
      externalFlow += change * instrument.price;
    }

    if (change > 0) {
      const basisChange = (newPosition.quantity * newPosition.averagePrice) -
        (oldPosition?.quantity ?? 0) * (oldPosition?.averagePrice ?? 0);
      const addedBasis = basisChange / change;
      if (addedBasis > 0 && Number.isFinite(addedBasis)) {
        addAdjustment(account, "buy", symbol, change, addedBasis, at);
      } else {
        if (oldPosition) addAdjustment(account, "sell", symbol, oldPosition.quantity, oldPosition.averagePrice, at);
        addAdjustment(account, "buy", symbol, newPosition.quantity, newPosition.averagePrice, at);
      }
    } else if (change < 0) {
      addAdjustment(account, "sell", symbol, -change, oldPosition.averagePrice, at);
      if (newPosition) {
        const basis = openBasis(account, symbol);
        const targetBasis = newPosition.quantity * newPosition.averagePrice;
        if (Math.abs(basis - targetBasis) > 0.00000001) {
          rebaseLots(account, symbol, newPosition.quantity, newPosition.averagePrice, at);
        }
      }
    } else if (oldPosition && newPosition && oldPosition.averagePrice !== newPosition.averagePrice) {
      rebaseLots(account, symbol, newPosition.quantity, newPosition.averagePrice, at);
    }
  }
  if (changed) account.equityHistoryAvailable = false;
  account.netFlows += externalFlow;
  account.portfolio = portfolio;
  cancelOrphanedExits(account, at);
}

// Limit-style orders guarantee their price, so slippage only applies to orders that execute at the market.
export function fillTerms(costs, { side, quantity, type }, price) {
  const slips = type !== "limit" && type !== "take-profit";
  const direction = side === "buy" ? 1 : -1;
  const fillPrice = slips ? Number((price * (1 + direction * costs.slippagePercent / 100)).toFixed(8)) : price;
  const fee = Number((costs.commission + fillPrice * quantity * costs.feePercent / 100).toFixed(2));
  return { price: fillPrice, fee };
}

export function fillOrder(account, order, ctx) {
  const instrument = getInstrument(order.symbol);
  const terms = fillTerms(account.costs, order, instrument.price);
  const { portfolio, error } = executeOrder(account.portfolio, order, terms);
  if (error) return { error };
  const at = new Date(ctx.now).toISOString();
  account.portfolio = portfolio;
  account.sourceHistory ??= [];
  account.sourceHistory.push(priceSource(instrument));
  account.journal.push({
    id: nextId(account, "entry"), kind: "fill", at, symbol: order.symbol, side: order.side, type: order.type,
    quantity: order.quantity, price: terms.price, fee: terms.fee, source: priceSource(instrument), note: ""
  });
  cancelOrphanedExits(account, at);
  return { error: "", terms };
}

export function basketPrices(source) {
  return Object.fromEntries(marketInstruments()
    .filter((instrument) => instrument.assetClass === "stock" && priceSource(instrument) === source)
    .map((instrument) => [instrument.symbol, instrument.price]));
}

// Keeps one valuation per day so drawdown can be measured without unbounded storage.
export function recordEquity(account, ctx) {
  const previous = account.equity.at(-1);
  const valuationSources = [...new Set(Object.keys(account.portfolio.positions).map((symbol) => priceSource(getInstrument(symbol))))];
  // Mixed portfolios use wall time so their live holdings aren't stamped with simulated dates.
  const clockSource = valuationSources.includes("live") ? "live" : "illustrative";
  const time = sourceTime(ctx, clockSource);
  const previousTime = previous ? Date.parse(previous.at) : Number.NaN;
  const knownPreviousClock = previous?.clock === "live" || previous?.clock === "illustrative";
  const sameClock = Boolean(previous) && knownPreviousClock && previous.clock === clockSource;
  if (previous && (!sameClock || !Number.isFinite(previousTime))) {
    account.equityHistoryAvailable = false;
  }
  if (!Number.isFinite(time)) {
    account.equityHistoryAvailable = false;
    return;
  }
  if (previous && time < previousTime) {
    account.equityHistoryAvailable = false;
    if (sameClock) return;
  }
  const at = new Date(time).toISOString();
  account.sourceHistory ??= [];
  for (const source of valuationSources) {
    if (!account.sourceHistory.includes(source)) account.sourceHistory.push(source);
  }
  account.benchmark ??= {
    source: ctx.source,
    at,
    prices: marketInstruments()
      .filter((instrument) => instrument.assetClass === "stock")
      .every((instrument) => priceSource(instrument) === ctx.source)
      ? basketPrices(ctx.source)
      : {}
  };
  const portfolioValue = summarizePortfolio(account.portfolio).portfolioValue;
  const point = {
    at,
    source: ctx.source,
    clock: clockSource,
    marketSources: [ctx.source],
    sources: valuationSources,
    portfolioValue,
    value: portfolioValue - account.netFlows
  };
  if (valuationSources.includes("live") && valuationSources.includes("illustrative")) {
    account.equityHistoryAvailable = false;
  }
  if (sameClock && previous?.at.slice(0, 10) === at.slice(0, 10)) {
    point.marketSources = [...new Set([
      ...(Array.isArray(previous.marketSources) ? previous.marketSources : [previous.source]),
      ctx.source
    ])];
    account.equity.pop();
  }
  account.equity.push(point);
  account.equity = account.equity.slice(-MAX_EQUITY_POINTS);
}
