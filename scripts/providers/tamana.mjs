import { detectBrandSeries, fetchJson, isExcludedCountry, mapLimit, normalizeCountry, roundNum, sleep } from "../utils.mjs";

const SITE_ID = "tamana";
const SITE_NAME = "Statero";
const BASE_URL = "https://tamana-api.bamboocardportal.com/api/app/brands";
const USDT_MULTIPLIER = 1.04; // Statero（原 Tamana）前端结账使用 USDT，固定乘以 rp = 1.04 系数
const ITEM_EXCLUDED_RE =
  /\b(uber\s*one|premium|gametime|game\s*time|world\s*of\s*warcraft|wow|diablo|overwatch|online|membership|subscription|family|individual|expansion|pack|pass|plus|game\s*pass|gamepass|ea\s*play|gold|ultimate|core|essential|dlc|bundle|edition|\d+\s*robux|\d+\s*(?:m|mo|month|months|day|days|week|weeks|year|years|yr))\b/i;

const CURRENCY_TO_COUNTRY = {
  USD: "US", GBP: "GB", EUR: "EU", JPY: "JP", HKD: "HK", TWD: "TW",
  TRY: "TR", INR: "IN", AUD: "AU", CAD: "CA", CHF: "CH", NZD: "NZ",
  SEK: "SE", NOK: "NO", DKK: "DK", PLN: "PL", BRL: "BR", MXN: "MX",
  AED: "AE", SAR: "SA", ZAR: "ZA", SGD: "SG", KRW: "KR", CLP: "CL",
  EGP: "EG", RON: "RO",
};

/**
 * 采集 Tamana 全量 Apple / PlayStation / Xbox 礼品卡报价
 * 注意：分页必须串行间隔请求，避免并发触发空响应
 */
export async function collectTamana() {
  const now = new Date().toISOString();
  const matchedBrands = [];
  const pageSize = 1000;
  let skip = 0;
  let totalCount = Infinity;

  while (skip < totalCount && skip < 10000) {
    const res = await fetchJson(`${BASE_URL}?skipCount=${skip}&maxResultCount=${pageSize}`, {}, { timeoutMs: 20000 });
    totalCount = res?.totalCount ?? 0;
    const items = res?.items || [];
    if (!items.length) break;

    for (const item of items) {
      const brandSeries = detectBrandSeries(item.name);
      if (brandSeries) {
        matchedBrands.push({ ...item, brandSeries });
      }
    }
    skip += items.length;
    if (skip < totalCount) await sleep(350);
  }

  const offers = [];
  await mapLimit(
    matchedBrands,
    3,
    async (brandItem) => {
      try {
        const detail = await fetchJson(`${BASE_URL}/${brandItem.id}`, {}, { timeoutMs: 15000 });
        const brandCurrency = String(detail?.currencyCode || brandItem.currencyCode || "").toUpperCase();
        let country = normalizeCountry(brandItem.countryCode, brandItem.name);
        if (country === "WW" && CURRENCY_TO_COUNTRY[brandCurrency]) {
          country = CURRENCY_TO_COUNTRY[brandCurrency];
        }
        if (isExcludedCountry(country, brandItem.brandSeries)) return;
        const products = detail?.products || [];
        for (const p of products) {
          if (p.name && ITEM_EXCLUDED_RE.test(p.name)) continue;
          const rate = Number(p.defaultCurrencyRate) || 1; // 1 USD = rate * p.currencyCode
          const minFV = Number(p.minFaceValue);
          const maxFV = Number(p.maxFaceValue);
          const minPrice = Number(p.minPrice);
          let currency = String(p.currencyCode || brandCurrency || "USD").toUpperCase();
          // 部分国家（如俄罗斯 RU）API 中 minPrice 以 USD 结算、p.currencyCode 为 USD，
          // 但 minFaceValue 为本地面值（如 900 RUB），需恢复为品牌真实面值币种
          if (
            currency === "USD" &&
            brandCurrency &&
            brandCurrency !== "USD" &&
            minFV > 0 &&
            minPrice > 0 &&
            minPrice / minFV < 0.5
          ) {
            currency = brandCurrency;
          }
          const stockCount =
            p.stockCount !== null && p.stockCount !== undefined && Number.isFinite(Number(p.stockCount))
              ? Math.max(0, Math.floor(Number(p.stockCount)))
              : null;
          const inStock = stockCount === null ? true : stockCount > 0;
          const url = `https://tamana.bamboocardportal.com/`;

          if (!(minFV > 0) || !(minPrice > 0) || !(rate > 0)) continue;

          if (p.faceValueType === "Ranged" && maxFV > minFV) {
            const minPayUsd = (minPrice / rate) * USDT_MULTIPLIER;
            const unitPayUsd = minPayUsd / minFV;
            offers.push({
              siteId: SITE_ID,
              siteName: SITE_NAME,
              brand: brandItem.brandSeries,
              country,
              currency,
              type: "range",
              faceValue: null,
              minFaceValue: roundNum(minFV, 2),
              maxFaceValue: roundNum(maxFV, 2),
              step: 1,
              payUsd: null,
              unitPayUsd: roundNum(unitPayUsd, 6),
              inStock,
              stockCount,
              url,
              updatedAt: now,
            });
          } else {
            const payUsd = (minPrice / rate) * USDT_MULTIPLIER;
            offers.push({
              siteId: SITE_ID,
              siteName: SITE_NAME,
              brand: brandItem.brandSeries,
              country,
              currency,
              type: "fixed",
              faceValue: roundNum(minFV, 2),
              minFaceValue: null,
              maxFaceValue: null,
              step: 1,
              payUsd: roundNum(payUsd, 4),
              unitPayUsd: null,
              inStock,
              stockCount,
              url,
              updatedAt: now,
            });
          }
        }
      } catch (err) {
        console.warn(`[Statero] 品牌 ${brandItem.name} 详情拉取失败: ${err.message}`);
      }
    },
    220
  );

  // 同品牌同国家同规格去重（如 Uber / Uber Eats / Uber Rides & Eats 合并保留最优价）
  const deduped = new Map();
  for (const o of offers) {
    const key = `${o.brand}|${o.country}|${o.currency}|${o.type}|${o.type === "range" ? `${o.minFaceValue}-${o.maxFaceValue}` : o.faceValue}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, o);
      continue;
    }
    const oPrice = o.type === "range" ? o.unitPayUsd : o.payUsd;
    const pPrice = prev.type === "range" ? prev.unitPayUsd : prev.payUsd;
    if ((o.inStock && !prev.inStock) || (o.inStock === prev.inStock && oPrice < pPrice)) {
      deduped.set(key, o);
    }
  }

  return [...deduped.values()];
}
