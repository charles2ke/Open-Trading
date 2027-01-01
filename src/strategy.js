import { addAccount, removeAccount, resetAccount, selectAccount, setCosts, setNote } from "./core/paper/workspace.js";
import { createAlert, dayChangePercent, describeAlert, removeAlert } from "./core/paper/alerts.js";
import { journalCsv, openLotsCsv, realizedCsv, taxLots } from "./core/paper/lots.js";
import { priceSource, SOURCE_LABELS } from "./core/paper/market.js";
import { cancelOrder, ORDER_TYPES, placeOrder, triggerPriceOf } from "./core/paper/orders.js";
import { accountPerformance } from "./core/paper/performance.js";
import { changePlan, createPlan, FREQUENCIES, nextRunAt } from "./core/paper/plans.js";
import { runBacktest } from "./core/research/backtest.js";
import { securities, securityBySymbol } from "./core/research/dataset.js";
import { getInstrument, marketInstruments } from "./core/trading.js";
import { initNavigation } from "./navigation.js";
import { createPaperSession, summarizeNotices } from "./paper-session.js";

const JOURNAL_ROWS = 100;
const MISSING = "Unavailable";
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const preciseCurrency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const quantityFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 });
function nativeMoney(value, currency = "USD") {
  const fractionDigits = currency === "JPY" ? 0 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits
  }).format(value);
}
const byId = (id) => document.getElementById(id);
let toastTimer;
let settingsAccountId = null;
let renderedAccountId = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function showToast(message) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 4000);
}

// A fill or alert raised by the change is more useful than the generic confirmation, so it keeps the toast.
async function announce(message, change) {
  byId("toast").classList.remove("visible");
  const error = await change();
  if (!error && !byId("toast").classList.contains("visible")) showToast(message());
  return error;
}

const money = (value) => value === null ? MISSING : (Math.abs(value) < 1 && value !== 0 ? preciseCurrency : currency).format(value);
const percent = (value) => value === null ? MISSING : `${value.toFixed(2)}%`;
const day = (value) => value === null ? MISSING : new Date(value).toISOString().slice(0, 10);

