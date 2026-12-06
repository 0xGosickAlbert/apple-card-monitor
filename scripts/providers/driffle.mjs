import { detectBrandSeries, fetchText, isExcludedCountry, mapLimit, normalizeCountry, roundNum } from "../utils.mjs";

const SITE_ID = "driffle";
const SITE_NAME = "Driffle";
// Driffle 列表页价格不含推荐卖家差价与结账服务费（按波兰 20 PLN 实测：$5.042 → 小计 $5.70 → 服务费 $0.79 → 实付 $6.50 校准）
const DRIFFLE_SUBTOTAL_FACTOR = 1.1305;
const DRIFFLE_SERVICE_FEE_RATE = 0.0665;
const DRIFFLE_FIXED_FEE_USD = 0.42;

const QUERIES = [
  "Apple Gift Card",
  "iTunes Gift Card",
  "PlayStation Gift Card",
  "Xbox Gift Card",
  "Steam Gift Card",
  "Nintendo eShop Gift Card",
  "Uber Gift Card",
  "Uber Eats Gift Card",
  "Roblox Gift Card",
  "Blizzard Gift Card",
];

function parseRegion(regionName, title) {
  const s = String(regionName || "").trim();
  if (/^(europe|eu|eurozone)$/i.test(s)) return "EU";
  if (/^(united kingdom|uk)$/i.test(s)) return "GB";
  if (/^(united states|usa|us)$/i.test(s)) return "US";
  if (/^(global|worldwide)$/i.test(s)) return "WW";
  return normalizeCountry(s, title);
}

function parseFaceValue(version, title) {
  const candidates = [String(version || "").trim(), String(title || "").trim()];
  const re1 = /\b(\d+(?:[.,]\d+)?)\s*(USD|EUR|GBP|PLN|BRL|CAD|AUD|NZD|CHF|SEK|NOK|DKK|JPY|HKD|TWD|TRY|TL|SAR|AED|MXN|INR|SGD|ZAR|CZK|HUF|RON|KRW|CLP|COP|ARS|PEN|UYU|IDR|THB|PHP|VND|MYR|KWD|QAR)\b/i;
  const re2 = /\b(USD|EUR|GBP|PLN|BRL|CAD|AUD|NZD|CHF|SEK|NOK|DKK|JPY|HKD|TWD|TRY|TL|SAR|AED|MXN|INR|SGD|ZAR|CZK|HUF|RON|KRW|CLP|COP|ARS|PEN|UYU|IDR|THB|PHP|VND|MYR|KWD|QAR)\s*(\d+(?:[.,]\d+)?)\b/i;

  for (const s of candidates) {
    if (!s || /\d+\s*[-–]\s*\d+/.test(s)) continue;
    let m = s.match(re1);
    if (m) {
      const fv = Number(m[1].replace(",", "."));
      const cur = m[2].toUpperCase() === "TL" ? "TRY" : m[2].toUpperCase();
      if (fv > 0) return { faceValue: fv, currency: cur };
    }
    m = s.match(re2);
    if (m) {
      const fv = Number(m[2].replace(",", "."));
      const cur = m[1].toUpperCase() === "TL" ? "TRY" : m[1].toUpperCase();
      if (fv > 0) return { faceValue: fv, currency: cur };
    }
  }
  return null;
}

function extractProductsFromHtml(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return [];
  try {
    const json = JSON.parse(m[1]);
    const queries = json?.props?.pageProps?.dehydratedState?.queries || [];
    const target = queries.find((q) => Array.isArray(q?.queryKey) && q.queryKey[0] === "storeProducts");
    return target?.state?.data?.products || [];
  } catch {
    return [];
  }
}

/**
 * 采集 Driffle SSR __NEXT_DATA__ 礼品卡数据（无需浏览器，基础报价币种为 EUR）
 */
export async function collectDriffle(rates = {}) {
  const now = new Date().toISOString();
  const eurRate = rates.EUR || 0.9143;

  const jobs = [];
  for (const q of QUERIES) {
    jobs.push({ q, page: 1 });
    jobs.push({ q, page: 2 });
  }

  const allProducts = [];
  await mapLimit(
    jobs,
    2,
    async ({ q, page }) => {
      try {
        const url = `https://driffle.com/store?q=${encodeURIComponent(q)}&worksIn=false&limit=50&page=${page}`;
        const html = await fetchText(url, {}, { timeoutMs: 15000, retries: 1 });
        const products = extractProductsFromHtml(html);
        allProducts.push(...products);
      } catch {
        // 单页失败不影响整体
      }
    },
    250
  );

  const bestMap = new Map();
  for (const p of allProducts) {
    const isGiftCard =
      String(p.productType || "").toLowerCase() === "giftcard" ||
      (Array.isArray(p.productTypes) && p.productTypes.some((t) => String(t).toLowerCase() === "giftcard"));
    if (!isGiftCard) continue;

    const title = String(p.title || "").trim();
    const brand = detectBrandSeries(title);
    if (!brand) continue;

    const country = parseRegion(p.regionName, title);
    if (!country || country === "WW" || isExcludedCountry(country, brand)) continue;

    const parsed = parseFaceValue(p.productVersion, title);
    if (!parsed) continue;
    const { faceValue, currency } = parsed;

    const priceEur = Number(p.price);
    if (!(priceEur > 0)) continue;
    const rawPayUsd = priceEur / eurRate;

    const curRate = currency === "USD" ? 1 : rates[currency];
    if (!(curRate > 0)) continue;
    const officialUsd = faceValue / curRate;
    const rawRatio = rawPayUsd / officialUsd;
    if (rawRatio < 0.55 || rawRatio > 1.65) continue;

    const payUsd = rawPayUsd * DRIFFLE_SUBTOTAL_FACTOR * (1 + DRIFFLE_SERVICE_FEE_RATE) + DRIFFLE_FIXED_FEE_USD;

    const inStock = p.outOfStock === true ? false : true;
    const url = p.slug ? `https://driffle.com/${p.slug}` : "https://driffle.com/store";

    const dedupKey = `${brand}|${country}|${currency}|${faceValue}`;
    const existing = bestMap.get(dedupKey);
    if (existing && payUsd >= existing.payUsd) continue;

    bestMap.set(dedupKey, {
      siteId: SITE_ID,
      siteName: SITE_NAME,
      paymentType: "fiat",
      brand,
      country,
      currency,
      type: "fixed",
      faceValue: roundNum(faceValue, 2),
      minFaceValue: null,
      maxFaceValue: null,
      step: 1,
      payUsd: roundNum(payUsd, 4),
      unitPayUsd: null,
      priceAdjusted: true,
      inStock,
      url,
      updatedAt: now,
    });
  }

  return [...bestMap.values()];
}
