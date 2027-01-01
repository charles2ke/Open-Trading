import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createAlert, dayChangePercent, evaluateAlerts, removeAlert } from "../src/core/paper/alerts.js";
import { createAccount } from "../src/core/paper/account.js";
import { illustrativeQuotes, liveQuoteFresh, marketSource, marketTime, priceSource } from "../src/core/paper/market.js";
import { placeOrder } from "../src/core/paper/orders.js";
import { changePlan, createPlan, evaluatePlans, nextRunAt } from "../src/core/paper/plans.js";
import { accountPerformance } from "../src/core/paper/performance.js";
import {
  addAccount, advanceDays, applyIllustrativeMarket, changeWorkspace, evaluateWorkspace, findAccount, loadWorkspace, marketContext, removeAccount, resetAccount,
  saveWorkspace, selectAccount, setCosts, setNote, WORKSPACE_KEY
} from "../src/core/paper/workspace.js";
import { STORAGE_KEY } from "../src/core/storage.js";
import { applyQuotes, getInstrument, instruments, marketInstruments, resetQuotes } from "../src/core/trading.js";

const NOW = Date.parse("2026-01-31T12:00:00.000Z");
const DAY = 86_400_000;
const ctx = { now: NOW, source: "illustrative" };
const settings = { name: " Growth ", startingCash: "5000", commission: "1", feePercent: "0", slippagePercent: "0" };

function memoryStorage(values = {}) {
  const map = new Map(Object.entries(values));
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
}

function setPrice(symbol, price, source = "illustrative", previousClose = price) {
  applyQuotes([{ symbol, price, previousClose, asOf: new Date(NOW).toISOString() }], source);
}

afterEach(resetQuotes);

test("the simulated market is reproducible and labelled illustrative", () => {
  assert.deepEqual(illustrativeQuotes(0, NOW), []);
  const quotes = illustrativeQuotes(5, NOW);
  assert.deepEqual(quotes, illustrativeQuotes(5, NOW));
  assert.equal(quotes[0].previousClose, illustrativeQuotes(4, NOW)[0].price);
  applyQuotes(quotes, "illustrative");
  assert.equal(marketSource(), "illustrative");
  assert.equal(priceSource(getInstrument("AAPL")), "illustrative");
  setPrice("AAPL", 1, "live");
  assert.equal(marketSource(), "live");
  assert.equal(marketTime(3, "live", NOW), NOW);
  assert.equal(marketTime(3, "illustrative", NOW), NOW + 3 * DAY);
});

test("live freshness requires a live instrument and valid recent timestamp", () => {
  assert.equal(liveQuoteFresh(undefined, NOW), false);
  assert.equal(liveQuoteFresh({ source: "illustrative", asOf: new Date(NOW).toISOString() }, NOW), false);
  assert.equal(liveQuoteFresh({ source: "live", asOf: "invalid" }, NOW), false);
  assert.equal(liveQuoteFresh({ source: "live", asOf: new Date(NOW).toISOString() }, NOW), true);
});

test("an entirely live market cannot be advanced or replaced with illustrative prices", () => {
  const quotes = instruments.map(({ symbol, price, previousClose }) => ({
    symbol, price, previousClose, asOf: new Date(NOW).toISOString()
  }));
  applyQuotes(quotes, "live");
  const before = marketInstruments();
  const workspace = loadWorkspace(memoryStorage(), NOW);
  applyIllustrativeMarket({ ...workspace, day: 1 }, NOW);
  assert.equal(marketInstruments(), before);
  const result = advanceDays(workspace, 1, NOW);
  assert.equal(result.workspace, workspace);
  assert.deepEqual(result.notices, []);
  assert.match(result.error, /only available with illustrative/);
  assert.equal(workspace.day, 0);
});

