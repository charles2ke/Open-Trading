import { getInstrument } from "../trading.js";
import { nextId } from "./account.js";
import { priceSource, sourceTime, SOURCE_LABELS } from "./market.js";

const MAX_ALERTS = 50;
const MAX_HISTORY = 50;

export function dayChangePercent(instrument) {
  return ((instrument.price - instrument.previousClose) / instrument.previousClose) * 100;
}

export function describeAlert({ symbol, metric, direction, threshold }) {
  return metric === "price"
    ? `${symbol} price ${direction} $${threshold}`
    : `${symbol} day change ${direction} ${threshold}%`;
}

export function createAlert(workspace, input) {
  const instrument = getInstrument(input.symbol);
  if (!instrument) return "Select a supported asset.";
  if (!["price", "percent"].includes(input.metric)) return "Choose a price or percentage alert.";
  if (!["above", "below"].includes(input.direction)) return "Choose above or below.";
  const threshold = input.threshold === "" ? Number.NaN : Number(input.threshold);
  if (!Number.isFinite(threshold) || (input.metric === "price" && threshold <= 0)) return "Enter a valid alert level.";
  if (workspace.alerts.length >= MAX_ALERTS) return `You can keep up to ${MAX_ALERTS} alerts.`;
  workspace.alerts.push({
    id: nextId(workspace, "alert"),
    symbol: instrument.symbol,
    metric: input.metric,
    direction: input.direction,
    threshold,
    repeat: input.repeat === "every" ? "every" : "once",
    source: priceSource(instrument),
    status: "active",
    armed: true
  });
  return "";
}

export function removeAlert(workspace, id) {
  workspace.alerts = workspace.alerts.filter((alert) => alert.id !== id);
  return "";
}

// "every" alerts fire once per crossing: they re-arm only after the condition stops being true.
export function evaluateAlerts(workspace, ctx) {
  const notices = [];
  for (const alert of workspace.alerts) {
    const instrument = getInstrument(alert.symbol);
    if (alert.status !== "active" || priceSource(instrument) !== alert.source) continue;
    const value = alert.metric === "price" ? instrument.price : dayChangePercent(instrument);
    const met = alert.direction === "above" ? value >= alert.threshold : value <= alert.threshold;
    if (met && alert.armed) {
      const message = describeAlert(alert);
      notices.push(`Price alert: ${message} (${SOURCE_LABELS[alert.source].toLowerCase()}, no order placed)`);
      workspace.alertHistory.unshift({ at: new Date(sourceTime(ctx, alert.source)).toISOString(), message, price: instrument.price, source: alert.source });
      if (alert.repeat === "once") alert.status = "triggered";
    }
    alert.armed = !met;
  }
  workspace.alertHistory = workspace.alertHistory.slice(0, MAX_HISTORY);
  return notices;
}