// Cells are escaped unless they are wrapped in { html }, which callers build from escaped parts.
function table(caption, headers, rows, empty) {
  if (rows.length === 0) return `<p class="empty-state">${escapeHtml(empty)}</p>`;
  const cell = (value) => `<td>${value?.html ?? escapeHtml(value)}</td>`;
  return `<table class="research-table"><caption>${escapeHtml(caption)}</caption>
    <thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map(cell).join("")}</tr>`).join("")}</tbody></table>`;
}

function actions(...buttons) {
  return {
    html: `<div class="row-actions">${buttons.map(([action, id, label, target]) =>
      `<button class="text-button" type="button" data-action="${action}" data-id="${escapeHtml(id)}" aria-label="${escapeHtml(`${label} ${target}`)}">${escapeHtml(label)}</button>`).join("")}</div>`
  };
}

const session = createPaperSession({
  onChange: render,
  onNotices: (notices) => showToast(summarizeNotices(notices))
});
const ready = session.start();

function waitingNote(item) {
  return priceSource(getInstrument(item.symbol)) === item.source ? "" : ` · waiting for ${SOURCE_LABELS[item.source].toLowerCase()}`;
}

function renderHeader() {
  const { accounts, activeId } = session.workspace();
  const account = session.account();
  const performance = accountPerformance(account);
  const { source, now, illustrativeNow } = session.context();
  const hasIllustrativePrices = marketInstruments().some((instrument) => priceSource(instrument) === "illustrative");
  byId("account-select").innerHTML = accounts.map(({ id, name }) =>
    `<option value="${escapeHtml(id)}"${id === activeId ? " selected" : ""}>${escapeHtml(name)}</option>`).join("");
  byId("market-source").textContent = source === "live"
    ? `Live quotes.${hasIllustrativePrices ? ` Other assets use illustrative prices · simulated day ${session.day()} (${day(illustrativeNow)}).` : ""}`
    : `Illustrative prices · simulated day ${session.day()} (${day(now)}). These prices are generated for practice.`;
  byId("simulation-controls").hidden = !hasIllustrativePrices;
  byId("strategy-value").textContent = money(performance.portfolioValue);
  byId("strategy-return").textContent = `${money(performance.netProfit)} net result (${percent(performance.returnPercent)})`;
  byId("strategy-return").className = performance.netProfit >= 0 ? "positive" : "negative";
  byId("strategy-cash").textContent = money(account.portfolio.cash);
  byId("strategy-costs").textContent = `Costs: ${money(account.costs.commission)} + ${account.costs.feePercent}% · slippage ${account.costs.slippagePercent}%`;
  byId("strategy-orders").textContent = String(account.orders.filter((order) => order.status === "open").length);
  byId("strategy-plans").textContent = `${account.plans.filter((plan) => plan.status === "active").length} active recurring investments`;
  fillSettings();
  return performance;
}

function orderPrice(order) {
  const price = money(triggerPriceOf(order));
  return order.type === "trailing-stop" ? `${price} (${order.trailPercent}% below high)` : price;
}

function orderStatus(order) {
  if (order.status === "open") return `Open until ${order.expiresAt === null ? "cancelled" : day(order.expiresAt)}${waitingNote(order)}`;
  if (order.status === "filled") return `Filled at ${money(order.fillPrice)}`;
  return `${order.status[0].toUpperCase()}${order.status.slice(1)}: ${order.reason}`;
}

function renderOrders() {
  const orders = [...session.account().orders].reverse().sort((left, right) => (right.status === "open") - (left.status === "open"));
  byId("order-list").innerHTML = table("Paper orders", ["Asset", "Order", "Quantity", "Price", "Status", ""], orders.map((order) => [
    order.symbol, `${ORDER_TYPES[order.type]} ${order.side}`, quantityFormat.format(order.quantity), orderPrice(order), orderStatus(order),
    order.status === "open" ? actions(["cancel-order", order.id, "Cancel", `${ORDER_TYPES[order.type]} order for ${order.symbol}`]) : ""
  ]), "No limit, stop, or take-profit orders yet.");
}

function renderPlans() {
  byId("plan-list").innerHTML = table("Recurring investments", ["Asset", "Amount", "Repeat", "Next date", "Status", ""], session.account().plans.map((plan) => [
    plan.symbol, money(plan.amount), FREQUENCIES[plan.frequency], day(nextRunAt(plan)),
    `${plan.status === "active" ? "Active" : "Paused"}${waitingNote(plan)}`,
    actions(
      ["toggle-plan", plan.id, plan.status === "active" ? "Pause" : "Resume", `${plan.symbol} plan`],
      ["skip-plan", plan.id, "Skip next", `${plan.symbol} plan`],
      ["remove-plan", plan.id, "Remove", `${plan.symbol} plan`]
    )
  ]), "No recurring investments yet.");
}

function renderAlerts() {
  const { alerts, alertHistory } = session.workspace();
  byId("alert-list").innerHTML = table("Alerts", ["Alert", "Now", "Notify", "Status", ""], alerts.map((alert) => {
    const instrument = getInstrument(alert.symbol);
    return [
      describeAlert(alert), alert.metric === "price" ? money(instrument.price) : percent(dayChangePercent(instrument)),
      alert.repeat === "once" ? "Once" : "Every crossing", `${alert.status === "active" ? "Active" : "Triggered"}${waitingNote(alert)}`,
      actions(["remove-alert", alert.id, "Remove", describeAlert(alert)])
    ];
  }), "No alerts yet.");
  byId("alert-history").innerHTML = alertHistory.length === 0 ? "" : table("Recently triggered", ["When", "Alert", "Price", "Prices used"],
    alertHistory.map((entry) => [day(entry.at), entry.message, money(entry.price), SOURCE_LABELS[entry.source]]));
}

function describeEntry(entry) {
  if (entry.kind === "event") return entry.message;
  const summary = `${entry.side === "buy" ? "Bought" : "Sold"} ${quantityFormat.format(entry.quantity)} at ${money(entry.price)}`;
  return entry.kind === "adjustment" ? `${summary} (changed outside the journal)` : `${summary} · ${entry.type} · fee ${money(entry.fee)}`;
}

function renderReview(performance) {
  const account = session.account();
  const { open, realized } = taxLots(account.journal);
  byId("performance").innerHTML = table("Performance", ["Measure", "Value"], [
    ["Net result", money(performance.netProfit)],
    ["Return on starting value", percent(performance.returnPercent)],
    ["Equal-weight stock basket over the same time", percent(performance.benchmarkReturnPercent)],
    ["Largest drawdown (daily values)", percent(performance.maxDrawdownPercent)],
    ["Winning sales", performance.closedTrades === 0 ? "No closed trades yet" : `${percent(performance.winRatePercent)} of ${performance.closedTrades}`],
    ["Average winning sale", money(performance.averageWin)],
    ["Average losing sale", money(performance.averageLoss)],
    ["Fees paid", money(performance.fees)]
  ]) + table("Result by asset", ["Asset", "Realized", "Unrealized", "Total"],
    performance.bySymbol.map((row) => [row.symbol, money(row.realized), money(row.unrealized), money(row.total)]), "No trades to attribute yet.");
  byId("performance-note").textContent = performance.mixedSources
    ? "This portfolio traded on both live and illustrative prices, so its results are not a meaningful measure and the basket comparison is unavailable. Reset it to start clean."
    : "The basket holds the stocks listed in OpenTrading in equal amounts. It is not a market index. Drawdown uses one value per day that OpenTrading was open.";
  byId("lots").innerHTML = table("Realized gains", ["Asset", "Quantity", "Bought", "Sold", "Days held", "Proceeds", "Cost", "Gain"], realized.map((row) => [
    row.symbol, quantityFormat.format(row.quantity), day(row.acquiredAt), day(row.soldAt), row.heldDays ?? MISSING, money(row.proceeds), money(row.costBasis), money(row.gain)
  ]), "No sales yet.") + table("Open tax lots", ["Asset", "Quantity", "Bought", "Unit cost", "Cost"], open.map((lot) => [
    lot.symbol, quantityFormat.format(lot.quantity), day(lot.acquiredAt), money(lot.unitCost), money(lot.unitCost * lot.quantity)
  ]), "No open lots.");
  const entries = account.journal.slice(-JOURNAL_ROWS).reverse();
  byId("journal").innerHTML = table(`Journal (latest ${JOURNAL_ROWS})`, ["When", "Asset", "What happened", "Prices used", "Your note"], entries.map((entry) => [
    day(entry.at), entry.symbol, describeEntry(entry), SOURCE_LABELS[entry.source] ?? "—",
    { html: `<input class="journal-note" data-note="${escapeHtml(entry.id)}" data-account="${escapeHtml(account.id)}" maxlength="500" value="${escapeHtml(entry.note)}" aria-label="${escapeHtml(`Note for ${entry.symbol} on ${day(entry.at)}`)}">` }
  ]), "Your paper trades will appear here.");
}

function renderAccounts() {
  byId("account-list").innerHTML = table("Portfolios", ["Name", "Value", "Net result", "Return", "Drawdown", "Winning sales"], session.workspace().accounts.map((account) => {
    const result = accountPerformance(account);
    return [account.name, money(result.portfolioValue), money(result.netProfit), percent(result.returnPercent), percent(result.maxDrawdownPercent),
      result.closedTrades === 0 ? "—" : percent(result.winRatePercent)];
  }));
  byId("delete-account").disabled = session.workspace().activeId === "main";
}

function render() {
  const activeAction = document.activeElement?.closest("[data-action]");
  const actionAccountId = activeAction ? renderedAccountId : null;
  const performance = renderHeader();
  renderOrders();
  renderPlans();
  renderAlerts();
  // Re-rendering would discard a journal note that is still being typed.
  const noteInput = document.activeElement?.matches("[data-note]") ? document.activeElement : null;
  if (!noteInput) renderReview(performance);
  else if (noteInput.dataset.account !== session.account().id) noteInput.dataset.stale = "true";
  renderAccounts();
  updateOrderForm();
  renderedAccountId = session.account().id;
  if (actionAccountId === session.account().id && activeAction) {
    const replacement = [...document.querySelectorAll("[data-action]")].find((button) =>
      button.dataset.action === activeAction.dataset.action && button.dataset.id === activeAction.dataset.id);
    replacement?.focus({ preventScroll: true });
  }
}

function fillSettings() {
  const account = session.account();
  if (settingsAccountId === account.id) return;
  settingsAccountId = account.id;
  const { costs, startingValue } = account;
  const { elements } = byId("settings-form");
  for (const [name, value] of Object.entries(costs)) elements[name].value = value;
  elements.startingCash.value = Number(Math.max(100, startingValue).toFixed(2));
}

function updateOrderForm() {
  const form = byId("order-form");
  const { symbol, type, side } = form.elements;
  form.querySelectorAll("[data-types]").forEach((label) => {
    label.hidden = !label.dataset.types.split(" ").includes(type.value) || ("buyOnly" in label.dataset && side.value !== "buy");
    label.querySelectorAll("input, select, textarea").forEach((control) => { control.disabled = label.hidden; });
  });
  const instrument = getInstrument(symbol.value);
  const held = session.account().portfolio.positions[symbol.value]?.quantity ?? 0;
  byId("order-hint").textContent = `${instrument.symbol} is ${money(instrument.price)} (${SOURCE_LABELS[priceSource(instrument)].toLowerCase()}). You hold ${quantityFormat.format(held)}.`;
}

function updateBacktestForm() {
  const form = byId("backtest-form");
  const currency = securityBySymbol(form.elements.symbol.value)?.currency ?? "USD";
  byId("backtest-starting-cash-label").textContent = `Starting cash (${currency})`;
  byId("backtest-commission-label").textContent = `Commission per order (${currency})`;
  form.querySelectorAll("[data-rule]").forEach((label) => {
    label.hidden = label.dataset.rule !== form.elements.rule.value;
    // Hidden fields must not block submission with a browser validation message nobody can see.
    label.querySelector("input").disabled = label.hidden;
  });
}

function visibleValues(form) {
  return Object.fromEntries([...new FormData(form)].filter(([name]) => !form.elements[name].closest("label").hidden));
}

async function submitChange(values, accountId, errorId, message, change) {
  await ready;
  const error = await announce(() => message, () => session.update((draft, ctx, account) =>
    accountId !== null && account.id !== accountId
      ? "The active portfolio changed. Try again."
      : change(draft, ctx, account, values)));
  byId(errorId).textContent = error;
  return !error;
}

function onSubmit(id, handler) {
  let inFlight = false;
  byId(id).addEventListener("submit", async (event) => {
    event.preventDefault();
    if (inFlight) return;
    const form = event.currentTarget;
    const values = visibleValues(form);
    const account = session.account();
    const buttons = [...form.querySelectorAll('button[type="submit"], input[type="submit"]')].filter((button) => !button.disabled);
    inFlight = true;
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await handler(form, event.submitter, values, account);
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
      inFlight = false;
    }
  });
}

function confirmAction(title, detail, label) {
  const dialog = byId("confirm-dialog");
  byId("confirm-title").textContent = title;
  byId("confirm-detail").textContent = detail;
  byId("confirm-accept").textContent = label;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true }));
}

function download(name, rows, content) {
  if (rows.length === 0) return showToast("There is nothing to download yet.");
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `opentrading-paper-${name}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast(`Downloaded ${rows.length} row${rows.length === 1 ? "" : "s"}`);
}

