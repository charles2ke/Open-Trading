import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("keeps the quote request open beyond the portfolio timeout", async ({ page }) => {
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timeouts = new WeakMap();
    AbortSignal.timeout = (milliseconds) => {
      const signal = timeout(milliseconds);
      timeouts.set(signal, milliseconds);
      return signal;
    };
    const request = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (String(url).endsWith("/api/quotes")) window.quoteTimeout = timeouts.get(options.signal);
      return request(url, options);
    };
  });
  await page.route("**/api/quotes", (route) => route.fulfill({
    json: { quotes: [{ symbol: "AAPL", price: 200, previousClose: 199, asOf: "2026-01-05T09:00:00Z" }] }
  }));
  await page.goto("/strategy.html");
  await expect(page.locator("#market-source")).toContainText("Live quotes");
  expect(await page.evaluate(() => window.quoteTimeout)).toBeGreaterThan(10_000);
});

test("partial live quotes preserve the current simulated prices for other assets", async ({ page }) => {
  let quotes = [];
  await page.route("**/api/quotes", (route) => route.fulfill({ json: { quotes } }));
  await page.clock.install({ time: new Date("2026-01-05T09:00:00Z") });
  await page.goto("/strategy.html");
  await page.getByRole("button", { name: "Advance 30 days" }).click();
  await page.locator("#order-form").getByLabel("Asset").selectOption("BTC");
  const before = await page.locator("#order-hint").textContent();
  quotes = [{ symbol: "AAPL", price: 200, previousClose: 199, asOf: "2026-01-05T09:00:00Z" }];
  await page.clock.fastForward(60_000);
  await expect(page.locator("#market-source")).toContainText("Live quotes");
  await expect(page.locator("#order-hint")).toHaveText(before);
});
