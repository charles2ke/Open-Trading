import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const quote = (symbol, price, previousClose = price) => ({ symbol, price, previousClose, asOf: "2026-01-05T09:00:00.000Z" });

async function openStrategy(page, tab) {
  await page.goto("/strategy.html");
  if (tab) await page.getByRole("tab", { name: tab }).click();
}

// WebKit does not intercept requests made through a service worker.
test.use({ serviceWorkers: "block" });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-01-05T09:00:00Z"));
});

test("renders and orders paper orders without toReversed", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => { delete Array.prototype.toReversed; });
  await openStrategy(page);
  const form = page.locator("#order-form");
  await form.getByLabel("Order type").selectOption("limit");
  await form.getByLabel("Order price ($)").fill("1");
  for (const symbol of ["AAPL", "MSFT", "NVDA"]) {
    await form.getByLabel("Asset").selectOption(symbol);
    await form.getByRole("button", { name: "Place paper order" }).click();
    await expect(page.locator("#order-list")).toContainText(symbol);
  }
  await page.getByRole("button", { name: "Cancel Limit order for MSFT" }).click();
  await expect(page.locator("#order-list tbody tr").locator("td:first-child")).toHaveText(["NVDA", "AAPL", "MSFT"]);
  await page.reload();
  await expect(page.locator("#order-list tbody tr").locator("td:first-child")).toHaveText(["NVDA", "AAPL", "MSFT"]);
  expect(errors).toEqual([]);
});

test("practises a bracket order across simulated days and records it in the journal", async ({ page }, testInfo) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/Content Security Policy/.test(message.text()) && !/frame-ancestors/.test(message.text())) errors.push(message.text());
  });
  await openStrategy(page);
  await expect(page.locator("#market-source")).toContainText("Illustrative prices · simulated day 0");
  const form = page.locator("#order-form");
  await form.getByLabel("Quantity").fill("10");
  await form.getByLabel("Attach stop-loss ($)").fill("231");
  await form.getByLabel("Attach take-profit ($)").fill("233");
  await form.getByRole("button", { name: "Place paper order" }).click();
  await expect(page.locator("#strategy-orders")).toHaveText("2");
  await page.getByRole("button", { name: "Advance 30 days" }).click();
  await expect(page.locator("#toast")).toContainText(/Paper (stop-loss|take-profit) sell filled: 10 AAPL/);
  await expect(page.locator("#strategy-orders")).toHaveText("0");
  await expect(page.locator("#order-list")).toContainText("Cancelled: Position closed");

  await page.getByRole("tab", { name: "Review" }).click();
  await expect(page.locator("#journal")).toContainText("Bought 10 at $232.14 · market · fee $0.00");
  await page.getByLabel("Note for AAPL on 2026-01-05").fill("<b>plan</b>");
  await page.getByLabel("Note for AAPL on 2026-01-05").press("Tab");
  await expect(page.locator("#toast")).toHaveText("Note saved");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download realized gains" }).click()]);
  expect(await readFile(await download.path(), "utf8")).toMatch(/^symbol,quantity,acquiredAt,[\s\S]*AAPL,10,2026-01-05/);
  await page.reload();
  await page.getByRole("tab", { name: "Review" }).click();
  await expect(page.getByLabel("Note for AAPL on 2026-01-05")).toHaveValue("<b>plan</b>");
  expect(errors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("dashboard.png"), fullPage: true });
});