function renderBacktest(result) {
  byId("backtest-error").textContent = result.available ? "" : result.reason;
  if (!result.available) {
    byId("backtest-result").innerHTML = "";
    return;
  }
  const { assumptions, period, source } = result;
  const currency = result.currency ?? assumptions.currency ?? "USD";
  const native = (value) => nativeMoney(value, currency);
  byId("backtest-result").innerHTML = `
    ${table(`${result.symbol}: ${result.rule}`, ["Measure", "Value"], [
      ["Net profit", native(result.netProfit)],
      ["Return", percent(result.returnPercent)],
      ["Buy and hold over the same period", percent(result.buyAndHoldReturnPercent)],
      ["Largest drawdown", percent(result.maxDrawdownPercent)],
      ["Winning trades", result.winRatePercent === null ? MISSING : `${percent(result.winRatePercent)} of ${result.closedTrades}`],
      ["Average profit per closed trade", native(result.averageProfit)],
      ["Fees paid", native(result.fees)]
    ])}
    ${table("Data and assumptions", ["Item", "Detail"], [
      ["Data source", `${source.provider} (${source.source}), as of ${day(source.asOf)}`],
      ["Period", `${period.start} to ${period.end}, ${period.bars} trading days`],
      ["Starting cash", native(assumptions.startingCash)],
      ["Costs", `${native(assumptions.commission)} per order, ${assumptions.feePercent}% fee, ${assumptions.slippagePercent}% slippage`],
      ["Missing", result.missing.join(", ")]
    ])}
    <ul class="research-narrative">${result.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
    <h3>Trade by trade</h3>
    <div class="table-wrap">${table("Trades", ["Bought", "Price", "Sold", "Price", "Shares", "Fees", "Profit", "Return"], result.trades.map((trade) => [
      trade.entryDate, native(trade.entryPrice), trade.open ? "Still open" : trade.exitDate, native(trade.exitPrice), trade.quantity,
      native(trade.fees), native(trade.profit), percent(trade.returnPercent)
    ]), "This rule made no trades in this period.")}</div>`;
}

