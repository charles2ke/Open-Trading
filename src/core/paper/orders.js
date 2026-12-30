import { getInstrument, validateOrder } from "../trading.js";
import { addEvent, cancelOrphanedExits, fillOrder, fillTerms, nextId } from "./account.js";
import { liveQuoteFresh, priceSource, sourceTime } from "./market.js";

export const ORDER_TYPES = Object.freeze({
  market: "Market",
  limit: "Limit",
  "stop-loss": "Stop-loss",
  "take-profit": "Take-profit",
  "trailing-stop": "Trailing stop"
});

function optionalNumber(value) {
  return value === undefined || value === null || value === "" ? null : Number(value);
}

function expiryOf(expiresOn) {
  return expiresOn ? Date.parse(`${expiresOn}T23:59:59.999Z`) : null;
}

function isPositive(value) {
  return Number.isFinite(value) && value > 0;
}

function parseOrder(input) {
  return {
    symbol: input.symbol,
    side: input.side,
    type: input.type ?? "market",
    quantity: Number(input.quantity),
    triggerPrice: optionalNumber(input.triggerPrice),
    trailPercent: optionalNumber(input.trailPercent),
    stopLoss: optionalNumber(input.stopLoss),
    takeProfit: optionalNumber(input.takeProfit),
    expiresAt: expiryOf(input.expiresOn)
  };
}

function triggerProblem(order, price) {
  if (order.type === "market") return "";
  if (order.type === "trailing-stop") {
    return isPositive(order.trailPercent) && order.trailPercent <= 50 ? "" : "The trailing distance must be more than 0% and at most 50%.";
  }
  if (!isPositive(order.triggerPrice)) return "Enter a price above zero.";
  if (order.type === "stop-loss" && order.triggerPrice >= price) return "A stop-loss must be below the current price.";
  if (order.type === "take-profit" && order.triggerPrice <= price) return "A take-profit must be above the current price.";
  return "";
}

function attachedExitProblem({ side, stopLoss, takeProfit }, entryPrice) {
  if (stopLoss === null && takeProfit === null) return "";
  if (side !== "buy") return "Attached stop-loss and take-profit prices are only for buy orders.";
  if (stopLoss !== null && !(isPositive(stopLoss) && stopLoss < entryPrice)) return "The attached stop-loss must be below the entry price.";
  if (takeProfit !== null && !(isPositive(takeProfit) && takeProfit > entryPrice)) return "The attached take-profit must be above the entry price.";
  return "";
}

function orderProblem(account, order, ctx) {
  if (!Object.hasOwn(ORDER_TYPES, order.type)) return "Choose a supported order type.";
  const instrument = getInstrument(order.symbol);
  if (!instrument) return "Select a supported asset.";
  if (!["market", "limit"].includes(order.type) && order.side !== "sell") return `${ORDER_TYPES[order.type]} orders sell a position you own.`;
  const problem = triggerProblem(order, instrument.price);
  if (problem) return problem;
  const entryPrice = order.type === "limit" ? order.triggerPrice : instrument.price;
  const exitProblem = attachedExitProblem(order, entryPrice)
    || attachedExitProblem({ ...order, takeProfit: null }, Math.min(entryPrice, instrument.price));
  if (exitProblem) return exitProblem;
  const expiryNow = sourceTime(ctx, priceSource(instrument));
  if (order.expiresAt !== null && !(order.expiresAt > expiryNow)) return "Choose an expiry date that is not in the past.";
  return validateOrder(account.portfolio, order, fillTerms(account.costs, order, entryPrice));
}

function openOrder(account, order, ctx, group = null) {
  const instrument = getInstrument(order.symbol);
  account.orders.push({
    ...order,
    id: nextId(account, "order"),
    group,
    status: "open",
    source: priceSource(instrument),
    highPrice: instrument.price,
    createdAt: new Date(ctx.now).toISOString()
  });
}

function openAttachedExits(account, order, ctx) {
  const group = nextId(account, "group");
  for (const [type, triggerPrice] of [["stop-loss", order.stopLoss], ["take-profit", order.takeProfit]]) {
    if (triggerPrice === null) continue;
    openOrder(account, {
      symbol: order.symbol, side: "sell", type, quantity: order.quantity, triggerPrice, trailPercent: null, stopLoss: null, takeProfit: null, expiresAt: null
    }, ctx, group);
  }
}

