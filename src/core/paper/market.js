import { instruments, marketInstruments } from "../trading.js";

export const DAY_MS = 86_400_000;
export const MAX_SIMULATED_DAYS = 3_650;
export const SOURCE_LABELS = Object.freeze({ live: "Live quotes", illustrative: "Illustrative prices" });

const DAILY_MOVE = Object.freeze({ stock: 0.025, crypto: 0.05 });

export function priceSource(instrument) {
  return instrument.source === "live" ? "live" : "illustrative";
}

export function marketSource() {
  return marketInstruments().some((instrument) => instrument.source === "live") ? "live" : "illustrative";
}

function seedFor(symbol) {
  let seed = 11;
  for (const character of symbol) seed = (seed * 131 + character.charCodeAt(0)) % 2_147_483_647;
  return seed;
}

function roundPrice(price) {
  return Number(price.toFixed(4));
}

function illustrativePrices(instrument, day) {
  let state = seedFor(instrument.symbol);
  let price = instrument.price;
  let previousClose = instrument.previousClose;
  for (let step = 0; step < day; step += 1) {
    state = (state * 48_271) % 2_147_483_647;
    previousClose = price;
    const move = (2 * state / 2_147_483_647 - 1) * DAILY_MOVE[instrument.assetClass];
    price = Math.max(instrument.price * 0.05, price * (1 + move));
  }
  return { price: roundPrice(price), previousClose: roundPrice(previousClose) };
}

// A seeded walk: the same simulated day always has the same prices, so paper fills are reproducible.
export function illustrativeQuotes(day, now) {
  if (day === 0) return [];
  const asOf = new Date(now).toISOString();
  return instruments.map((instrument) => ({ symbol: instrument.symbol, ...illustrativePrices(instrument, day), asOf }));
}

export function marketTime(day, source, now) {
  return source === "live" ? now : now + day * DAY_MS;
}

export function sourceTime(ctx, source) {
  return source === "live" ? (ctx.liveNow ?? ctx.now) : (ctx.illustrativeNow ?? ctx.now);
}

export function liveQuoteFresh(instrument, now) {
  if (instrument?.source !== "live") return false;
  const age = now - Date.parse(instrument.asOf);
  return age >= 0 && age <= 120_000;
}