const rowActions = {
  "cancel-order": ["Order cancelled", (id) => (draft, ctx, account) => cancelOrder(account, id, ctx)],
  "toggle-plan": ["Recurring investment updated", (id) => (draft, ctx, account) => changePlan(account, id, "toggle", ctx)],
  "skip-plan": ["Next date skipped", (id) => (draft, ctx, account) => changePlan(account, id, "skip", ctx)],
  "remove-plan": ["Recurring investment removed", (id) => (draft, ctx, account) => changePlan(account, id, "remove", ctx)],
  "remove-alert": ["Alert removed", (id) => (draft) => removeAlert(draft, id)]
};

document.querySelectorAll("[data-symbols]").forEach((select) => {
  select.innerHTML = marketInstruments().map(({ symbol, name }) => `<option value="${symbol}">${symbol} · ${escapeHtml(name)}</option>`).join("");
});
document.querySelector("[data-securities]").innerHTML = securities.map(({ symbol, name }) => `<option value="${escapeHtml(symbol)}">${escapeHtml(symbol)} · ${escapeHtml(name)}</option>`).join("");

document.querySelector("[role='tablist']").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]");
  if (!tab) return;
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.classList.toggle("active", button === tab);
    button.setAttribute("aria-selected", String(button === tab));
  });
  document.querySelectorAll("[data-panel]").forEach((panel) => { panel.hidden = panel.dataset.panel !== tab.dataset.tab; });
});

