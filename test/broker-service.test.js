import assert from "node:assert/strict";
import test from "node:test";
import { BrokerService, brokerOrderSettings, brokerProviderSettings, canPlaceBrokerOrders, createBrokerService } from "../src/server/broker-service.js";

const environment = { TRADING212_API_KEY: "key-123" };

function stubRequest(handlers) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    const handler = handlers[new URL(url).pathname] ?? (() => ({ ok: false, status: 500 }));
    return handler(url, options);
  };
  return { request, calls };
}

function jsonResponse(body) {
  return () => ({ ok: true, status: 200, json: async () => body });
}

function stubTrading212() {
  return stubRequest({
    "/api/v0/equity/account/info": jsonResponse({ currencyCode: "GBP" }),
    "/api/v0/equity/account/cash": jsonResponse({ free: 500, invested: 200, total: 700, ppl: 12 }),
    "/api/v0/equity/portfolio": jsonResponse([{ ticker: "AAPL_US_EQ", quantity: 2, averagePrice: 100, currentPrice: 110, ppl: 20 }])
  });
}

test("provider settings require an API key and select the environment", () => {
  assert.equal(brokerProviderSettings({}), null);
  assert.deepEqual(brokerProviderSettings(environment), { apiKey: "key-123", baseUrl: "https://live.trading212.com/api/v0/", mode: "live" });
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "demo" }).mode, "demo");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "DEMO" }).baseUrl, "https://demo.trading212.com/api/v0/");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "sandbox" }).baseUrl, "https://live.trading212.com/api/v0/");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_API_URL: "https://proxy.example.com/v0" }).baseUrl, "https://proxy.example.com/v0");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "demo", TRADING212_API_URL: "https://live.trading212.com/api/v0/" }).mode, "live");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "live", TRADING212_API_URL: "https://demo.trading212.com/api/v0/" }).mode, "demo");
  assert.equal(brokerProviderSettings({ ...environment, TRADING212_ENVIRONMENT: "demo", TRADING212_API_URL: "https://proxy.example.com/v0" }).mode, "live");
});

test("an unconfigured service refuses to call Trading 212", async () => {
  const service = createBrokerService({});
  assert.equal(service.isConfigured(), false);
  await assert.rejects(service.summary(), /not configured/);
});

test("summarizes the Trading 212 account and authenticates the request", async () => {
  const { request, calls } = stubTrading212();
  const service = createBrokerService(environment, request);
  const summary = await service.summary();
  assert.equal(summary.currency, "GBP");
  assert.equal(summary.cash, 500);
  assert.equal(summary.accountValue, 720);
  assert.deepEqual(summary.positions.map((position) => position.symbol), ["AAPL_US_EQ"]);
  assert.equal(calls[0].options.headers.Authorization, "key-123");
  assert.equal(calls[0].url, "https://live.trading212.com/api/v0/equity/account/info");
});

test("caches the summary until the cache expires", async () => {
  const { request, calls } = stubTrading212();
  let clock = 0;
  const service = createBrokerService(environment, request, () => clock);
  await service.summary();
  await service.summary();
  assert.equal(calls.length, 3);
  clock = 60_000;
  await service.summary();
  assert.equal(calls.length, 6);
});

test("supports a proxy base URL without a trailing slash and a missing account currency", async () => {
  const { request, calls } = stubRequest({
    "/v0/equity/account/info": jsonResponse(null),
    "/v0/equity/account/cash": jsonResponse({ free: 10 }),
    "/v0/equity/portfolio": jsonResponse([])
  });
  const service = createBrokerService({ ...environment, TRADING212_API_URL: "https://proxy.example.com/v0" }, request);
  const summary = await service.summary();
  assert.equal(summary.currency, "");
  assert.equal(summary.accountValue, 10);
  assert.equal(calls[0].url, "https://proxy.example.com/v0/equity/account/info");
});

test("rejects non-HTTPS endpoints and failed responses", async () => {
  const insecure = new BrokerService({ apiKey: "key", baseUrl: "http://live.trading212.com/api/v0/" }, stubRequest({}).request);
  await assert.rejects(insecure.summary(), /HTTPS/);

  const { request } = stubRequest({ "/api/v0/equity/account/info": () => ({ ok: false, status: 429 }) });
  await assert.rejects(createBrokerService(environment, request).summary(), /status 429/);
});