test("migrates an existing portfolio and keeps Main in its original key", () => {
  const portfolio = { cash: 900, positions: { AAPL: { quantity: 1, averagePrice: 100 } } };
  const storage = memoryStorage({ [STORAGE_KEY]: JSON.stringify(portfolio) });
  const workspace = loadWorkspace(storage, NOW);
  assert.equal(findAccount(workspace).startingValue, 1_000);
  assert.equal(findAccount(workspace).journal[0].kind, "adjustment");
  saveWorkspace(storage, workspace);
  assert.deepEqual(loadWorkspace(storage), workspace);
  storage.setItem(STORAGE_KEY, JSON.stringify({ ...portfolio, cash: 950 }));
  assert.equal(findAccount(loadWorkspace(storage)).netFlows, 50);
});

test("replaces unreadable workspace data with a fresh workspace", () => {
  const valid = loadWorkspace(memoryStorage(), NOW);
  const broken = [
    "{", "null", JSON.stringify({ ...valid, version: 2 }), JSON.stringify({ ...valid, day: -1 }), JSON.stringify({ ...valid, activeId: "gone" }),
    JSON.stringify({ ...valid, epoch: "invalid" }), JSON.stringify({ ...valid, accounts: [null] }),
    JSON.stringify({ ...valid, accounts: [{ ...valid.accounts[0], costs: undefined }] }), JSON.stringify({ ...valid, accounts: [] })
  ];
  for (const value of broken) assert.deepEqual(loadWorkspace(memoryStorage({ [WORKSPACE_KEY]: value }), NOW), valid);
});

test("creates, selects, resets, and removes portfolios", () => {
  let workspace = loadWorkspace(memoryStorage(), NOW);
  const apply = (change) => {
    const result = changeWorkspace(workspace, change);
    if (result.error) assert.equal(result.workspace, workspace);
    workspace = result.workspace;
    return result.error;
  };
  assert.match(apply((draft) => addAccount(draft, {}, ctx)), /Name/);
  assert.match(apply((draft) => addAccount(draft, { ...settings, startingCash: 1 }, ctx)), /Starting cash/);
  assert.equal(apply((draft) => addAccount(draft, settings, ctx)), "");
  assert.equal(findAccount(workspace).name, "Growth");
  assert.equal(apply((draft) => setCosts(draft, { ...settings, commission: 2 })), "");
  assert.equal(findAccount(workspace).costs.commission, 2);
  assert.match(apply((draft) => setCosts(draft, { ...settings, commission: -2 })), /Commission/);
  assert.match(apply((draft) => resetAccount(draft, { ...settings, feePercent: 50 }, ctx)), /fee/);
  assert.equal(apply((draft) => placeOrder(findAccount(draft), { symbol: "AAPL", side: "buy", quantity: 1 }, ctx)), "");
  assert.equal(apply((draft) => setNote(draft, "entry-1", " why ")), "");
  assert.equal(findAccount(workspace).journal[0].note, "why");
  assert.match(apply((draft) => setNote(draft, "entry-9", "")), /no longer exists/);
  const sequenceBeforeReset = findAccount(workspace).sequence;
  assert.equal(apply((draft) => resetAccount(draft, { ...settings, startingCash: 700 }, ctx)), "");
  assert.deepEqual([findAccount(workspace).portfolio.cash, findAccount(workspace).journal.length], [700, 0]);
  assert.equal(findAccount(workspace).sequence, sequenceBeforeReset);
  assert.equal(apply(removeAccount), "");
  assert.match(apply(removeAccount), /Main portfolio cannot be deleted/);
  assert.match(apply((draft) => selectAccount(draft, "account-1")), /no longer exists/);
  assert.equal(apply((draft) => selectAccount(draft, "main")), "");
  for (let index = 0; index < 9; index += 1) assert.equal(apply((draft) => addAccount(draft, settings, ctx)), "");
  assert.match(apply((draft) => addAccount(draft, settings, ctx)), /up to 10/);
});