document.querySelector(".content").addEventListener("click", async (event) => {
  const { action, id, advance, export: exportName } = event.target.dataset;
  if (action) {
    const accountId = renderedAccountId;
    await ready;
    const [message, makeChange] = rowActions[action];
    const change = (id) => (draft, ctx, account) => action === "remove-alert" || account.id === accountId
      ? makeChange(id)(draft, ctx, account)
      : "The active portfolio changed. Try again.";
    showToast(await session.update(change(id)) || message);
  } else if (advance) {
    await ready;
    const error = await announce(() => `Moved to simulated day ${session.day()}`, () => session.advance(Number(advance)));
    if (error) showToast(error);
  } else if (exportName) {
    const { journal } = session.account();
    const lots = taxLots(journal);
    if (exportName === "realized") download("realized-gains", lots.realized, realizedCsv(lots));
    else if (exportName === "open") download("open-lots", lots.open, openLotsCsv(lots));
    else download("journal", journal, journalCsv(journal));
  }
});

byId("journal").addEventListener("change", async (event) => {
  const { note } = event.target.dataset;
  if (note) {
    if (event.target.dataset.stale === "true" || event.target.dataset.account !== session.account().id) {
      showToast("Active portfolio changed; note not saved");
      return;
    }
    const accountId = event.target.dataset.account;
    showToast(await session.update((draft, ctx, account) => account.id === accountId
      ? setNote(draft, note, event.target.value)
      : "Active portfolio changed; note not saved") || "Note saved");
  }
});