test("explains an order that cannot work and lets an open order be cancelled", async ({ page }) => {
  await openStrategy(page);
  const form = page.locator("#order-form");
  await form.getByLabel("Order type").selectOption("trailing-stop");
  await form.getByLabel("Trail by (%)").fill("51");
  await form.getByLabel("Order type").selectOption("market");
  await form.getByRole("button", { name: "Place paper order" }).click();
  await expect(page.locator("#order-error")).toBeEmpty();
  await form.getByLabel("Order type").selectOption("stop-loss");
  await expect(form.getByLabel("Side")).toBeHidden();
  await form.getByLabel("Order price ($)").fill("500");
  await form.getByRole("button", { name: "Place paper order" }).click();
  await expect(page.locator("#order-error")).toHaveText("A stop-loss must be below the current price.");
  await form.getByLabel("Order type").selectOption("limit");
  await form.getByLabel("Order price ($)").fill("100");
  await form.getByLabel("Expires on (optional)").fill("2026-02-01");
  await form.getByRole("button", { name: "Place paper order" }).click();
  await expect(page.locator("#order-list")).toContainText("Open until 2026-02-01");
  await page.locator("#order-list").scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Cancel Limit order for AAPL" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Cancel Limit order for AAPL" }).click();
  await expect(page.locator("#order-list")).toContainText("Cancelled by you");
});

test("runs, pauses, and skips a recurring investment", async ({ page }) => {
  await openStrategy(page, "Recurring");
  await page.getByRole("button", { name: "Create recurring investment" }).click();
  await expect(page.locator("#toast")).toContainText("Paper recurring buy filled: 2 AAPL");
  await expect(page.locator("#plan-list")).toContainText("2026-02-05");
  await page.getByRole("button", { name: "Skip next AAPL plan" }).click();
  await expect(page.locator("#plan-list")).toContainText("2026-03-05");
  await page.getByRole("button", { name: "Pause AAPL plan" }).click();
  await expect(page.locator("#plan-list")).toContainText("Paused");
});

test("live alerts are labelled, and an illustrative price never triggers them", async ({ page }) => {
  let quotes = [quote("AAPL", 200)];
  await page.route("**/api/quotes", (route) => route.fulfill({ json: { quotes } }));
  await openStrategy(page, "Alerts");
  await expect(page.locator("#market-source")).toContainText("Live quotes");
  await expect(page.locator("#simulation-controls")).toBeVisible();
  await page.getByLabel("Level").fill("210");
  await page.getByRole("button", { name: "Create alert" }).click();
  await expect(page.locator("#alert-list")).toContainText("Active");
  const removeButton = page.locator("#alert-list [data-action='remove-alert']");
  await removeButton.focus();
  await page.clock.fastForward(60_000);
  await expect(removeButton).toBeFocused();

  quotes = [];
  await page.goto("/");
  await expect(page.locator("#market-status")).toContainText("Illustrative");
  await openStrategy(page, "Alerts");
  await expect(page.locator("#alert-list")).toContainText("Active · waiting for live quotes");

  quotes = [quote("AAPL", 215)];
  await page.goto("/");
  await expect(page.locator("#toast")).toHaveText("Price alert: AAPL price above $210 (live quotes, no order placed)");
  await openStrategy(page, "Alerts");
  await expect(page.locator("#alert-history")).toContainText("Live quotes");
});

test("a second portfolio has its own cash and costs, and trades from the dashboard", async ({ page }) => {
  const saved = [];
  await page.route("**/api/portfolio", (route) => {
    if (route.request().method() === "PUT") saved.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, body: "" });
  });
  await openStrategy(page, "Portfolios");
  const form = page.locator("#account-form");
  await form.getByLabel("Name").fill("Small budget");
  await form.getByLabel("Starting cash ($)").fill("1000");
  await form.getByLabel("Commission per order ($)").fill("5");
  await form.getByRole("button", { name: "Create portfolio" }).click();
  await expect(page.locator("#strategy-cash")).toHaveText("$1,000.00");
  await page.getByLabel("Starting cash after reset ($)").fill("2222");
  const otherPage = await page.context().newPage();
  await openStrategy(otherPage, "Portfolios");
  await otherPage.locator("#account-select").selectOption("main");
  await expect(page.getByLabel("Starting cash after reset ($)")).toHaveValue("100000");
  await otherPage.locator("#account-select").selectOption({ label: "Small budget" });
  await otherPage.close();

  await page.goto("/");
  await expect(page.locator("#active-account")).toHaveText("Small budget");
  await page.getByRole("button", { name: "Place order" }).click();
  await page.locator("#quantity").fill("2");
  await expect(page.locator("#order-total")).toHaveText("$469.28");
  await page.getByRole("button", { name: "Review & place order" }).click();
  await expect(page.locator("#cash-value")).toHaveText("$530.72");
  expect(saved).toEqual([]);

  await openStrategy(page, "Portfolios");
  await page.getByRole("button", { name: "Reset portfolio" }).click();
  await page.getByRole("button", { name: "Keep it" }).click();
  await expect(page.locator("#strategy-cash")).toHaveText("$530.72");
  await page.getByRole("button", { name: "Reset portfolio" }).click();
  await page.locator("#confirm-accept").click();
  await expect(page.locator("#strategy-cash")).toHaveText("$1,000.00");
  await page.getByRole("button", { name: "Delete portfolio" }).click();
  await page.locator("#confirm-accept").click();
  await expect(page.locator("#strategy-cash")).toHaveText("$100,000.00");
});

