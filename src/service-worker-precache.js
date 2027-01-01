export function extractPrecacheAssets(html) {
  const assets = new Set();
  const re = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(re)) {
    const url = match[1];
    if (!url || /^(?:https?:|data:|#)/.test(url)) continue;
    assets.add(url.startsWith("./") ? url : `./${url}`);
  }
  return [...assets].sort();
}
