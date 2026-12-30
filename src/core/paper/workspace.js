import { loadPortfolio, savePortfolio } from "../storage.js";
import { applyQuotes, getInstrument, isPortfolio } from "../trading.js";
import { costsProblem, createAccount, parseCosts, recordEquity, startingCashProblem, syncPortfolio } from "./account.js";
import { evaluateAlerts } from "./alerts.js";
import { illustrativeQuotes, marketSource, marketTime, MAX_SIMULATED_DAYS } from "./market.js";
import { evaluateOrders } from "./orders.js";
import { evaluatePlans } from "./plans.js";

export const WORKSPACE_KEY = "opentrading.paper.v1";
export const MAIN_ACCOUNT = "main";
const MAX_ACCOUNTS = 10;
const MAX_NOTE_LENGTH = 500;
const MAX_LIVE_QUOTE_AGE_MS = 120_000;

function createWorkspace(portfolio, at) {
  return {
    version: 1,
    day: 0,
    epoch: Date.parse(at),
    sequence: 0,
    activeId: MAIN_ACCOUNT,
    accounts: [createAccount({ id: MAIN_ACCOUNT, name: "Main", portfolio, at })],
    alerts: [],
    alertHistory: []
  };
}

function isAccount(value) {
  return typeof value?.id === "string" &&
    typeof value.name === "string" &&
    isPortfolio(value.portfolio) &&
    costsProblem(value.costs ?? {}) === "" &&
    [value.startingValue, value.netFlows, value.sequence].every(Number.isFinite) &&
    [value.orders, value.plans, value.journal, value.equity].every(Array.isArray);
}

function isWorkspace(value) {
  return value?.version === 1 &&
    Number.isInteger(value.day) && value.day >= 0 && value.day <= MAX_SIMULATED_DAYS &&
    (value.epoch === undefined || Number.isFinite(value.epoch)) &&
    Number.isInteger(value.sequence) &&
    [value.accounts, value.alerts, value.alertHistory].every(Array.isArray) &&
    value.accounts.every(isAccount) &&
    value.accounts.some((account) => account.id === MAIN_ACCOUNT) &&
    value.accounts.some((account) => account.id === value.activeId);
}

export function findAccount(workspace, id = workspace.activeId) {
  return workspace.accounts.find((account) => account.id === id);
}

function storedWorkspace(storage) {
  try {
    const value = JSON.parse(storage.getItem(WORKSPACE_KEY));
    return isWorkspace(value) ? value : null;
  } catch {
    return null;
  }
}

// The Main account's holdings stay in the original portfolio key, which banking and remote sync also use.
export function loadWorkspace(storage, now = Date.now()) {
  const at = new Date(now).toISOString();
  const portfolio = loadPortfolio(storage);
  const workspace = storedWorkspace(storage);
  if (!workspace) return createWorkspace(portfolio, at);
  if (!Number.isFinite(workspace.epoch)) workspace.epoch = now;
  syncPortfolio(findAccount(workspace, MAIN_ACCOUNT), portfolio, at);
  return workspace;
}

export function saveWorkspace(storage, workspace) {
  storage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
  savePortfolio(storage, findAccount(workspace, MAIN_ACCOUNT).portfolio);
}

export function marketContext(workspace, now = Date.now()) {
  const source = marketSource();
  const liveNow = now;
  const illustrativeNow = marketTime(workspace.day, "illustrative", workspace.epoch ?? now);
  return {
    source,
    now: source === "live" ? liveNow : illustrativeNow,
    liveNow,
    illustrativeNow
  };
}

export function applyIllustrativeMarket(workspace, now = Date.now()) {
  if (marketSource() === "illustrative") {
    applyQuotes(illustrativeQuotes(workspace.day, workspace.epoch ?? now), "illustrative");
  }
}

export function changeWorkspace(workspace, change) {
  const draft = structuredClone(workspace);
  const error = change(draft);
  return error ? { workspace, error } : { workspace: draft, error: "" };
}