byId("account-select").addEventListener("change", async (event) => {
  const { value } = event.target;
  showToast(await session.update((draft) => selectAccount(draft, value)) || `Using ${session.account().name}`);
  fillSettings();
});

byId("order-form").addEventListener("input", updateOrderForm);
onSubmit("order-form", (form, submitter, values, account) => submitChange(values, account.id, "order-error", "Paper order placed", (draft, ctx, account, values) =>
  placeOrder(account, { side: "sell", ...values }, ctx)));
onSubmit("plan-form", (form, submitter, values, account) => submitChange(values, account.id, "plan-error", "Recurring investment created", (draft, ctx, account, values) => createPlan(account, values, ctx)));
onSubmit("alert-form", (form, submitter, values) => submitChange(values, null, "alert-error", "Alert created", (draft, ctx, account, values) => createAlert(draft, values)));
onSubmit("account-form", async (form, submitter, values) => {
  if (await submitChange(values, null, "account-error", "Portfolio created", (draft, ctx, account, values) => addAccount(draft, values, ctx))) {
    form.reset();
    fillSettings();
  }
});
onSubmit("settings-form", async (form, submitter, values, account) => {
  if (submitter?.value !== "reset") {
    await submitChange(values, account.id, "settings-error", "Costs saved", (draft, ctx, account, values) => setCosts(draft, values));
    return;
  }
  const { id, name } = account;
  if (!await confirmAction(`Reset ${name}?`, "Its positions, orders, recurring investments, and journal will be erased. This cannot be undone.", "Reset portfolio")) return;
  await submitChange(values, id, "settings-error", "Portfolio reset", (draft, ctx, account, values) => resetAccount(draft, values, ctx));
});
byId("delete-account").addEventListener("click", async () => {
  const { id, name } = session.account();
  if (!await confirmAction(`Delete ${name}?`, "This portfolio and its journal will be erased. This cannot be undone.", "Delete portfolio")) return;
  showToast(await session.update((draft, ctx, account) => account.id === id ? removeAccount(draft) : "The active portfolio changed. Try again.") || "Portfolio deleted");
  fillSettings();
});

byId("backtest-form").addEventListener("input", updateBacktestForm);
onSubmit("backtest-form", (form, submitter, values) => {
  const { symbol, rule, ...numbers } = values;
  renderBacktest(runBacktest(symbol, { rule, ...Object.fromEntries(Object.entries(numbers).map(([name, value]) => [name, Number(value)])) }));
});

function updateNotificationButton() {
  byId("enable-notifications").hidden = !("Notification" in window) || Notification.permission !== "default";
}

byId("enable-notifications").addEventListener("click", async () => {
  const permission = await Notification.requestPermission();
  updateNotificationButton();
  showToast(permission === "granted" ? "Device notifications are on while OpenTrading is open" : "Device notifications stay off");
});

initNavigation();
render();
fillSettings();
updateBacktestForm();
updateNotificationButton();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./service-worker.js"));
}