// Mutates the given draft account; workspace.js always passes a copy.
export function placeOrder(account, input, ctx) {
  const order = parseOrder(input);
  const error = orderProblem(account, order, ctx);
  if (error) return error;
  ctx = { ...ctx, now: sourceTime(ctx, priceSource(getInstrument(order.symbol))) };
  if (order.type !== "market") {
    openOrder(account, order, ctx);
    return "";
  }
  fillOrder(account, order, ctx);
  openAttachedExits(account, order, ctx);
  return "";
}

export function cancelOrder(account, id, ctx) {
  const order = account.orders.find((candidate) => candidate.id === id && candidate.status === "open");
  if (!order) return "This order is no longer open.";
  ctx = { ...ctx, now: sourceTime(ctx, order.source) };
  close(order, "cancelled", ctx, "Cancelled by you");
  addEvent(account, ctx, order.symbol, `${ORDER_TYPES[order.type]} order cancelled.`);
  return "";
}

function close(order, status, ctx, reason = "") {
  Object.assign(order, { status, closedAt: new Date(ctx.now).toISOString(), reason });
}

export function triggerPriceOf(order) {
  return order.type === "trailing-stop" ? order.highPrice * (1 - order.trailPercent / 100) : order.triggerPrice;
}

function isTriggered(order, price) {
  const trigger = triggerPriceOf(order);
  const fallsTo = order.side === "buy" || order.type === "stop-loss" || order.type === "trailing-stop";
  return fallsTo ? price <= trigger : price >= trigger;
}

function closeSiblings(account, order, ctx) {
  for (const sibling of account.orders) {
    if (order.group !== null && sibling.group === order.group && sibling.status === "open") {
      close(sibling, "cancelled", ctx, "Linked order filled");
    }
  }
}

function executeTriggered(account, order, ctx) {
  const label = ORDER_TYPES[order.type];
  const quantity = order.side === "sell"
    ? Math.min(order.quantity, account.portfolio.positions[order.symbol].quantity)
    : order.quantity;
  const { error, terms } = fillOrder(account, { ...order, quantity }, ctx);
  if (error) {
    close(order, "rejected", ctx, error);
    addEvent(account, ctx, order.symbol, `${label} order rejected: ${error}`, "failure");
    return `Paper ${label.toLowerCase()} order for ${order.symbol} was rejected: ${error}`;
  }
  close(order, "filled", ctx);
  Object.assign(order, { quantity, fillPrice: terms.price });
  closeSiblings(account, order, ctx);
  if (order.side === "buy") openAttachedExits(account, order, ctx);
  return `Paper ${label.toLowerCase()} ${order.side} filled: ${quantity} ${order.symbol}`;
}

// Orders are checked oldest first. Exits attached to a fill wait for the next price check.
export function evaluateOrders(account, ctx) {
  const notices = [];
  cancelOrphanedExits(account, new Date(ctx.now).toISOString());
  for (const order of account.orders.filter((candidate) => candidate.status === "open")) {
    if (order.status !== "open") continue;
    const sourceNow = sourceTime(ctx, order.source);
    if (order.expiresAt !== null && sourceNow > order.expiresAt) {
      close(order, "expired", { ...ctx, now: sourceNow }, "Expired unfilled");
      addEvent(account, { ...ctx, now: sourceNow }, order.symbol, `${ORDER_TYPES[order.type]} order expired unfilled.`);
      notices.push(`Paper ${ORDER_TYPES[order.type].toLowerCase()} order for ${order.symbol} expired`);
      continue;
    }
    const instrument = getInstrument(order.symbol);
    // A live-price order must never trigger on an illustrative fallback price, or the reverse.
    if (priceSource(instrument) !== order.source) continue;
    if (order.source === "live" && !liveQuoteFresh(instrument, ctx.liveNow ?? ctx.now)) continue;
    order.highPrice = Math.max(order.highPrice, instrument.price);
    if (isTriggered(order, instrument.price)) notices.push(executeTriggered(account, order, { ...ctx, now: sourceNow }));
  }
  cancelOrphanedExits(account, new Date(ctx.now).toISOString());
  return notices;
}
