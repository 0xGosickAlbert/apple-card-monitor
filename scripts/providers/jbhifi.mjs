import { detectBrandSeries, fetchJson, isExcludedCountry, roundNum } from "../utils.mjs";

const SITE_ID = "jbhifi";
const SITE_NAME = "JB Hi-Fi";
const BASE_URL = "https://www.jbhifi.com.au";
const QUERIES = [
  "Apple Gift Card Digital",
  "PlayStation Store Wallet Gift Card Digital",
  "Xbox Gift Card Digital",
  "Steam Gift Card Digital",
  "Nintendo eShop Card Digital",
  "Roblox Digital Gift Card",
];

function parseAudFaceValue(title) {
  const text = String(title || "").trim();
  if (/\d+\s*[-–]\s*\d+/.test(text)) return null;
  const m = text.match(/\$\s*(\d+(?:\.\d+)?)\b/) || text.match(/\b(\d+(?:\.\d+)?)\s*AUD\b/i);
  if (!m) return null;
  const fv = Number(m[1]);
  return fv > 0 ? fv : null;
}

/**
 * 采集 JB Hi-Fi（澳大利亚）公开 Shopify 接口的数字礼品卡（法币 AUD，0 隐性手续费）
 */
export async function collectJbHiFi(rates = {}) {
  const now = new Date().toISOString();
  const audRate = Number(rates.AUD) || 1.52;

  const responses = await Promise.all(
    QUERIES.map((q) =>
      fetchJson(
        `${BASE_URL}/search/suggest.json?q=${encodeURIComponent(q)}&resources[type]=product&resources[limit]=10`,
        {
          headers: {
            Accept: "application/json",
            "Accept-Language": "en-AU,en;q=0.9",
          },
        },
        { timeoutMs: 15000, retries: 2 }
      ).catch(() => null)
    )
  );

  const byHandle = new Map();
  for (const res of responses) {
    const products = res?.resources?.results?.products || [];
    for (const p of products) {
      if (p?.handle && !byHandle.has(p.handle)) {
        byHandle.set(p.handle, p);
      }
    }
  }

  const bestMap = new Map();
  for (const p of byHandle.values()) {
    const title = String(p.title || "").trim();
    const handle = String(p.handle || "").trim();
    const isDigital = /digital/i.test(title) || /digital/i.test(handle);
    const isCard = /gift\s*card|wallet|eshop\s*card/i.test(title);
    if (!isDigital || !isCard) continue;

    const brand = detectBrandSeries(title);
    if (!brand || isExcludedCountry("AU", brand)) continue;

    const faceValue = parseAudFaceValue(title);
    if (!(faceValue > 0)) continue;

    const priceAud = Number(p.price);
    if (!(priceAud > 0)) continue;

    const payUsd = priceAud / audRate;
    const ratio = priceAud / faceValue;
    if (ratio < 0.5 || ratio > 1.85) continue;

    const inStock = p.available === undefined ? true : Boolean(p.available);
    const url = `${BASE_URL}/products/${handle}`;
    const dedupKey = `${brand}|AU|AUD|${faceValue}`;
    const existing = bestMap.get(dedupKey);
    if (existing) {
      if (existing.inStock && !inStock) continue;
      if (existing.inStock === inStock && payUsd >= existing.payUsd) continue;
    }

    bestMap.set(dedupKey, {
      siteId: SITE_ID,
      siteName: SITE_NAME,
      paymentType: "fiat",
      brand,
      country: "AU",
      currency: "AUD",
      type: "fixed",
      faceValue: roundNum(faceValue, 2),
      minFaceValue: null,
      maxFaceValue: null,
      step: 1,
      payUsd: roundNum(payUsd, 4),
      unitPayUsd: null,
      inStock,
      url,
      updatedAt: now,
    });
  }

  return [...bestMap.values()];
}
