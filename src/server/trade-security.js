const MINUTE_MS = 60_000;
const DEFAULT_REAUTH_MINUTES = 15;
const MAX_REAUTH_MINUTES = 8 * 60;
const DEFAULT_RATE_LIMIT = 5;
const MAX_RATE_LIMIT = 100;
const RATE_WINDOW_MS = 10 * MINUTE_MS;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function realMoneySettings(environment) {
  const minutes = Number(environment.REAL_MONEY_REAUTH_MINUTES);
  const limit = Number(environment.REAL_MONEY_RATE_LIMIT);
  return Object.freeze({
    reauthMs: (Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, MAX_REAUTH_MINUTES) : DEFAULT_REAUTH_MINUTES) * MINUTE_MS,
    rateLimit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_RATE_LIMIT) : DEFAULT_RATE_LIMIT,
    rateWindowMs: RATE_WINDOW_MS
  });
}

export function isStateChanging(method) {
  return !SAFE_METHODS.has(String(method ?? "").toUpperCase());
}

export function trustedHosts(baseUrl) {
  try {
    return baseUrl ? [new URL(baseUrl).host] : [];
  } catch {
    return [];
  }
}

export function isSameOrigin(headers = {}, allowedHosts = []) {
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = headers.origin;
  if (!origin) return false;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [String(headers.host ?? "").toLowerCase(), ...allowedHosts].filter(Boolean);
  return hosts.includes(originHost);
}

export function isRecentSignIn(signedInAt, now, maxAgeMs) {
  const time = signedInAt instanceof Date ? signedInAt.getTime() : Number.NaN;
  return Number.isFinite(time) && time <= now && now - time <= maxAgeMs;
}

export class RateLimiter {
  constructor(limit, windowMs, now = () => Date.now(), maxKeys = 10_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.maxKeys = maxKeys;
    this.hits = new Map();
  }

  attempt(key) {
    const time = this.now();
    const recent = (this.hits.get(key) ?? []).filter((hit) => time - hit < this.windowMs);
    this.hits.delete(key);
    const allowed = recent.length < this.limit;
    if (allowed) recent.push(time);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
    return allowed;
  }
}
