const byId = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function formatMoney(value, currency, decimals = 2) {
  const amount = Number(value) || 0;
  const formatted = decimals === 4 ? amount.toFixed(4).replace(/0{1,2}$/, "") : amount.toFixed(2);
  return currency ? `${currency} ${formatted}` : formatted;
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Trading 212 is unavailable right now.");
  return result;
}

function initOrderDialog(orders, currency, showToast, reload) {
  const openButton = byId("open-broker-order");
  const dialog = byId("broker-order-dialog");
  const form = byId("broker-order-form");
  const error = byId("broker-order-error");
  let confirmationToken = "";
  let placing = false;

  function setPlacing(pending) {
    placing = pending;
    openButton.disabled = pending;
    form.querySelector('[value="cancel"]').disabled = pending;
    byId("broker-order-edit").disabled = pending;
    byId("broker-order-confirm").disabled = pending;
  }

  function setReviewing(reviewing) {
    byId("broker-order-fields").disabled = reviewing;
    byId("broker-order-review").hidden = !reviewing;
    byId("broker-order-review-button").hidden = reviewing;
    byId("broker-order-confirm-actions").hidden = !reviewing;
    if (!reviewing) confirmationToken = "";
  }

  openButton.hidden = !orders?.enabled;
  if (!orders?.enabled || openButton.dataset.ready) return;
  openButton.dataset.ready = "true";
  byId("broker-order-limit").textContent = `Limit orders only, valid for the trading day, up to ${formatMoney(orders.maxOrderValue, currency)} per order. OpenTrading does not give investment advice. Orders are executed by Trading 212 under its terms.`;

  openButton.addEventListener("click", () => {
    if (placing) return;
    setReviewing(false);
    error.textContent = "";
    dialog.showModal();
  });

  dialog.addEventListener("cancel", (event) => {
    if (placing) event.preventDefault();
  });

  form.addEventListener("submit", async (event) => {
    if (placing) {
      event.preventDefault();
      return;
    }
    const action = event.submitter?.value;
    if (action === "cancel") {
      setReviewing(false);
      return;
    }
    event.preventDefault();
    error.textContent = "";
    if (action === "edit") return setReviewing(false);
    try {
      if (action === "confirm") {
        setPlacing(true);
        const { order } = await postJson("./api/broker/orders", { confirmationToken });
        setReviewing(false);
        dialog.close();
        showToast(`Trading 212 ${order.side} order for ${order.quantity} ${order.ticker} sent (${order.status})`);
        await reload();
        return;
      }
      const values = Object.fromEntries(new FormData(form));
      const preview = await postJson("./api/broker/orders/preview", values);
      if (placing) return;
      confirmationToken = preview.confirmationToken;
      const { order } = preview;
      const account = preview.environment === "demo" ? "demo" : "LIVE";
      byId("broker-order-review").querySelector(".real-money-warning").textContent = preview.environment === "demo"
        ? "This order will be sent to your Trading 212 demo account."
        : "This is a real order with real money on your LIVE Trading 212 account. It may fill immediately and cannot be undone from OpenTrading.";
      byId("broker-review-summary").textContent = `${order.side === "buy" ? "Buy" : "Sell"} ${order.quantity} ${order.ticker} at ${formatMoney(order.limitPrice, currency, 4)} limit (${account})`;
      byId("broker-review-value").textContent = formatMoney(order.value, currency);
      setReviewing(true);
    } catch (requestError) {
      if (action === "confirm") setReviewing(false);
      error.textContent = requestError.message;
    } finally {
      if (action === "confirm") setPlacing(false);
    }
  });
}

export async function initBrokerage({ showToast = () => {} } = {}) {
  const status = byId("brokerage-status");
  const list = byId("brokerage-positions");
  try {
    const response = await fetch("./api/broker/summary", { credentials: "same-origin" });
    if (response.status === 503) {
      status.textContent = "Trading 212 is not configured on this deployment.";
      list.innerHTML = "";
      return;
    }
    if (response.status === 401) {
      status.textContent = "Sign in to view the Trading 212 account.";
      list.innerHTML = "";
      return;
    }
    if (!response.ok) throw new Error("Unable to load the Trading 212 account.");
    const summary = await response.json();
    initOrderDialog(summary.orders, summary.currency, showToast, () => initBrokerage({ showToast }));
    status.textContent = `Trading 212 · cash ${formatMoney(summary.cash, summary.currency)} · account value ${formatMoney(summary.accountValue, summary.currency)}`;
    list.innerHTML = (summary.positions ?? []).map((position) => `
      <article class="bank-account">
        <div><strong>${escapeHtml(position.symbol)}</strong><small>${escapeHtml(position.quantity)} @ ${escapeHtml(formatMoney(position.averagePrice, summary.currency))}</small></div>
        <div class="bank-account-meta"><strong>${escapeHtml(formatMoney(position.value, summary.currency))}</strong><small>${escapeHtml(formatMoney(position.returnValue, summary.currency))}</small></div>
      </article>`).join("");
  } catch {
    status.textContent = "Trading 212 is unavailable right now.";
    list.innerHTML = "";
  }
}