test("alerts fire once, or once per crossing, and never on another source", () => {
  const workspace = loadWorkspace(memoryStorage(), NOW);
  const alert = (input) => createAlert(workspace, { symbol: "AAPL", metric: "price", direction: "above", threshold: "110", ...input });
  assert.match(alert({ symbol: "NOPE" }), /supported asset/);
  assert.match(alert({ metric: "volume" }), /price or percentage/);
  assert.match(alert({ direction: "sideways" }), /above or below/);
  assert.match(alert({ threshold: "" }), /valid alert level/);
  assert.match(alert({ threshold: "0" }), /valid alert level/);
  setPrice("AAPL", 100);
  assert.equal(alert({}), "");
  assert.equal(alert({ metric: "percent", direction: "below", threshold: "-5", repeat: "every" }), "");
  assert.deepEqual(evaluateAlerts(workspace, ctx), []);
  setPrice("AAPL", 120);
  assert.deepEqual(evaluateAlerts(workspace, ctx), ["Price alert: AAPL price above $110 (illustrative prices, no order placed)"]);
  assert.deepEqual(evaluateAlerts(workspace, ctx), []);
  setPrice("AAPL", 90, "illustrative", 100);
  assert.equal(dayChangePercent(getInstrument("AAPL")), -10);
  assert.equal(evaluateAlerts(workspace, ctx).length, 1);
  assert.equal(evaluateAlerts(workspace, ctx).length, 0);
  setPrice("AAPL", 100);
  evaluateAlerts(workspace, ctx);
  setPrice("AAPL", 90, "live", 100);
  assert.equal(evaluateAlerts(workspace, ctx).length, 0);
  setPrice("AAPL", 90, "illustrative", 100);
  assert.equal(evaluateAlerts(workspace, ctx).length, 1);
  assert.equal(workspace.alertHistory.length, 3);
  removeAlert(workspace, workspace.alerts[0].id);
  while (workspace.alerts.length < 50) alert({});
  assert.match(alert({}), /up to 50/);
});

test("recurring plans keep to the calendar and buy within the amount", () => {
  setPrice("AAPL", 100);
  const account = createAccount({ id: "a", name: "A", startingCash: 1_000, costs: { commission: 1, feePercent: 0, slippagePercent: 0 }, at: "2026-01-01" });
  const plan = (input) => createPlan(account, { symbol: "AAPL", amount: "301", frequency: "monthly", ...input }, ctx);
  assert.match(plan({ symbol: "NOPE" }), /supported asset/);
  assert.match(plan({ frequency: "hourly" }), /how often/);
  assert.match(plan({ amount: "0" }), /amount must be/);
  assert.match(plan({ startOn: "2026-01-30" }), /start date/);
  assert.match(plan({ amount: "50" }), /minimum quantity/);
  assert.equal(plan({ startOn: "2026-01-31" }), "");
  assert.deepEqual(evaluatePlans(account, ctx), ["Paper recurring buy filled: 3 AAPL"]);
  assert.equal(account.portfolio.cash, 699);
  assert.equal(new Date(nextRunAt(account.plans[0])).toISOString().slice(0, 10), "2026-02-28");
  assert.deepEqual(evaluatePlans(account, ctx), []);

  const id = account.plans[0].id;
  changePlan(account, id, "skip", ctx);
  assert.equal(new Date(nextRunAt(account.plans[0])).toISOString().slice(0, 10), "2026-03-31");
  changePlan(account, id, "toggle", ctx);
  const later = { ...ctx, now: Date.parse("2026-05-31T12:00:00.000Z") };
  assert.deepEqual(evaluatePlans(account, later), []);
  changePlan(account, id, "toggle", later);
  assert.equal(evaluatePlans(account, later).length, 1);
  assert.equal(account.journal.at(-1).kind, "fill");

  const gap = { ...ctx, now: Date.parse("2026-08-15T12:00:00.000Z") };
  assert.equal(evaluatePlans(account, gap).length, 1);
  assert.match(account.journal.at(-2).message, /1 earlier recurring date/);
  assert.match(evaluatePlans(account, { ...gap, now: gap.now + 60 * DAY })[0], /not made: This order exceeds/);
  setPrice("AAPL", 400);
  assert.match(evaluatePlans(account, { ...gap, now: gap.now + 90 * DAY })[0], /no longer buys the minimum/);
  assert.equal(changePlan(account, id, "remove", ctx), "");
  assert.match(changePlan(account, id, "skip", ctx), /no longer exists/);

  assert.equal(plan({ amount: "500", frequency: "weekly" }), "");
  assert.equal(plan({ amount: "500", frequency: "biweekly" }), "");
  const start = account.plans[0].startAt;
  account.plans.forEach((item) => { item.next = 1; });
  assert.deepEqual(account.plans.map((item) => nextRunAt(item) - start), [7 * DAY, 14 * DAY]);
});

