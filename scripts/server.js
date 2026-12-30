import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { applyTransfer, validateTransfer } from "../src/core/banking.js";
import { normalizeBrokerOrder, validateBrokerOrder } from "../src/core/brokerage.js";
import { BASE_CURRENCY, normalizeCurrency, requestedCurrencies } from "../src/core/fx.js";
import { mergeInstitutions } from "../src/core/institutions.js";
import { MAX_QUOTE_SYMBOLS, mergeQuotes } from "../src/core/quotes.js";
import { createPortfolio, getInstrument, instruments, isPortfolio } from "../src/core/trading.js";
import { AuthService, providerSettings, sessionCookie } from "../src/server/auth.js";
import { createBankService } from "../src/server/bank-service.js";
import { brokerOrderSettings, canPlaceBrokerOrders, createBrokerService } from "../src/server/broker-service.js";
import { createFxService } from "../src/server/fx-service.js";
import { createHealthCheck } from "../src/server/healthcheck.js";
import { createMarketDataService } from "../src/server/market-data-service.js";
import { createNewsService } from "../src/server/news-service.js";
import { connectDataStore } from "../src/server/portfolio-repository.js";
import { createRequestTracker } from "../src/server/request-tracker.js";
import { createSecuritiesCache } from "../src/server/securities-cache.js";
import { brokerOrderLimiters, ConfirmationStore, isRecentSignIn, isSameOrigin, isStateChanging, RateLimiter, realMoneySettings, trustedHosts } from "../src/server/trade-security.js";

const root = process.env.SERVE_DIR || process.cwd();
const port = Number(process.env.PORT || 4173);
const types = { ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const mongoUri = process.env.MONGODB_URI;

let dataStoreInitializationComplete = !mongoUri;
function log(level, event, details = {}) {
  const record = JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...details });
  (level === "error" ? console.error : console.log)(record);
}

function sanitizedError(error) {
  const details = { errorName: typeof error?.name === "string" ? error.name.slice(0, 128) : "Error" };
  if (typeof error?.code === "string" || typeof error?.code === "number") {
    details.errorCode = String(error.code).slice(0, 128);
  }
  return details;
}

const dataStorePromise = mongoUri
  ? connectDataStore(mongoUri, process.env.MONGODB_DATABASE)
    .then((dataStore) => {
      dataStoreInitializationComplete = true;
      return dataStore;
    })
    .catch((error) => {
      dataStoreInitializationComplete = true;
      if (error.message === "DATA_PRIVACY_KEY must be configured in production.") throw error;
      log("error", "mongodb.connection_failed", sanitizedError(error));
      return null;
    })
  : Promise.resolve(null);
const authServicePromise = dataStorePromise.then((dataStore) => dataStore
  ? new AuthService(dataStore.auth, process.env.APP_BASE_URL || `http://127.0.0.1:${port}`, providerSettings(process.env))
  : null);
const clientIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY"
};
const securitiesCache = createSecuritiesCache(instruments);
const newsService = createNewsService(process.env);
const bankService = createBankService(process.env);
const brokerService = createBrokerService(process.env);
const marketDataService = createMarketDataService(process.env);
const fxService = createFxService(process.env);
const realMoney = realMoneySettings(process.env);
const transferLimiter = new RateLimiter(realMoney.rateLimit, realMoney.rateWindowMs);
const brokerOrders = brokerOrderSettings(process.env);
const orderLimiters = brokerOrderLimiters(realMoney);
const orderConfirmations = new ConfirmationStore();
const allowedOriginHosts = trustedHosts(process.env.APP_BASE_URL);
const healthCheck = createHealthCheck({
  databaseConfigured: Boolean(mongoUri),
  isInitialized: () => dataStoreInitializationComplete,
  dataStorePromise,
  onPingFailure: (error) => log("error", "mongodb.readiness_ping_failed", sanitizedError(error))
});

