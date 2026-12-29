import {
  advanceDays, applyIllustrativeMarket, changeWorkspace, evaluateWorkspace, findAccount, loadWorkspace, MAIN_ACCOUNT, marketContext, saveWorkspace, WORKSPACE_KEY
} from "./core/paper/workspace.js";
import { loadRemotePortfolio, savePortfolio, saveRemotePortfolio, STORAGE_KEY } from "./core/storage.js";
import { applyQuotes } from "./core/trading.js";

const REFRESH_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

export function summarizeNotices(notices) {
  return notices.length > 1 ? `${notices[0]} (+${notices.length - 1} more on the Strategy page)` : notices[0];
}

async function notifyDevice(notices) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const options = { body: summarizeNotices(notices), icon: "./assets/icon.svg", tag: "opentrading-paper" };
  // Android only allows notifications through the service worker.
  const registration = await navigator.serviceWorker?.getRegistration();
  if (registration) await registration.showNotification("OpenTrading paper trading", options);
  else new Notification("OpenTrading paper trading", options);
}

function timedFetch(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

// Shared by the dashboard and the Strategy page. Every change starts from storage so open tabs do not overwrite each other.
export function createPaperSession({ onChange, onNotices, onQuotes = () => {}, onRemoteLoad = () => {} }) {
  let workspace = loadWorkspace(localStorage);
  let started = false;
  applyIllustrativeMarket(workspace);

  function reload() {
    workspace = loadWorkspace(localStorage);
    applyIllustrativeMarket(workspace);
  }

  function commit(next, notices) {
    const previous = JSON.stringify(findAccount(workspace, MAIN_ACCOUNT).portfolio);
    const main = findAccount(next, MAIN_ACCOUNT).portfolio;
    saveWorkspace(localStorage, next);
    workspace = next;
    if (JSON.stringify(main) !== previous) saveRemotePortfolio(localStorage, main, fetch).catch(() => {});
    onChange();
    if (notices.length === 0) return;
    onNotices(notices);
    notifyDevice(notices).catch(() => {});
  }

  function evaluate() {
    reload();
    const result = evaluateWorkspace(workspace);
    commit(result.workspace, result.notices);
  }

  async function refreshQuotes() {
    try {
      const response = await timedFetch("./api/quotes", { credentials: "same-origin" });
      if (!response.ok) return;
      const { quotes } = await response.json();
      if (!Array.isArray(quotes) || quotes.length === 0) return;
      applyQuotes(quotes);
      onQuotes(quotes);
      onChange();
    } catch {
      // Keep the current prices when live market data is unavailable.
    }
  }

  async function loadRemote() {
    try {
      const portfolio = await loadRemotePortfolio(localStorage, timedFetch);
      if (!portfolio) return;
      savePortfolio(localStorage, portfolio);
      reload();
      onChange();
      onRemoteLoad();
    } catch {
      // The local portfolio stays in use when the server cannot be reached.
    }
  }

  window.addEventListener("storage", ({ key }) => {
    if (key !== WORKSPACE_KEY && key !== STORAGE_KEY) return;
    reload();
    onChange();
  });

  return {
    workspace: () => workspace,
    account: () => findAccount(workspace),
    context: () => marketContext(workspace),
    day: () => workspace.day,
    update(change) {
      reload();
      const result = changeWorkspace(workspace, (draft) => change(draft, marketContext(draft), findAccount(draft)));
      if (result.error) return result.error;
      const evaluated = started ? evaluateWorkspace(result.workspace) : { workspace: result.workspace, notices: [] };
      commit(evaluated.workspace, evaluated.notices);
      return "";
    },
    advance(days) {
      reload();
      const result = advanceDays(workspace, days);
      if (!result.error) commit(result.workspace, result.notices);
      return result.error;
    },
    // Orders are first checked once prices and the saved portfolio have settled, so nothing fills on a stale balance.
    async start() {
      await Promise.all([refreshQuotes(), loadRemote()]);
      started = true;
      evaluate();
      window.setInterval(() => refreshQuotes().then(evaluate), REFRESH_MS);
    }
  };
}