test("recurring plans account for rounded costs and maximum quantity", () => {
  setPrice("ETH", 3612.85);
  const eth = createAccount({
    id: "eth", name: "ETH", startingCash: 100, costs: { commission: 0, feePercent: 0.1, slippagePercent: 0 }, at: "2026-01-31"
  });
  assert.equal(createPlan(eth, { symbol: "ETH", amount: 100, frequency: "weekly" }, ctx), "");
  assert.deepEqual(evaluatePlans(eth, ctx), ["Paper recurring buy filled: 0.0276513 ETH"]);
  assert.ok(eth.portfolio.cash >= 0);

  setPrice("HSBA", 13.76);
  const hsba = createAccount({
    id: "hsba", name: "HSBA", startingCash: 300_000, costs: { commission: 0, feePercent: 0, slippagePercent: 0 }, at: "2026-01-31"
  });
  assert.equal(createPlan(hsba, { symbol: "HSBA", amount: 200_000, frequency: "monthly" }, ctx), "");
  assert.deepEqual(evaluatePlans(hsba, ctx), ["Paper recurring buy filled: 10000 HSBA"]);
  hsba.costs.commission = 100;
  assert.match(createPlan(hsba, { symbol: "HSBA", amount: 1, frequency: "weekly" }, ctx), /minimum quantity/);
});

test("simulated days evaluate every portfolio deterministically and stop for live prices", () => {
  const start = () => {
    resetQuotes();
    const { workspace } = changeWorkspace(loadWorkspace(memoryStorage(), NOW), (draft) =>
      createPlan(findAccount(draft), { symbol: "BTC", amount: 100, frequency: "weekly" }, ctx));
    return workspace;
  };
  const first = advanceDays(start(), 30, NOW);
  assert.equal(first.error, "");
  assert.equal(first.notices.length, 5);
  assert.match(first.notices[0], /BTC \(Main\)$/);
  assert.equal(findAccount(first.workspace).equity.length, 30);
  assert.deepEqual(advanceDays(start(), 30, NOW), first);
  assert.match(advanceDays({ ...first.workspace, day: 3_650 }, 1, NOW).error, /last day/);

  resetQuotes();
  applyIllustrativeMarket(first.workspace, NOW);
  assert.equal(getInstrument("AAPL").price, illustrativeQuotes(30, NOW)[0].price);
  assert.equal(marketContext(first.workspace, NOW).now, NOW + 30 * DAY);
  setPrice("AAPL", 100, "live");
  applyIllustrativeMarket(first.workspace, NOW);
  assert.equal(getInstrument("AAPL").price, 100);
  assert.equal(advanceDays(first.workspace, 1).error, "");
  assert.equal(marketContext(first.workspace).source, "live");
  assert.deepEqual(evaluateWorkspace(first.workspace, NOW).notices, []);
  assert.equal(evaluateWorkspace(first.workspace).workspace.day, 30);
  resetQuotes();
  applyIllustrativeMarket(first.workspace);
  assert.equal(advanceDays(first.workspace, 1).workspace.day, 31);
});