function sendJson(response, status, value) {
  response.writeHead(status, { ...securityHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function isJsonContentType(contentType) {
  return typeof contentType === "string" && contentType.split(";")[0].trim().toLowerCase() === "application/json";
}

async function auditActivity(auditRepository, event) {
  if (!auditRepository) return;
  try {
    await auditRepository.record(event);
  } catch (error) {
    log("error", "audit.write_failed", sanitizedError(error));
  }
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new RangeError("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function handleAuth(request, response, pathname, requestUrl) {
  const dataStore = await dataStorePromise;
  const auditRepository = dataStore?.audit;
  const authService = await authServicePromise;
  if (!authService) return sendJson(response, 503, { error: "Authentication is unavailable." });
  if (pathname === "/auth/session" && request.method === "GET") {
    const user = await authService.current(request.headers.cookie);
    await auditActivity(auditRepository, {
      action: "auth.session.read",
      actor: user?.id || "anonymous",
      status: "success",
      metadata: { authenticated: Boolean(user) }
    });
    return sendJson(response, user ? 200 : 401, user ?? { error: "Not signed in." });
  }
  if (pathname === "/auth/logout" && request.method === "POST") {
    const user = await authService.current(request.headers.cookie);
    await authService.logout(request.headers.cookie);
    await auditActivity(auditRepository, {
      action: "auth.logout",
      actor: user?.id || "anonymous",
      status: "success",
      metadata: {}
    });
    response.writeHead(303, { ...securityHeaders, "Set-Cookie": sessionCookie("", 0), Location: "./" });
    return response.end();
  }
  const match = pathname.match(/^\/auth\/(google|microsoft)(\/callback)?$/);
  if (!match || request.method !== "GET") return sendJson(response, 404, { error: "Authentication route not found." });
  const [, provider, callback] = match;
  if (!callback) {
    const redirect = await authService.begin(provider);
    await auditActivity(auditRepository, {
      action: "auth.login.begin",
      actor: "anonymous",
      status: "success",
      metadata: { provider }
    });
    response.writeHead(302, { ...securityHeaders, Location: redirect.href, "Cache-Control": "no-store" });
    return response.end();
  }
  let result;
  try {
    result = await authService.complete(provider, requestUrl);
  } catch {
    await auditActivity(auditRepository, {
      action: "auth.login.complete",
      actor: "anonymous",
      status: "failure",
      metadata: { provider }
    });
    return sendJson(response, 400, { error: "Authentication failed." });
  }
  await auditActivity(auditRepository, {
    action: "auth.login.complete",
    actor: result.user?.id || "anonymous",
    status: "success",
    metadata: { provider }
  });
  response.writeHead(303, { ...securityHeaders, "Set-Cookie": sessionCookie(result.sessionId), Location: "../../" });
  return response.end();
}

async function resolveOwnerId(request) {
  const authService = await authServicePromise;
  const user = await authService.current(request.headers.cookie);
  const anonymousId = request.headers["x-client-id"];
  if (!user && (typeof anonymousId !== "string" || !clientIdPattern.test(anonymousId))) return null;
  return user?.id ?? `anonymous:${anonymousId}`;
}

async function handlePortfolioApi(request, response) {
  const dataStore = await dataStorePromise;
  if (!dataStore) return sendJson(response, 503, { error: "MongoDB is not configured." });
  const auditRepository = dataStore.audit;
  const ownerId = await resolveOwnerId(request);
  if (!ownerId) return sendJson(response, 400, { error: "Invalid client ID." });
  const repository = dataStore.portfolio;
  if (request.method === "GET") {
    const portfolio = await repository.find(ownerId);
    await auditActivity(auditRepository, {
      action: "portfolio.read",
      actor: ownerId,
      status: "success",
      metadata: { found: Boolean(portfolio) }
    });
    return sendJson(response, portfolio ? 200 : 404, portfolio ?? { error: "Portfolio not found." });
  }
  if (request.method === "PUT") {
    if (request.headers["content-type"] !== "application/json") return sendJson(response, 415, { error: "JSON content is required." });
    const portfolio = await readJson(request);
    if (!isPortfolio(portfolio)) return sendJson(response, 422, { error: "Invalid portfolio." });
    await repository.save(ownerId, portfolio);
    await auditActivity(auditRepository, {
      action: "portfolio.write",
      actor: ownerId,
      status: "success",
      metadata: { symbols: Object.keys(portfolio.positions).length }
    });
    return sendJson(response, 204, null);
  }
  response.setHeader("Allow", "GET, PUT");
  return sendJson(response, 405, { error: "Method not allowed." });
}

async function handleAuditApi(request, response, requestUrl) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  const dataStore = await dataStorePromise;
  if (!dataStore) return sendJson(response, 503, { error: "Audit history is not configured." });
  const authService = await authServicePromise;
  const user = await authService.current(request.headers.cookie);
  if (!user) return sendJson(response, 401, { error: "Sign in to view your audit history." });
  const limit = Number(requestUrl.searchParams.get("limit") || 200);
  const events = await dataStore.audit.listForActor(user.id, limit);
  return sendJson(response, 200, { events });
}

function requestedSymbols(requestUrl) {
  const requested = [...new Set((requestUrl.searchParams.get("symbols") || "").split(",")
    .map((symbol) => symbol.trim().toUpperCase())
    .filter(Boolean))];
  return requested.length > 0 ? requested.slice(0, MAX_QUOTE_SYMBOLS) : null;
}

function assetClassOf(symbol) {
  return getInstrument(symbol)?.assetClass;
}

async function liveQuotes(symbols) {
  if (!marketDataService.isConfigured()) return [];
  try {
    return await marketDataService.quotes(symbols, assetClassOf);
  } catch {
    return [];
  }
}

async function handleSecuritiesApi(request, response, pathname) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (pathname === "/api/securities") {
    const securities = securitiesCache.list();
    const quotes = await liveQuotes(securities.map((security) => security.symbol));
    return sendJson(response, 200, { securities: mergeQuotes(securities, quotes) });
  }
  const match = pathname.match(/^\/api\/securities\/(symbol|ticker|isin|cusip|sedol)\/(.+)$/i);
  if (!match) return sendJson(response, 404, { error: "Security route not found." });
  const [, type, identifier] = match;
  const security = securitiesCache.findByIdentifier(type, identifier);
  return sendJson(response, security ? 200 : 404, security ?? { error: "Security not found." });
}

async function handleQuotesApi(request, response, requestUrl) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (!marketDataService.isConfigured()) return sendJson(response, 503, { error: "Market data is not configured." });
  const symbols = requestedSymbols(requestUrl) ?? securitiesCache.list().map((security) => security.symbol);
  const unknown = symbols.filter((symbol) => !getInstrument(symbol));
  if (unknown.length > 0) return sendJson(response, 404, { error: `Unknown symbol(s): ${unknown.join(", ")}` });
  return marketDataService.quotes(symbols, assetClassOf)
    .then((quotes) => {
      if (quotes.length === 0) return sendJson(response, 502, { error: "Unable to fetch market data right now." });
      return sendJson(response, 200, { quotes });
    })
    .catch(() => sendJson(response, 502, { error: "Unable to fetch market data right now." }));
}

function handleNewsApi(request, response, requestUrl) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (!newsService.isConfigured()) return sendJson(response, 503, { error: "News feed is not configured." });
  const symbols = [...new Set((requestUrl.searchParams.get("symbols") || "").split(",")
    .map((symbol) => symbol.trim().toUpperCase())
    .filter(Boolean))].slice(0, 20);
  if (symbols.length === 0) return sendJson(response, 200, { articles: [] });
  const unknown = symbols.filter((symbol) => !getInstrument(symbol));
  if (unknown.length > 0) return sendJson(response, 404, { error: `Unknown symbol(s): ${unknown.join(", ")}` });
  return newsService.forSymbols(symbols, (symbol) => getInstrument(symbol)?.name || "")
    .then((articles) => sendJson(response, 200, { articles }))
    .catch(() => sendJson(response, 502, { error: "Unable to fetch news right now." }));
}

