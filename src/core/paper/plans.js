import { ASSET_CLASSES, getInstrument } from "../trading.js";
import { addEvent, fillOrder, fillTerms, nextId } from "./account.js";
import { DAY_MS, liveQuoteFresh, priceSource, sourceTime } from "./market.js";

export const FREQUENCIES = Object.freeze({ weekly: "Weekly", biweekly: "Every two weeks", monthly: "Monthly" });

function startOfDay(time) {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

export function occurrence(plan, index) {
  const start = new Date(plan.startAt);
  if (plan.frequency !== "monthly") return plan.startAt + index * (plan.frequency === "weekly" ? 7 : 14) * DAY_MS;
  const month = start.getUTCMonth() + index;
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), month + 1, 0)).getUTCDate();
  return Date.UTC(start.getUTCFullYear(), month, Math.min(start.getUTCDate(), lastDay));
}

export function nextRunAt(plan) {
  return occurrence(plan, plan.next);
}

function affordableQuantity(costs, instrument, amount) {
  const rules = ASSET_CLASSES[instrument.assetClass];
  const scale = 10 ** rules.decimals;
  const maxUnits = Math.floor(rules.maxQuantity * scale);
  let low = 0;
  let high = maxUnits;
  while (low <= high) {
    const units = Math.floor((low + high) / 2);
    const quantity = units / scale;
    const terms = fillTerms(costs, { side: "buy", quantity, type: "recurring" }, instrument.price);
    const total = terms.price * quantity + terms.fee;
    if (total <= amount) low = units + 1;
    else high = units - 1;
  }
  return high >= 0 ? high / scale : 0;
}

export function createPlan(account, input, ctx) {
  const instrument = getInstrument(input.symbol);
  if (!instrument) return "Select a supported asset.";
  if (!Object.hasOwn(FREQUENCIES, input.frequency)) return "Choose how often to invest.";
  const amount = Number(input.amount);
  if (!(amount >= 1 && amount <= 1_000_000)) return "The amount must be between $1 and $1,000,000.";
  const today = startOfDay(sourceTime(ctx, priceSource(instrument)));
  const startAt = input.startOn ? Date.parse(`${input.startOn}T00:00:00.000Z`) : today;
  if (!(startAt >= today)) return "Choose a start date that is not in the past.";
  if (affordableQuantity(account.costs, instrument, amount) === 0) {
    return `This amount does not buy the minimum quantity of ${instrument.symbol} at the current price.`;
  }
  account.plans.push({
    id: nextId(account, "plan"), symbol: instrument.symbol, amount, frequency: input.frequency, startAt, next: 0, status: "active", source: priceSource(instrument)
  });
  return "";
}

export function changePlan(account, id, action, ctx) {
  const plan = account.plans.find((candidate) => candidate.id === id);
  if (!plan) return "This recurring investment no longer exists.";
  ctx = { ...ctx, now: sourceTime(ctx, plan.source) };
  if (action === "remove") {
    account.plans = account.plans.filter((candidate) => candidate !== plan);
    addEvent(account, ctx, plan.symbol, "Recurring investment removed.");
  } else if (action === "skip") {
    plan.next += 1;
    addEvent(account, ctx, plan.symbol, "Next recurring investment skipped.");
  } else if (plan.status === "active") {
    plan.status = "paused";
    addEvent(account, ctx, plan.symbol, "Recurring investment paused.");
  } else {
    // Dates that passed while paused are dropped rather than bought late.
    while (nextRunAt(plan) < startOfDay(ctx.now)) plan.next += 1;
    plan.status = "active";
    addEvent(account, ctx, plan.symbol, "Recurring investment resumed.");
  }
  return "";
}

function buyForPlan(account, plan, instrument, ctx) {
  const quantity = affordableQuantity(account.costs, instrument, plan.amount);
  const error = quantity === 0
    ? "The amount no longer buys the minimum quantity."
    : fillOrder(account, { symbol: plan.symbol, side: "buy", quantity, type: "recurring" }, ctx).error;
  if (!error) return `Paper recurring buy filled: ${quantity} ${plan.symbol}`;
  addEvent(account, ctx, plan.symbol, `Recurring investment not made: ${error}`, "failure");
  return `Paper recurring buy of ${plan.symbol} was not made: ${error}`;
}

// After a gap only the latest due date is bought, at the current price: past prices are not available to backfill.
export function evaluatePlans(account, ctx) {
  const notices = [];
  for (const plan of account.plans) {
    const instrument = getInstrument(plan.symbol);
    const planCtx = { ...ctx, now: sourceTime(ctx, plan.source) };
    if (plan.status !== "active" || priceSource(instrument) !== plan.source ||
      (plan.source === "live" && !liveQuoteFresh(instrument, ctx.liveNow ?? ctx.now)) ||
      nextRunAt(plan) > planCtx.now) continue;
    let missed = 0;
    while (occurrence(plan, plan.next + missed + 1) <= planCtx.now) missed += 1;
    if (missed > 0) addEvent(account, planCtx, plan.symbol, `${missed} earlier recurring date(s) missed and not backfilled.`);
    plan.next += missed + 1;
    notices.push(buyForPlan(account, plan, instrument, planCtx));
  }
  return notices;
}