test("does not save a journal note after the active portfolio changes", async ({ page }) => {
  await openStrategy(page);
  await page.getByRole("button", { name: "Place paper order" }).click();
  await page.getByRole("tab", { name: "Portfolios" }).click();
  const accountForm = page.locator("#account-form");
  await accountForm.getByLabel("Name").fill("Other");
  await accountForm.getByRole("button", { name: "Create portfolio" }).click();
  await page.locator("#account-select").selectOption("main");
  await page.getByRole("tab", { name: "Review" }).click();
  const note = page.getByLabel("Note for AAPL on 2026-01-05");
  await note.fill("unsaved note");
  const otherPage = await page.context().newPage();
  await openStrategy(otherPage, "Portfolios");
  await otherPage.locator("#account-select").selectOption({ label: "Other" });
  await note.press("Tab");
  await expect(page.locator("#toast")).toHaveText("Active portfolio changed; note not saved");
  await otherPage.close();
});

test("a fill in Main is saved to the server", async ({ page }) => {
  const saved = [];
  await page.route("**/api/portfolio", (route) => {
    if (route.request().method() === "PUT") saved.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, body: "" });
  });
  await openStrategy(page);
  await page.getByRole("button", { name: "Place paper order" }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0].positions.AAPL.quantity).toBe(1);
});

test("backtests disclose their data, period, costs, and limits", async ({ page }) => {
  await openStrategy(page, "Backtest");
  await page.getByRole("button", { name: "Run backtest" }).click();
  const result = page.locator("#backtest-result");
  await expect(result).toContainText("Net profit");
  await expect(result).toContainText("simulated-market-data");
  await expect(result).toContainText("504 trading days");
  await expect(result).toContainText("0.05% slippage");
  await expect(result).toContainText("Survivorship");
  await page.getByLabel("Rule").selectOption("rsi");
  await expect(page.getByLabel("Fast average (days)")).toBeHidden();
  await page.getByLabel("Buy at or below").fill("80");
  await page.getByRole("button", { name: "Run backtest" }).click();
  await expect(page.locator("#backtest-error")).toContainText("RSI needs");
});

test("backtest inputs and results use the selected security's currency", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openStrategy(page, "Backtest");
  const form = page.locator("#backtest-form");
  await expect(form.getByLabel("Starting cash (USD)")).toBeVisible();
  await form.getByLabel("Stock").selectOption("SAP");
  await expect(form.getByLabel("Starting cash (EUR)")).toBeVisible();
  await expect(form.getByLabel("Commission per order (EUR)")).toBeVisible();
  await form.getByLabel("Stock").selectOption("7203");
  await expect(form.getByLabel("Starting cash (JPY)")).toBeVisible();
  await expect(form.getByLabel("Commission per order (JPY)")).toBeVisible();
  await form.getByRole("button", { name: "Run backtest" }).click();
  await expect(page.locator("#backtest-result")).toContainText("¥100,000");
  expect(errors).toEqual([]);
});