function handleFxApi(request, response, requestUrl) {
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (!fxService.isConfigured()) return sendJson(response, 503, { error: "Exchange rates are not configured." });
  return fxService.rates(requestedCurrencies(requestUrl.searchParams.get("currencies")))
    .then((table) => sendJson(response, 200, table))
    .catch(() => sendJson(response, 502, { error: "Unable to fetch exchange rates right now." }));
}

async function transferCashRate(currency) {
  const from = normalizeCurrency(currency);
  if (!fxService.isConfigured() || !from || from === BASE_CURRENCY) return 1;
  const rate = await fxService.rate(from, BASE_CURRENCY);
  if (!rate) throw new Error("Unable to convert this currency right now.");
  return rate;
}

function validateTransferBeforeFx(portfolio, transfer) {
  return validateTransfer({ ...portfolio, cash: Number.POSITIVE_INFINITY }, transfer);
}

const BROKER_ORDER_ROUTES = new Set(["/api/broker/orders/preview", "/api/broker/orders"]);

async function handleBrokerApi(request, response, pathname) {
  if (BROKER_ORDER_ROUTES.has(pathname)) return handleBrokerOrder(request, response, pathname);
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  if (pathname !== "/api/broker/summary") return sendJson(response, 404, { error: "Broker route not found." });
  const authService = await authServicePromise;
  const user = await authService?.current(request.headers.cookie);
  if (!user) return sendJson(response, 401, { error: "Sign in to view the Trading 212 account." });
  if (!brokerService.isConfigured()) return sendJson(response, 503, { error: "Trading 212 is not configured." });
  const summary = await brokerService.summary();
  const orders = { enabled: canPlaceBrokerOrders(brokerOrders, user.id), maxOrderValue: brokerOrders.maxOrderValue };
  return sendJson(response, 200, { ...summary, orders });
}

