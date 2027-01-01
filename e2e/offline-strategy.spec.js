import { expect, test } from "@playwright/test";

test("opens Strategy offline after installing from the dashboard", async ({ page, context }) => {
  await page.goto("/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.goto("/strategy.html");
  await expect(page.getByRole("tab", { name: "Recurring" })).toBeVisible();
  await page.getByRole("tab", { name: "Recurring" }).click();
  await expect(page.getByRole("button", { name: "Create recurring investment" })).toBeVisible();
});