test("falls back to the global fetch implementation and clock", async () => {
  const service = new BrokerService(null);
  assert.equal(service.request, fetch);
  assert.equal(typeof service.now(), "number");
});

test("order placement is off unless explicitly enabled for named users", () => {
  assert.deepEqual(brokerOrderSettings({}), { enabled: false, users: [], maxOrderValue: 500 });
  assert.equal(brokerOrderSettings({ ...environment, TRADING212_ORDERS_ENABLED: "true" }).enabled, false);
  assert.equal(brokerOrderSettings({ TRADING212_ORDERS_ENABLED: "true", TRADING212_ORDER_USERS: "user:a" }).enabled, false);
  assert.equal(brokerOrderSettings({ ...environment, TRADING212_ORDERS_ENABLED: "yes", TRADING212_ORDER_USERS: "user:a" }).enabled, false);
  const settings = brokerOrderSettings({ ...environment, TRADING212_ORDERS_ENABLED: "true", TRADING212_ORDER_USERS: " user:a , ,user:b", TRADING212_MAX_ORDER_VALUE: "250" });
  assert.deepEqual(settings, { enabled: true, users: ["user:a", "user:b"], maxOrderValue: 250 });
  assert.equal(canPlaceBrokerOrders(settings, "user:a"), true);
  assert.equal(canPlaceBrokerOrders(settings, "user:c"), false);
  assert.equal(canPlaceBrokerOrders(brokerOrderSettings({}), "user:a"), false);
  assert.equal(brokerOrderSettings({ TRADING212_MAX_ORDER_VALUE: "999999" }).maxOrderValue, 100_000);
  assert.equal(brokerOrderSettings({ TRADING212_MAX_ORDER_VALUE: "-5" }).maxOrderValue, 500);
  assert.equal(brokerOrderSettings({ TRADING212_MAX_ORDER_VALUE: "abc" }).maxOrderValue, 500);
});

test("places a DAY limit order once and clears the cached summary", async () => {
  const { request, calls } = stubRequest({
    ...Object.fromEntries(["info", "cash"].map((name) => [`/api/v0/equity/account/${name}`, jsonResponse({ currencyCode: "GBP", free: 1 })])),
    "/api/v0/equity/portfolio": jsonResponse([]),
    "/api/v0/equity/orders/limit": jsonResponse({ id: 42, status: "NEW" })
  });
  const service = createBrokerService(environment, request);
  await service.summary();
  const buy = await service.placeLimitOrder({ ticker: "AAPL_US_EQ", side: "buy", quantity: 2, limitPrice: 100 });
  assert.deepEqual(buy, { id: "42", status: "NEW", ticker: "AAPL_US_EQ", side: "buy", quantity: 2, limitPrice: 100 });
  assert.equal(service.cache, null);
  const order = calls.at(-1);
  assert.equal(order.url, "https://live.trading212.com/api/v0/equity/orders/limit");
  assert.equal(order.options.method, "POST");
  assert.equal(order.options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(order.options.body), { ticker: "AAPL_US_EQ", quantity: 2, limitPrice: 100, timeValidity: "DAY" });
  assert.equal(calls[0].options.body, undefined);

  const sell = await service.placeLimitOrder({ ticker: "AAPL_US_EQ", side: "sell", quantity: 1.5, limitPrice: 120 });
  assert.equal(JSON.parse(calls.at(-1).options.body).quantity, -1.5);
  assert.equal(sell.side, "sell");
});

test("reports unknown order fields safely and surfaces rejected orders", async () => {
  const { request } = stubRequest({ "/api/v0/equity/orders/limit": jsonResponse(null) });
  const placed = await createBrokerService(environment, request).placeLimitOrder({ ticker: "VUSA_EQ", side: "buy", quantity: 1, limitPrice: 5 });
  assert.equal(placed.id, "");
  assert.equal(placed.status, "UNKNOWN");
  const rejected = stubRequest({ "/api/v0/equity/orders/limit": () => ({ ok: false, status: 400 }) });
  await assert.rejects(createBrokerService(environment, rejected.request).placeLimitOrder({ ticker: "VUSA_EQ", side: "buy", quantity: 1, limitPrice: 5 }), /status 400/);
  await assert.rejects(createBrokerService({}).placeLimitOrder({}), /not configured/);
});
