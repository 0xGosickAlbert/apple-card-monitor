import { COUNTRY_META, detectBrandSeries, fetchJson, isExcludedCountry, normalizeCountry, roundNum } from "../utils.mjs";

const SITE_ID = "instantgaming";
const SITE_NAME = "Instant Gaming";
const ALGOLIA_URL = "https://qknhp8tc3y-dsn.algolia.net/1/indexes/produits_en/query";
const ALGOLIA_HEADERS = {
  "x-algolia-application-id": "QKNHP8TC3Y",
  "x-algolia-api-key": "93946b91c013211f842ddf1819ea880b",
  Referer: "https://www.instant-gaming.com/",
  Origin: "https://www.instant-gaming.com",
  "Content-Type": "application/json",
};

const DOLLAR_CURRENCIES = new Set(["USD", "CAD", "AUD", "NZD", "HKD", "SGD", "TWD", "MXN", "ARS", "CLP", "COP", "UYU"]);

function parseRegion(rawRegion, name) {
  const s = String(rawRegion || "").trim();
  if (/^(europe|eur|eu)$/i.test(s)) return "EU";
  if (/^uk$/i.test(s)) return "GB";
  return normalizeCountry(s, name);
}

function parseFaceValueAndCurrency(name, country) {
  const text = String(name || "").trim();
  // 排除区间卡标题
  if (/\d+\s*[-–]\s*\d+/.test(text)) return null;

  // 1. 显式 3 位币种代码（数字在前或币种在前）
  const codeRe1 = /\b(\d+(?:[.,]\d+)?)\s*(EUR|USD|GBP|PLN|BRL|CAD|AUD|NZD|CHF|SEK|NOK|DKK|JPY|HKD|TWD|TRY|TL|SAR|AED|MXN|INR|SGD|ZAR|CZK|HUF|RON|KRW|CLP|COP|ARS|PEN|UYU|IDR|THB|PHP|VND|MYR|KWD|QAR)\b/i;
  const codeRe2 = /\b(EUR|USD|GBP|PLN|BRL|CAD|AUD|NZD|CHF|SEK|NOK|DKK|JPY|HKD|TWD|TRY|TL|SAR|AED|MXN|INR|SGD|ZAR|CZK|HUF|RON|KRW|CLP|COP|ARS|PEN|UYU|IDR|THB|PHP|VND|MYR|KWD|QAR)\s*(\d+(?:[.,]\d+)?)\b/i;

  let m = text.match(codeRe1);
  if (m) {
    const fv = Number(m[1].replace(",", "."));
    const cur = m[2].toUpperCase() === "TL" ? "TRY" : m[2].toUpperCase();
    return fv > 0 ? { faceValue: fv, currency: cur } : null;
  }
  m = text.match(codeRe2);
  if (m) {
    const fv = Number(m[2].replace(",", "."));
    const cur = m[1].toUpperCase() === "TL" ? "TRY" : m[1].toUpperCase();
    return fv > 0 ? { faceValue: fv, currency: cur } : null;
  }

  // 2. 常见币种符号
  const symMatch =
    text.match(/(\d+(?:[.,]\d+)?)\s*(€|£|\$|¥)/) ||
    text.match(/(€|£|\$|¥)\s*(\d+(?:[.,]\d+)?)/);
  if (symMatch) {
    const isNumFirst = /^\d/.test(symMatch[1]);
    const fv = Number((isNumFirst ? symMatch[1] : symMatch[2]).replace(",", "."));
    const sym = isNumFirst ? symMatch[2] : symMatch[1];
    if (!(fv > 0)) return null;
    if (sym === "€") return { faceValue: fv, currency: "EUR" };
    if (sym === "£") return { faceValue: fv, currency: "GBP" };
    if (sym === "¥") return { faceValue: fv, currency: country === "CN" ? "CNY" : "JPY" };
    if (sym === "$") {
      const metaCur = COUNTRY_META[country]?.currency;
      return { faceValue: fv, currency: DOLLAR_CURRENCIES.has(metaCur) ? metaCur : "USD" };
    }
  }

  return null;
}

/**
 * 采集 Instant Gaming 公开 Algolia 预付礼品卡数据（法币，0 隐性结账费）
 * Algolia 返回的 price / price_eur 均以 EUR 计价，按实时 EUR 汇率折算为 USD。
 */
export async function collectInstantGaming(rates = {}) {
  const now = new Date().toISOString();
  const eurRate = rates.EUR || 0.9143;

  const data = await fetchJson(
    ALGOLIA_URL,
    {
      method: "POST",
      headers: ALGOLIA_HEADERS,
      body: JSON.stringify({ params: "query=&hitsPerPage=1000&filters=is_prepaid:1" }),
    },
    { timeoutMs: 18000, retries: 2 }
  );

  const hits = data?.hits || [];
  const bestMap = new Map();

  for (const h of hits) {
    const name = String(h.name || "").trim();
    const brand = detectBrandSeries(name);
    if (!brand || brand === "apple") continue;

    const country = parseRegion(h.region, name);
    if (!country || country === "WW" || isExcludedCountry(country, brand)) continue;

    const parsed = parseFaceValueAndCurrency(name, country);
    if (!parsed) continue;
    const { faceValue, currency } = parsed;

    const priceEur = Number(h.price_eur || h.price);
    if (!(priceEur > 0)) continue;
    const payUsd = priceEur / eurRate;

    const curRate = currency === "USD" ? 1 : rates[currency];
    if (!(curRate > 0)) continue;
    const officialUsd = faceValue / curRate;
    const ratio = payUsd / officialUsd;
    if (ratio < 0.55 || ratio > 1.65) continue;

    const inStock = h.has_stock === undefined ? true : Boolean(h.has_stock);
    const url =
      h.prod_id && h.seo_name
        ? `https://www.instant-gaming.com/en/${h.prod_id}-buy-${h.seo_name}/`
        : "https://www.instant-gaming.com/en/";

    const dedupKey = `${brand}|${country}|${currency}|${faceValue}`;
    const existing = bestMap.get(dedupKey);
    if (existing) {
      // 有货优先；同库存状态取最低价
      if (existing.inStock && !inStock) continue;
      if (existing.inStock === inStock && payUsd >= existing.payUsd) continue;
    }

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
      inStock,
      url,
      updatedAt: now,
    });
  }

  return [...bestMap.values()];
}