export function evaluateWorkspace(workspace, now = Date.now()) {
  const draft = structuredClone(workspace);
  const ctx = marketContext(draft, now);
  const notices = evaluateAlerts(draft, ctx);
  for (const account of draft.accounts) {
    const orders = account.orders;
    const plans = account.plans;
    const fresh = (item) => {
      if (item.source !== "live") return true;
      const instrument = getInstrument(item.symbol);
      const age = now - Date.parse(instrument?.asOf);
      return instrument?.source === "live" && age >= 0 && age <= MAX_LIVE_QUOTE_AGE_MS;
    };
    // Expiration does not require a current price.
    account.orders = orders.filter((order) => fresh(order) || (order.expiresAt !== null && now > order.expiresAt));
    account.plans = plans.filter(fresh);
    const evaluatedOrderCount = account.orders.length;
    const filled = [...evaluateOrders(account, ctx), ...evaluatePlans(account, ctx)];
    account.orders = [...orders, ...account.orders.slice(evaluatedOrderCount)];
    account.plans = plans;
    notices.push(...filled.map((notice) => `${notice} (${account.name})`));
    recordEquity(account, ctx);
  }
  return { workspace: draft, notices };
}

export function advanceDays(workspace, days, now = Date.now()) {
  if (marketSource() === "live") return { workspace, notices: [], error: "Simulated days are only available with illustrative prices." };
  if (workspace.day + days > MAX_SIMULATED_DAYS) return { workspace, notices: [], error: "The simulated market has reached its last day." };
  let current = workspace;
  const notices = [];
  for (let step = 0; step < days; step += 1) {
    current = { ...current, day: current.day + 1 };
    applyIllustrativeMarket(current, now);
    const result = evaluateWorkspace(current, now);
    current = result.workspace;
    notices.push(...result.notices);
  }
  return { workspace: current, notices, error: "" };
}

function settingsProblem(startingCash, costs) {
  return startingCashProblem(startingCash) || costsProblem(costs);
}

export function addAccount(workspace, input, ctx) {
  const name = String(input.name ?? "").trim().slice(0, 40);
  if (!name) return "Name the portfolio.";
  if (workspace.accounts.length >= MAX_ACCOUNTS) return `You can keep up to ${MAX_ACCOUNTS} portfolios.`;
  const startingCash = Number(input.startingCash);
  const costs = parseCosts(input);
  const problem = settingsProblem(startingCash, costs);
  if (problem) return problem;
  workspace.sequence += 1;
  const id = `account-${workspace.sequence}`;
  workspace.accounts.push(createAccount({ id, name, startingCash, costs, at: new Date(ctx.now).toISOString() }));
  workspace.activeId = id;
  return "";
}

export function resetAccount(workspace, input, ctx) {
  const startingCash = Number(input.startingCash);
  const costs = parseCosts(input);
  const problem = settingsProblem(startingCash, costs);
  if (problem) return problem;
  const { id, name } = findAccount(workspace);
  const fresh = createAccount({ id, name, startingCash, costs, at: new Date(ctx.now).toISOString() });
  fresh.sequence = findAccount(workspace).sequence;
  workspace.accounts = workspace.accounts.map((account) => account.id === id ? fresh : account);
  return "";
}

export function removeAccount(workspace) {
  if (workspace.activeId === MAIN_ACCOUNT) return "The Main portfolio cannot be deleted. Reset it instead.";
  workspace.accounts = workspace.accounts.filter((account) => account.id !== workspace.activeId);
  workspace.activeId = MAIN_ACCOUNT;
  return "";
}

export function selectAccount(workspace, id) {
  if (!findAccount(workspace, id)) return "This portfolio no longer exists.";
  workspace.activeId = id;
  return "";
}

export function setCosts(workspace, input) {
  const costs = parseCosts(input);
  const problem = costsProblem(costs);
  if (!problem) findAccount(workspace).costs = costs;
  return problem;
}

export function setNote(workspace, id, note) {
  const entry = findAccount(workspace).journal.find((candidate) => candidate.id === id);
  if (!entry) return "This journal entry no longer exists.";
  entry.note = String(note).trim().slice(0, MAX_NOTE_LENGTH);
  return "";
}
