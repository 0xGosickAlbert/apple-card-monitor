import { detectBrandSeries, fetchJson, fetchText, isExcludedCountry, mapLimit, normalizeCountry, roundNum, sleep } from "../utils.mjs";

const SITE_ID = "tamana";
const SITE_NAME = "Statero";
const BASE_URL = "https://tamana-api.bamboocardportal.com/api/app/brands";
const SITE_ORIGIN = "https://tamana.bamboocardportal.com";
const DEFAULT_USDT_MULTIPLIER = 1.03; // Statero 前端结账 USDT = 价格 / 汇率 × rp（2026-12-11 实测 rp = 1.03，Poland 500 → 124.8608 USDT）

/**
 * 实时读取 Statero 官网前端脚本中的 USDT 结账系数（形如 `rp=1.03,op="USDT"`），
 * 官网调整系数后无需改代码；读取失败则回退到默认值。
 */
async function resolveUsdtMultiplier() {
  try {
    const html = await fetchText(`${SITE_ORIGIN}/`, {}, { timeoutMs: 15000, retries: 1 });
    const jsPath = html.match(/\/static\/js\/main\.[a-z0-9]+\.js/)?.[0];
    if (!jsPath) throw new Error("未找到官网主脚本");
    const js = await fetchText(`${SITE_ORIGIN}${jsPath}`, {}, { timeoutMs: 45000, retries: 1 });
    const m = js.match(/[A-Za-z_$][\w$]{0,3}=(\d+(?:\.\d+)?),[A-Za-z_$][\w$]{0,3}="USDT"/);
    const val = m ? Number(m[1]) : NaN;
    if (Number.isFinite(val) && val >= 1 && val <= 1.2) return val;
    throw new Error(`系数异常: ${m?.[1]}`);
  } catch (err) {
    console.warn(`[Statero] 读取官网 USDT 系数失败，回退 ${DEFAULT_USDT_MULTIPLIER}: ${err.message}`);
    return DEFAULT_USDT_MULTIPLIER;
  }
}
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
  const USDT_MULTIPLIER = await resolveUsdtMultiplier();
  console.log(`[Statero] USDT 结账系数 = ${USDT_MULTIPLIER}`);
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
