import {
  advanceDays, applyIllustrativeMarket, changeWorkspace, evaluateWorkspace, findAccount, loadWorkspace, MAIN_ACCOUNT, marketContext, saveWorkspace, WORKSPACE_KEY
} from "./core/paper/workspace.js";
import { illustrativeQuotes } from "./core/paper/market.js";
import { mergeQuotes } from "./core/quotes.js";
import { loadRemotePortfolio, savePortfolio, saveRemotePortfolio, STORAGE_KEY } from "./core/storage.js";
import { applyQuotes, instruments } from "./core/trading.js";

const REFRESH_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const QUOTE_TIMEOUT_MS = 15_000;
const SESSION_LOCK = "opentrading.paper.session";
export const PENDING_REMOTE_KEY = "opentrading.pending-portfolio.v1";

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

function timedFetch(url, options, timeout = REQUEST_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
}

// Shared by the dashboard and the Strategy page. Every change starts from storage so open tabs do not overwrite each other.
export function createPaperSession({ onChange, onNotices, onQuotes = () => {}, onRemoteLoad = () => {} }) {
  let workspace = loadWorkspace(localStorage);
  let started = false;
  let transactionQueue = Promise.resolve();
  let remoteFlush = Promise.resolve(true);
  let remoteFlushInFlight = false;
  applyIllustrativeMarket(workspace);

  function serialized(operation) {
    transactionQueue = transactionQueue.catch(() => {}).then(() => {
      if (navigator?.locks?.request) {
        return navigator.locks.request(SESSION_LOCK, { mode: "exclusive" }, operation);
      }
      return operation();
    });
    return transactionQueue;
  }

  function pendingRemote() {
    try {
      return JSON.parse(localStorage.getItem(PENDING_REMOTE_KEY));
    } catch {
      return null;
    }
  }

  function clearPendingRemote(portfolio) {
    const current = pendingRemote();
    if (current && JSON.stringify(current) === JSON.stringify(portfolio)) {
      localStorage.removeItem(PENDING_REMOTE_KEY);
    }
  }

  async function flushPendingRemote() {
    if (remoteFlushInFlight) return remoteFlush;
    remoteFlushInFlight = true;
    remoteFlush = remoteFlush.catch(() => false).then(async () => {
      const portfolio = pendingRemote();
      if (!portfolio) {
        remoteFlushInFlight = false;
        return true;
      }
      try {
        const saved = await saveRemotePortfolio(localStorage, portfolio, timedFetch);
        if (saved) clearPendingRemote(portfolio);
        remoteFlushInFlight = false;
        return saved;
      } catch {
        remoteFlushInFlight = false;
        return false;
      }
    });
    return remoteFlush;
  }

  function reload() {
    workspace = loadWorkspace(localStorage);
    applyIllustrativeMarket(workspace);
  }

  async function commit(next, notices, flushRemote = true) {
    const previous = JSON.stringify(findAccount(workspace, MAIN_ACCOUNT).portfolio);
    const main = findAccount(next, MAIN_ACCOUNT).portfolio;
    saveWorkspace(localStorage, next);
    workspace = next;
    onChange();
    if (JSON.stringify(main) !== previous) {
      localStorage.setItem(PENDING_REMOTE_KEY, JSON.stringify(main));
    }
    if (flushRemote) await flushPendingRemote();
    if (notices.length === 0) return;
    onNotices(notices);
    notifyDevice(notices).catch(() => {});
  }

  function evaluate() {
    return serialized(async () => {
      reload();
      const result = evaluateWorkspace(workspace);
      await commit(result.workspace, result.notices);
    });
  }

  async function refreshQuotes() {
    try {
      const response = await timedFetch("./api/quotes", { credentials: "same-origin" }, QUOTE_TIMEOUT_MS);
      if (!response.ok) return;
      const { quotes } = await response.json();
      if (!Array.isArray(quotes) || quotes.length === 0) return;
      const baseline = mergeQuotes(instruments, illustrativeQuotes(workspace.day, workspace.epoch ?? Date.now()), "illustrative");
      applyQuotes(quotes, "live", baseline);
      onQuotes(quotes);
      onChange();
    } catch {
      // Keep the current prices when live market data is unavailable.
    }
  }

  async function loadRemote() {
    return serialized(async () => {
      try {
        if (!await flushPendingRemote() && pendingRemote()) return;
        const portfolio = await loadRemotePortfolio(localStorage, timedFetch);
        if (!portfolio) return;
        savePortfolio(localStorage, portfolio);
        reload();
        onChange();
        onRemoteLoad();
      } catch {
        // The local portfolio stays in use when the server cannot be reached.
      }
    });
  }

  window.addEventListener("storage", ({ key }) => {
    if (key !== WORKSPACE_KEY && key !== STORAGE_KEY) return;
    serialized(() => {
      reload();
      onChange();
    }).catch(() => {});
  });

  return {
    workspace: () => workspace,
    account: () => findAccount(workspace),
    context: () => marketContext(workspace),
    day: () => workspace.day,
    update(change) {
      return serialized(async () => {
        reload();
        const result = changeWorkspace(workspace, (draft) => change(draft, marketContext(draft), findAccount(draft)));
        if (result.error) return result.error;
        const evaluated = started ? evaluateWorkspace(result.workspace) : { workspace: result.workspace, notices: [] };
        await commit(evaluated.workspace, evaluated.notices);
        return "";
      });
    },
    advance(days) {
      return serialized(async () => {
        reload();
        const result = advanceDays(workspace, days);
        if (!result.error) await commit(result.workspace, result.notices);
        return result.error;
      });
    },
    // Orders are first checked once prices and the saved portfolio have settled, so nothing fills on a stale balance.
    async start() {
      await Promise.all([refreshQuotes(), loadRemote()]);
      await serialized(async () => {
        started = true;
        reload();
        const result = evaluateWorkspace(workspace);
        await commit(result.workspace, result.notices, false);
      });
      window.setInterval(() => refreshQuotes().then(() => evaluate()), REFRESH_MS);
    },
    idle() {
      return transactionQueue;
    }
  };
}