async function holdPaperLock(page) {
  await page.evaluate(() => new Promise((resolve) => {
    navigator.locks.request("opentrading.paper.session", async () => {
      await new Promise((release) => {
        window.releasePaperLock = release;
        resolve();
      });
    });
  }));
}

test("queued account-scoped forms reject an account switch", async ({ page }) => {
  await openStrategy(page, "Portfolios");
  await page.locator("#account-form").getByLabel("Name").fill("Other");
  await page.locator("#account-form").getByRole("button", { name: "Create portfolio" }).click();
  await expect(page.locator("#account-select")).toHaveValue("account-1");
  await page.locator("#account-select").selectOption("main");
  await expect(page.locator("#account-select")).toHaveValue("main");
  const otherPage = await page.context().newPage();
  await otherPage.addInitScript(() => {
    const setInterval = window.setInterval;
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 60_000) window.paperMonitorStarted = true;
      return setInterval(callback, delay, ...args);
    };
  });
  await openStrategy(otherPage);
  await otherPage.waitForFunction(() => window.paperMonitorStarted);
  await otherPage.evaluate(() => navigator.locks.request("opentrading.paper.session", () => {}));
  await holdPaperLock(page);
  await otherPage.locator("#account-select").selectOption("account-1");
  await expect.poll(async () => page.evaluate(async () =>
    (await navigator.locks.query()).pending.filter((lock) => lock.name === "opentrading.paper.session").length)).toBeGreaterThan(0);
  await page.evaluate(() => {
    for (const id of ["order-form", "plan-form", "settings-form"]) {
      document.getElementById(id).dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    }
    window.releasePaperLock();
  });
  for (const id of ["order-error", "plan-error", "settings-error"]) {
    await expect(page.locator(`#${id}`)).toHaveText("The active portfolio changed. Try again.");
  }
  const workspace = await page.evaluate(() => JSON.parse(localStorage.getItem("opentrading.paper.v1")));
  expect(workspace.accounts.every((account) => account.orders.length === 0 && account.plans.length === 0 && account.journal.length === 0)).toBe(true);
  await otherPage.close();
});

test("queued form submissions use captured values and ignore duplicates", async ({ page }) => {
  await openStrategy(page);
  await holdPaperLock(page);
  const form = page.locator("#order-form");
  await form.getByLabel("Quantity").fill("2");
  await form.evaluate((element) => {
    element.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    element.elements.quantity.value = "5";
    element.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
  });
  await expect(form.getByRole("button", { name: "Place paper order" })).toBeDisabled();
  await page.evaluate(() => window.releasePaperLock());
  await expect(form.getByRole("button", { name: "Place paper order" })).toBeEnabled();
  const workspace = await page.evaluate(() => JSON.parse(localStorage.getItem("opentrading.paper.v1")));
  const trades = workspace.accounts[0].journal.filter((entry) => entry.kind === "fill");
  expect(trades).toHaveLength(1);
  expect(trades[0].quantity).toBe(2);

  await page.getByRole("tab", { name: "Recurring" }).click();
  await holdPaperLock(page);
  const planForm = page.locator("#plan-form");
  await planForm.evaluate((element) => {
    element.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    element.elements.amount.value = "1000";
    element.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
  });
  await expect(planForm.getByRole("button", { name: "Create recurring investment" })).toBeDisabled();
  await page.evaluate(() => window.releasePaperLock());
  await expect(planForm.getByRole("button", { name: "Create recurring investment" })).toBeEnabled();
  const updated = await page.evaluate(() => JSON.parse(localStorage.getItem("opentrading.paper.v1")));
  expect(updated.accounts[0].plans).toHaveLength(1);
  expect(updated.accounts[0].plans[0].amount).toBe(500);
  expect(updated.accounts[0].journal.filter((entry) => entry.kind === "fill")).toHaveLength(2);
});