async function handleBrokerOrder(request, response, pathname) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return sendJson(response, 405, { error: "Method not allowed." });
  }
  const auditRepository = (await dataStorePromise)?.audit;
  const action = pathname.endsWith("/preview") ? "broker.order.preview" : "broker.order";
  const session = await (await authServicePromise)?.currentSession(request.headers.cookie);
  const actor = session?.user.id ?? "anonymous";
  const refuse = async (status, reason, error) => {
    await auditActivity(auditRepository, { action, actor, status: "failure", metadata: { reason } });
    return sendJson(response, status, { error });
  };
  if (!session) return refuse(401, "sign-in-required", "Sign in to place real orders.");
  if (!brokerService.isConfigured()) return refuse(503, "not-configured", "Trading 212 is not configured.");
  if (!canPlaceBrokerOrders(brokerOrders, session.user.id)) return refuse(403, "not-permitted", "Real order placement is not enabled for this account.");
  if (!isJsonContentType(request.headers["content-type"])) return refuse(415, "invalid-content-type", "JSON content is required.");
  if (!isRecentSignIn(session.signedInAt, Date.now(), realMoney.reauthMs)) {
    return refuse(401, "reauthentication-required", "For your security, sign in again to place a real order.");
  }
  if (!orderLimiters[action].attempt(session.user.id)) {
    response.setHeader("Retry-After", String(Math.ceil(realMoney.rateWindowMs / 1000)));
    return refuse(429, "rate-limited", "Too many order attempts. Wait a few minutes and try again.");
  }
  let body;
  try {
    body = await readJson(request);
  } catch {
    return refuse(400, "invalid-body", "Invalid order request.");
  }

  if (action === "broker.order.preview") {
    const order = normalizeBrokerOrder(body);
    const validationError = validateBrokerOrder(order, brokerOrders.maxOrderValue);
    if (validationError) return refuse(422, validationError, validationError);
    const { token, expiresAt } = orderConfirmations.issue(session.user.id, order);
    await auditActivity(auditRepository, { action, actor, status: "success", metadata: { ticker: order.ticker, side: order.side } });
    return sendJson(response, 200, {
      order,
      environment: brokerService.settings.mode,
      confirmationToken: token,
      expiresAt: expiresAt.toISOString()
    });
  }

  const order = orderConfirmations.consume(session.user.id, body?.confirmationToken);
  if (!order) return refuse(409, "confirmation-invalid", "This order confirmation has expired or was already used. Review the order again.");
  let placed;
  try {
    placed = await brokerService.placeLimitOrder(order);
  } catch {
    return refuse(502, "broker-error", "Trading 212 did not confirm this order. Check your Trading 212 account before trying again.");
  }
  await auditActivity(auditRepository, {
    action,
    actor,
    status: "success",
    metadata: { ticker: placed.ticker, side: placed.side, quantity: placed.quantity, limitPrice: placed.limitPrice, brokerOrderId: placed.id, brokerStatus: placed.status }
  });
  return sendJson(response, 201, { order: placed });
}

