import { expect, test } from "@playwright/test";

test("health endpoint reports server readiness", async ({ request }) => {
  const response = await request.get("/healthz");

  expect(response.status()).toBe(200);
  await expect(response).toBeOK();
  await expect(response.json()).resolves.toEqual({ status: "ok" });
});