test("illustrative-only valuations follow simulated time alongside unrelated live quotes", () => {
  const workspace = loadWorkspace(memoryStorage(), NOW);
  const main = findAccount(workspace);
  main.portfolio = { cash: 0, positions: { BTC: { quantity: 1, averagePrice: getInstrument("BTC").price } } };
  setPrice("AAPL", 100, "live");
  workspace.accounts.push(createAccount({
    id: "mixed", name: "Mixed", at: new Date(NOW).toISOString(),
    portfolio: {
      cash: 0,
      positions: {
        BTC: { quantity: 1, averagePrice: getInstrument("BTC").price },
        AAPL: { quantity: 1, averagePrice: 100 }
      }
    }
  }));

  const started = evaluateWorkspace(workspace, NOW).workspace;
  assert.equal(started.accounts[0].equity[0].source, "live");
  assert.equal(started.accounts[0].equity[0].clock, "illustrative");
  const advanced = advanceDays(started, 30, NOW).workspace;
  const equity = findAccount(advanced).equity;

  assert.equal(equity.length, 31);
  assert.equal(new Set(equity.map((point) => point.at.slice(0, 10))).size, 31);
  assert.equal(equity.at(-1).at, new Date(NOW + 30 * DAY).toISOString());
  assert.ok(equity.every((point) => point.clock === "illustrative"));

  const mixed = findAccount(advanced, "mixed");
  assert.equal(mixed.equity.length, 1);
  assert.equal(mixed.equityHistoryAvailable, false);
  assert.equal(accountPerformance(mixed).maxDrawdownPercent, null);
});

test("cash-only history shares the simulated clock before an illustrative buy", () => {
  const workspace = loadWorkspace(memoryStorage(), NOW);
  setPrice("AAPL", 100, "live");
  workspace.accounts.push(createAccount({
    id: "cash-only", name: "Cash only", startingCash: 10_000, at: new Date(NOW).toISOString()
  }));
  const started = evaluateWorkspace(workspace, NOW).workspace;
  const cashOnly = findAccount(started, "cash-only");

  assert.equal(cashOnly.equity[0].clock, "illustrative");
  assert.equal(cashOnly.equity[0].at, new Date(NOW).toISOString());
  assert.equal(placeOrder(cashOnly, { symbol: "BTC", side: "buy", quantity: 0.00001 }, marketContext(started, NOW)), "");
  const afterBuy = findAccount(evaluateWorkspace(started, NOW).workspace, "cash-only");

  assert.equal(afterBuy.equity.length, 1);
  assert.equal(afterBuy.equity[0].clock, "illustrative");
  assert.equal(afterBuy.equityHistoryAvailable, true);
  assert.notEqual(accountPerformance(afterBuy).maxDrawdownPercent, null);
});

test("reopening does not advance illustrative time with the wall clock", () => {
  const start = () => changeWorkspace(loadWorkspace(memoryStorage(), NOW), (draft) =>
    createPlan(findAccount(draft), { symbol: "BTC", amount: 100, frequency: "weekly" }, ctx)).workspace;
  const advanced = advanceDays(start(), 30, NOW).workspace;
  const later = NOW + 10 * DAY;
  const reopened = marketContext(advanced, later);
  assert.equal(reopened.illustrativeNow, NOW + 30 * DAY);
  assert.equal(reopened.liveNow, later);
  assert.equal(reopened.now, NOW + 30 * DAY);
  const legacy = { ...advanced };
  delete legacy.epoch;
  const storage = memoryStorage({ [WORKSPACE_KEY]: JSON.stringify(legacy) });
  assert.equal(loadWorkspace(storage, NOW).epoch, NOW);
  assert.equal(marketContext(legacy, NOW).illustrativeNow, NOW + 30 * DAY);
  applyIllustrativeMarket(legacy, NOW);
});

test("illustrative plans use simulated time even when another asset has live quotes", () => {
  const workspace = loadWorkspace(memoryStorage(), NOW);
  setPrice("AAPL", 100, "live");
  const later = marketContext(workspace, NOW + 8 * DAY);
  const account = findAccount(workspace);
  assert.equal(createPlan(account, { symbol: "BTC", amount: 100, frequency: "weekly" }, later), "");
  assert.equal(account.plans[0].startAt, Math.floor(NOW / DAY) * DAY);
  const first = evaluateWorkspace(workspace, NOW + 8 * DAY);
  assert.equal(first.notices.length, 1);
  assert.equal(evaluateWorkspace(first.workspace, NOW + 16 * DAY).notices.length, 0);
});
