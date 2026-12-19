export const BROKER_ID = "trading212";
export const SUPPORTED_BROKER_CURRENCIES = Object.freeze(["USD", "EUR", "GBP", "CHF", "CAD", "AUD", "INR"]);

function money(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
}

function quantity(value) {
  const shares = Number(value);
  return Number.isFinite(shares) ? Math.round(shares * 1e8) / 1e8 : 0;
}

export function brokerSymbol(ticker) {
  return String(ticker ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32).toUpperCase();
}

export function normalizeBrokerCurrency(value) {
  const currency = String(value ?? "").trim().toUpperCase();
  return SUPPORTED_BROKER_CURRENCIES.includes(currency) ? currency : "";
}

export function normalizeBrokerPosition(position) {
  const symbol = brokerSymbol(position?.ticker);
  const shares = quantity(position?.quantity);
  if (!symbol || shares <= 0) return null;
  const averagePrice = money(position?.averagePrice);
  const price = money(position?.currentPrice);
  return Object.freeze({
    symbol,
    quantity: shares,
    averagePrice,
    price,
    value: money(price * shares),
    returnValue: money(Number(position?.ppl ?? (price - averagePrice) * shares))
  });
}

export function normalizeBrokerPositions(positions) {
  return (Array.isArray(positions) ? positions : [])
    .slice(0, 500)
    .map(normalizeBrokerPosition)
    .filter(Boolean);
}

export function normalizeBrokerCash(cash, currency = "") {
  return Object.freeze({
    currency: normalizeBrokerCurrency(currency),
    free: money(cash?.free),
    invested: money(cash?.invested),
    total: money(cash?.total),
    result: money(cash?.ppl ?? cash?.result)
  });
}

export function summarizeBrokerAccount(cash, positions) {
  const holdings = normalizeBrokerPositions(positions);
  const holdingsValue = money(holdings.reduce((total, position) => total + position.value, 0));
  return Object.freeze({
    broker: BROKER_ID,
    currency: cash.currency,
    cash: cash.free,
    holdingsValue,
    accountValue: money(cash.free + holdingsValue),
    returnValue: cash.result,
    positions: Object.freeze(holdings)
  });
}

export const BROKER_ORDER_SIDES = Object.freeze(["buy", "sell"]);
export const MAX_BROKER_ORDER_QUANTITY = 10_000;
const BROKER_TICKER_PATTERN = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;

function hasAtMostDecimals(value, decimals) {
  const scale = 10 ** decimals;
  return Math.abs(Math.round(value * scale) - value * scale) < 1e-6;
}

export function normalizeBrokerOrder(input) {
  const quantityValue = Number(input?.quantity);
  const limitPrice = Number(input?.limitPrice);
  return Object.freeze({
    ticker: String(input?.ticker ?? "").trim().toUpperCase(),
    side: String(input?.side ?? "").trim().toLowerCase(),
    quantity: quantityValue,
    limitPrice,
    value: Number.isFinite(quantityValue) && Number.isFinite(limitPrice) ? money(quantityValue * limitPrice) : 0
  });
}

export function validateBrokerOrder(order, maxOrderValue) {
  if (!BROKER_TICKER_PATTERN.test(order.ticker)) return "Enter a valid Trading 212 ticker, such as AAPL_US_EQ.";
  if (!BROKER_ORDER_SIDES.includes(order.side)) return "Choose buy or sell.";
  if (!Number.isFinite(order.quantity) || order.quantity <= 0 || order.quantity > MAX_BROKER_ORDER_QUANTITY || !hasAtMostDecimals(order.quantity, 8)) {
    return `Enter a quantity between 0.00000001 and ${MAX_BROKER_ORDER_QUANTITY} with up to eight decimal places.`;
  }
  if (!Number.isFinite(order.limitPrice) || order.limitPrice <= 0 || !hasAtMostDecimals(order.limitPrice, 4)) {
    return "Enter a positive limit price with up to four decimal places.";
  }
  if (order.value > maxOrderValue) return `Orders are limited to ${maxOrderValue.toFixed(2)} in the account currency on this deployment.`;
  return "";
}
