import { fetchText, isExcludedCountry, roundNum } from "../utils.mjs";

const SITE_ID = "bitgift";
const SITE_NAME = "BitGift";
const PRODUCTS = [
  { url: "https://bitgift.io/product/apple", brand: "apple" },
  { url: "https://bitgift.io/product/steam", brand: "steam" },
];

const CURRENCY_COUNTRY_MAP = {
  INR: "IN",
  USD: "US",
  EUR: "EU",
  GBP: "GB",
  AED: "AE",
  SAR: "SA",
  JPY: "JP",
  TRY: "TR",
};

/**
 * 采集 BitGift（bitgift.io）Apple & Steam 实时报价与库存（原生 USDT 支付）
 */
export async function collectBitGift(rates = {}) {
  const now = new Date().toISOString();
  const offers = [];

  for (const item of PRODUCTS) {
    try {
      const html = await fetchText(item.url, {}, { timeoutMs: 15000 });
      const unescaped = html.replace(/\\"/g, '"');

      const denomMatch = unescaped.match(/"denominations":(\[[0-9.,\s]+\])/);
      if (!denomMatch) continue;

      let denominations = [];
      try {
        denominations = JSON.parse(denomMatch[1]);
      } catch {
        continue;
      }

      let stocks = {};
      const stockMatch = unescaped.match(/"denominationStocks":(\{[^}]*\})/);
      if (stockMatch) {
        try {
          stocks = JSON.parse(stockMatch[1]);
        } catch {
          stocks = {};
        }
      }

      const curMatch =
        unescaped.match(/id="denomination-\d+"[^>]*>[\s\S]{0,160}?\b(INR|USD|EUR|GBP|AED|SAR|JPY|TRY)\b/i) ||
        unescaped.match(/"currency"\s*:\s*"(INR|USD|EUR|GBP|AED|SAR|JPY|TRY)"/i);
      const currency = (curMatch?.[1] || (item.brand === "apple" ? "INR" : "USD")).toUpperCase();
      const country = CURRENCY_COUNTRY_MAP[currency] || "US";
      if (isExcludedCountry(country, item.brand)) continue;

      const rateMatch = unescaped.match(/"exchangeRate":([0-9.]+)/);
      const exchangeRate = Number(rateMatch?.[1]) || (currency === "USD" ? 1 : rates[currency]);
      if (!(exchangeRate > 0)) continue;

      const discountMatch = unescaped.match(/"discountPercent":([0-9.]+)/);
      const discountPct = Number(discountMatch?.[1]) || 0;
      const inStockMatch = unescaped.match(/"inStock":(true|false)/);
      const pageInStock = inStockMatch ? inStockMatch[1] === "true" : true;

      for (const rawFv of denominations) {
        const fv = roundNum(Number(rawFv), 2);
        if (!(fv > 0)) continue;

        const rawStock = stocks[String(rawFv)];
        const stockCount =
          rawStock !== undefined && rawStock !== null && Number.isFinite(Number(rawStock))
            ? Math.max(0, Math.floor(Number(rawStock)))
            : 0;
        const inStock = pageInStock && stockCount > 0;
        const payUsd = roundNum((fv * (1 - discountPct / 100)) / exchangeRate, 4);
        if (!(payUsd > 0)) continue;

        offers.push({
          siteId: SITE_ID,
          siteName: SITE_NAME,
          brand: item.brand,
          paymentType: "crypto",
          country,
          currency,
          type: "fixed",
          faceValue: fv,
          minFaceValue: null,
          maxFaceValue: null,
          step: 1,
          payUsd,
          unitPayUsd: null,
          inStock,
          stockCount,
          url: item.url,
          updatedAt: now,
        });
      }
    } catch (err) {
      console.warn(`[BitGift] ${item.brand} 采集失败: ${err.message}`);
    }
  }

  return offers;
}