async function handleBankingApi(request, response, pathname, requestUrl) {
  const country = requestUrl.searchParams.get("country") || "";

  if (pathname === "/api/banking/institutions" && request.method === "GET") {
    const provided = bankService.isConfigured() ? await bankService.listInstitutions(country) : [];
    return sendJson(response, 200, { institutions: mergeInstitutions(provided, country) });
  }

  if (!bankService.isConfigured()) return sendJson(response, 503, { error: "Bank connections are not configured." });

  const dataStore = await dataStorePromise;
  if (!dataStore) return sendJson(response, 503, { error: "MongoDB is not configured." });
  const auditRepository = dataStore.audit;
  const ownerId = await resolveOwnerId(request);
  if (!ownerId) return sendJson(response, 400, { error: "Invalid client ID." });
  const connections = dataStore.bank;

  if (pathname === "/api/banking/connections" && request.method === "GET") {
    return sendJson(response, 200, { connections: await connections.list(ownerId) });
  }

  if (pathname === "/api/banking/connections" && request.method === "POST") {
    if (!isJsonContentType(request.headers["content-type"])) return sendJson(response, 415, { error: "JSON content is required." });
    const { institutionId } = await readJson(request);
    const connection = await bankService.createConnection(institutionId);
    await connections.link(ownerId, connection);
    await auditActivity(auditRepository, { action: "bank.connection.create", actor: ownerId, status: "success", metadata: { institutionId: connection.institutionId, status: connection.status } });
    return sendJson(response, 201, connection);
  }

  const accountsMatch = pathname.match(/^\/api\/banking\/connections\/([A-Za-z0-9_-]{1,64})\/accounts$/);
  if (accountsMatch && request.method === "GET") {
    const connectionId = accountsMatch[1];
    if (!await connections.owns(ownerId, connectionId)) return sendJson(response, 404, { error: "Bank connection not found." });
    const accounts = await bankService.listAccounts(connectionId);
    await auditActivity(auditRepository, { action: "bank.accounts.read", actor: ownerId, status: "success", metadata: { accounts: accounts.length } });
    return sendJson(response, 200, { accounts });
  }

  const unlinkMatch = pathname.match(/^\/api\/banking\/connections\/([A-Za-z0-9_-]{1,64})$/);
  if (unlinkMatch && request.method === "DELETE") {
    const removed = await connections.unlink(ownerId, unlinkMatch[1]);
    await auditActivity(auditRepository, { action: "bank.connection.delete", actor: ownerId, status: removed ? "success" : "failure", metadata: {} });
    return sendJson(response, removed ? 204 : 404, removed ? null : { error: "Bank connection not found." });
  }

  if (pathname === "/api/banking/transfers" && request.method === "POST") {
    if (!isJsonContentType(request.headers["content-type"])) return sendJson(response, 415, { error: "JSON content is required." });
    const session = await (await authServicePromise).currentSession(request.headers.cookie);
    if (!session) {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: "sign-in-required" } });
      return sendJson(response, 401, { error: "Sign in to transfer real money." });
    }
    if (!isRecentSignIn(session.signedInAt, Date.now(), realMoney.reauthMs)) {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: "reauthentication-required" } });
      return sendJson(response, 401, { error: "For your security, sign in again to confirm this transfer." });
    }
    if (!transferLimiter.attempt(session.user.id)) {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: "rate-limited" } });
      response.setHeader("Retry-After", String(Math.ceil(realMoney.rateWindowMs / 1000)));
      return sendJson(response, 429, { error: "Too many transfers. Wait a few minutes and try again." });
    }
    const { connectionId, transfer } = await readJson(request);
    if (!await connections.owns(ownerId, connectionId)) return sendJson(response, 404, { error: "Bank connection not found." });
    const portfolio = await dataStore.portfolio.find(ownerId) ?? createPortfolio();
    const validationError = validateTransferBeforeFx(portfolio, transfer);
    if (validationError) {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: validationError } });
      return sendJson(response, 422, { error: validationError });
    }
    let cashRate;
    try {
      cashRate = await transferCashRate(transfer?.currency);
    } catch {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: "exchange-rate-unavailable" } });
      return sendJson(response, 502, { error: "Unable to convert this currency right now." });
    }
    const result = await bankService.initiateTransfer(connectionId, portfolio, transfer, cashRate);
    if (result.error) {
      await auditActivity(auditRepository, { action: "bank.transfer", actor: ownerId, status: "failure", metadata: { reason: result.error } });
      return sendJson(response, 422, { error: result.error });
    }
    const settled = applyTransfer(portfolio, transfer, cashRate);
    await dataStore.portfolio.save(ownerId, settled.portfolio);
    await auditActivity(auditRepository, {
      action: "bank.transfer",
      actor: ownerId,
      status: "success",
      metadata: { direction: transfer.direction, scheme: result.instruction.scheme, currency: result.instruction.amount.currency }
    });
    return sendJson(response, 202, { status: result.status, paymentId: result.paymentId, instruction: result.instruction, cash: settled.portfolio.cash });
  }

  response.setHeader("Allow", "GET, POST, DELETE");
  return sendJson(response, 405, { error: "Method not allowed." });
}

