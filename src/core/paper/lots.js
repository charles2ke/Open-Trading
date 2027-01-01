import { csvCell } from "../audit.js";
import { DAY_MS } from "./market.js";

function roundQuantity(quantity) {
  return Number(quantity.toFixed(8));
}

function heldDays(acquiredAt, soldAt) {
  const days = acquiredAt === null ? -1 : Math.floor((Date.parse(soldAt) - Date.parse(acquiredAt)) / DAY_MS);
  // A lot bought on a simulated future day and sold on live quotes has no meaningful holding period.
  return days < 0 ? null : days;
}

function sell(lots, entry, realized) {
  const unitProceeds = entry.price - (entry.fee ?? 0) / entry.quantity;
  let remaining = entry.quantity;
  const record = (lot, quantity) => {
    if (entry.kind !== "fill") return;
    const proceeds = unitProceeds * quantity;
    const costBasis = lot ? lot.unitCost * quantity : null;
    realized.push({
      saleId: entry.id,
      symbol: entry.symbol,
      quantity,
      acquiredAt: lot?.acquiredAt ?? null,
      soldAt: entry.at,
      heldDays: heldDays(lot?.acquiredAt ?? null, entry.at),
      proceeds,
      costBasis,
      gain: lot ? proceeds - costBasis : null,
      source: lot && lot.source !== entry.source ? "mixed" : entry.source
    });
  };
  while (remaining > 0 && lots.length > 0) {
    const [lot] = lots;
    const quantity = Math.min(remaining, lot.quantity);
    record(lot, quantity);
    remaining = roundQuantity(remaining - quantity);
    lot.quantity = roundQuantity(lot.quantity - quantity);
    if (lot.quantity === 0) lots.shift();
  }
  if (remaining > 0) record(null, remaining);
}

// First in, first out. Buy fees raise the cost basis and sell fees lower the proceeds.
export function taxLots(journal) {
  const bySymbol = new Map();
  const realized = [];
  for (const entry of journal) {
    if (entry.kind === "event") continue;
    if (!bySymbol.has(entry.symbol)) bySymbol.set(entry.symbol, []);
    const lots = bySymbol.get(entry.symbol);
    if (entry.side === "sell") {
      sell(lots, entry, realized);
      continue;
    }
    lots.push({
      symbol: entry.symbol,
      quantity: entry.quantity,
      acquiredAt: entry.kind === "fill" ? entry.at : null,
      unitCost: entry.price + (entry.fee ?? 0) / entry.quantity,
      source: entry.source ?? "unavailable"
    });
  }
  return { open: [...bySymbol.values()].flat(), realized };
}

// A leading formula character would be executed by spreadsheet software, so text cells are neutralized.
function safeCell(value) {
  if (value === null || value === undefined) return "unavailable";
  if (typeof value === "number") return csvCell(Number(value.toFixed(8)));
  return csvCell(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value);
}

function toCsv(columns, rows) {
  return [Object.keys(columns).join(","), ...rows.map((row) => Object.values(columns).map((read) => safeCell(read(row))).join(","))].join("\r\n");
}

export function realizedCsv({ realized }) {
  return toCsv({
    symbol: (row) => row.symbol,
    quantity: (row) => row.quantity,
    acquiredAt: (row) => row.acquiredAt,
    soldAt: (row) => row.soldAt,
    heldDays: (row) => row.heldDays,
    proceedsUsd: (row) => row.proceeds,
    costBasisUsd: (row) => row.costBasis,
    gainUsd: (row) => row.gain,
    method: () => "FIFO",
    priceSource: (row) => row.source,
    simulated: () => "yes"
  }, realized);
}

export function openLotsCsv({ open }) {
  return toCsv({
    symbol: (lot) => lot.symbol,
    quantity: (lot) => lot.quantity,
    acquiredAt: (lot) => lot.acquiredAt,
    unitCostUsd: (lot) => lot.unitCost,
    costBasisUsd: (lot) => lot.unitCost * lot.quantity,
    method: () => "FIFO",
    priceSource: (lot) => lot.source,
    simulated: () => "yes"
  }, open);
}

export function journalCsv(journal) {
  return toCsv({
    at: (entry) => entry.at,
    kind: (entry) => entry.kind,
    symbol: (entry) => entry.symbol,
    side: (entry) => entry.side ?? "",
    type: (entry) => entry.type ?? "",
    quantity: (entry) => entry.quantity ?? "",
    priceUsd: (entry) => entry.price ?? "",
    feeUsd: (entry) => entry.fee ?? "",
    priceSource: (entry) => entry.source ?? "",
    detail: (entry) => entry.message ?? "",
    note: (entry) => entry.note,
    simulated: () => "yes"
  }, journal);
}