const requestTracker = createRequestTracker(async (request, response) => {
  let parsedUrl;
  let pathname;
  try {
    parsedUrl = new URL(request.url, process.env.APP_BASE_URL || `http://127.0.0.1:${port}`);
    pathname = decodeURIComponent(parsedUrl.pathname);
    if (pathname === "/healthz" && request.method === "GET") {
      const { statusCode, body } = await healthCheck();
      return sendJson(response, statusCode, body);
    }
    if ((pathname.startsWith("/api/") || pathname.startsWith("/auth/")) && isStateChanging(request.method) && !isSameOrigin(request.headers, allowedOriginHosts)) {
      return sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
    }
    if (pathname.startsWith("/auth/")) {
      try {
        return await handleAuth(request, response, pathname, parsedUrl);
      } catch {
        const dataStore = await dataStorePromise;
        await auditActivity(dataStore?.audit, { action: "auth.request", actor: "anonymous", status: "failure", metadata: { pathname, method: request.method } });
        return sendJson(response, 400, { error: "Authentication failed." });
      }
    }
  } catch {
    return sendJson(response, 400, { error: "Invalid URL." });
  }
  if (pathname === "/api/portfolio") {
    try {
      return await handlePortfolioApi(request, response);
    } catch {
      const dataStore = await dataStorePromise;
      await auditActivity(dataStore?.audit, { action: "portfolio.request", actor: "anonymous", status: "failure", metadata: { method: request.method } });
      return sendJson(response, 400, { error: "Invalid request." });
    }
  }
  if (pathname === "/api/audit") {
    try {
      return await handleAuditApi(request, response, parsedUrl);
    } catch {
      return sendJson(response, 500, { error: "Unable to read audit history right now." });
    }
  }
  if (pathname.startsWith("/api/banking")) {
    try {
      return await handleBankingApi(request, response, pathname, parsedUrl);
    } catch {
      const dataStore = await dataStorePromise;
      await auditActivity(dataStore?.audit, { action: "bank.request", actor: "anonymous", status: "failure", metadata: { pathname, method: request.method } });
      return sendJson(response, 400, { error: "Invalid banking request." });
    }
  }
  if (pathname.startsWith("/api/broker")) {
    try {
      return await handleBrokerApi(request, response, pathname);
    } catch {
      return sendJson(response, 502, { error: "Unable to reach Trading 212 right now." });
    }
  }
  if (pathname === "/api/securities" || pathname.startsWith("/api/securities/")) return handleSecuritiesApi(request, response, pathname);
  if (pathname === "/api/quotes") return handleQuotesApi(request, response, parsedUrl);
  if (pathname === "/api/news") return handleNewsApi(request, response, parsedUrl);
  if (pathname === "/api/fx") return handleFxApi(request, response, parsedUrl);
  const relative = normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, "").replace(/^[/\\]+/, "");
  let file = join(root, relative || "index.html");
  try {
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    response.writeHead(200, {
      "Content-Type": types[extname(file)] || "application/octet-stream",
      ...securityHeaders
    });
    createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}, (error, request, response) => {
  log("error", "server.request_failed", sanitizedError(error));
  response.destroy();
});

const server = createServer({ connectionsCheckingInterval: 1_000 }, requestTracker.handle);
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(port, "127.0.0.1", () => log("info", "server.started", { port }));

let shuttingDown = false;
let shutdownDrainDeadline;
const requestedShutdownTimeout = Number(process.env.SERVER_SHUTDOWN_TIMEOUT_MS);
const shutdownDrainTimeoutMs = Number.isSafeInteger(requestedShutdownTimeout)
  && requestedShutdownTimeout >= 90_000
  && requestedShutdownTimeout <= 600_000
  ? requestedShutdownTimeout
  : 120_000;
if (process.env.SERVER_SHUTDOWN_TIMEOUT_MS !== undefined
    && (!Number.isSafeInteger(requestedShutdownTimeout) || requestedShutdownTimeout < 90_000 || requestedShutdownTimeout > 600_000)) {
  log("warn", "server.invalid_shutdown_timeout", { fallbackMs: shutdownDrainTimeoutMs });
}
function shutdown(signal) {
  if (shuttingDown) {
    process.exit(1);
  }
  shuttingDown = true;
  log("info", "server.shutdown_started", { signal });
  shutdownDrainDeadline = setTimeout(() => {
    log("error", "server.shutdown_failed", { signal, reason: "drain_deadline" });
    process.exit(1);
  }, shutdownDrainTimeoutMs);
  server.close(async () => {
    try {
      await requestTracker.drain();
      const dataStore = await dataStorePromise.catch(() => null);
      await dataStore?.close();
      log("info", "server.shutdown_complete", { signal });
      clearTimeout(shutdownDrainDeadline);
      shutdownDrainDeadline = undefined;
    } catch (error) {
      log("error", "server.shutdown_failed", { signal, ...sanitizedError(error) });
      clearTimeout(shutdownDrainDeadline);
      shutdownDrainDeadline = undefined;
      process.exit(1);
    }
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
