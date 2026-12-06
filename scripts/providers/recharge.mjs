import { CHROME_UA, COUNTRY_META, detectBrandSeries, fetchText, isExcludedCountry, mapLimit, normalizeCountry, roundNum } from "../utils.mjs";

const SITE_ID = "recharge";
const SITE_NAME = "Recharge";
const GRAPHQL_URL = "https://www.recharge.com/v2/graphql";
const BASE_CURRENCY_CODES = [
  "GBP", "EUR", "AUD", "CAD", "CHF", "SEK", "NOK", "DKK", "PLN", "AED",
  "SAR", "NZD", "TRY", "JPY", "HKD", "KRW", "MYR", "SGD", "TWD", "MXN",
  "BRL", "INR", "IDR", "THB",
];
const BASE_COUNTRIES = [
  "ae", "at", "au", "be", "ca", "ch", "de", "dk", "es", "fi", "fr", "gb",
  "ie", "it", "jp", "nl", "no", "nz", "pl", "pt", "sa", "se", "tr", "us",
];
const EXTENDED_COUNTRIES = [
  ...BASE_COUNTRIES,
  "hk", "kr", "my", "sg", "tw", "mx", "br", "in", "id", "th",
];
const BRAND_PAGES = [
  { slug: "apple", brand: "apple", countries: BASE_COUNTRIES },
  { slug: "playstation-store", brand: "playstation", countries: EXTENDED_COUNTRIES },
  { slug: "xbox-gift-card", brand: "xbox", countries: EXTENDED_COUNTRIES },
  { slug: "steam", brand: "steam", countries: EXTENDED_COUNTRIES },
  { slug: "nintendo-eshop", brand: "nintendo", countries: EXTENDED_COUNTRIES },
  { slug: "uber", brand: "uber", countries: EXTENDED_COUNTRIES },
  { slug: "roblox", brand: "roblox", countries: EXTENDED_COUNTRIES },
  { slug: "blizzard", brand: "blizzard", countries: EXTENDED_COUNTRIES },
];

function collectProductsFromLdJson(node, out) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) collectProductsFromLdJson(item, out);
    return;
  }
  if (typeof node !== "object") return;
  if (node["@type"] === "Product" && node.offers) {
    out.push(node);
  }
  if (node["@graph"]) collectProductsFromLdJson(node["@graph"], out);
  if (node.itemListElement) collectProductsFromLdJson(node.itemListElement, out);
  if (node.item) collectProductsFromLdJson(node.item, out);
  if (node.hasVariant) collectProductsFromLdJson(node.hasVariant, out);
}

/**
 * 查询 Recharge 官方 GraphQL 结算汇率（包含站内换汇加价，1 baseCurrency = finalRate USD）
 */
async function fetchRechargeUsdRates() {
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": CHROME_UA,
      },
      body: JSON.stringify({
        operationName: "exchangeRates",
        query: `query exchangeRates($targetCurrencyCode: CurrencyCode!, $baseCurrencyCodes: [CurrencyCode!]!) {
          exchangeRates: currencyExchangeRates(targetCurrencyCode: $targetCurrencyCode, baseCurrencyCodes: $baseCurrencyCodes) {
            baseCurrency
            exchangeRate { finalRate }
          }
        }`,
        variables: { targetCurrencyCode: "USD", baseCurrencyCodes: BASE_CURRENCY_CODES },
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return {};
    const json = await res.json();
    const map = {};
    for (const item of json?.data?.exchangeRates || []) {
      const code = String(item?.baseCurrency || "").toUpperCase();
      const rate = Number(item?.exchangeRate?.finalRate);
      if (code && rate > 0) map[code] = rate;
    }
    return map;
  } catch (err) {
    console.warn(`[Recharge] 官方结算汇率拉取失败，回退国际汇率: ${err.message}`);
    return {};
  }
}

/**
 * 采集 Recharge.com 全球 Apple / PlayStation / Xbox / Steam 礼品卡真实 USD 结账报价
 */
export async function collectRecharge(rates = {}) {
  const now = new Date().toISOString();
  const rechargeRates = await fetchRechargeUsdRates();
  const tasks = [];
  for (const cfg of BRAND_PAGES) {
    for (const cc of cfg.countries) {
      if (!isExcludedCountry(cc.toUpperCase(), cfg.brand)) {
        tasks.push({ cc, slug: cfg.slug, brand: cfg.brand });
      }
    }
  }
  const deduped = new Map();

  await mapLimit(
    tasks,
    4,
    async ({ cc, slug, brand }) => {
      const country = normalizeCountry(cc);
      const pageUrl = `https://www.recharge.com/en/${cc}/${slug}`;

      try {
        const html = await fetchText(pageUrl, {}, { timeoutMs: 12000, retries: 0 });
        const ldBlocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
        const products = [];
        for (const m of ldBlocks) {
          try {
            collectProductsFromLdJson(JSON.parse(m[1]), products);
          } catch {
            // 忽略单块 JSON 解析错误
          }
        }

        for (const prod of products) {
          if (detectBrandSeries(prod.name) !== brand) continue;
          const offersArr = Array.isArray(prod.offers) ? prod.offers : [prod.offers];

          for (const off of offersArr) {
            const totalPrice = Number(off?.price);
            const priceCur = String(off?.priceCurrency || "").toUpperCase();
            if (!(totalPrice > 0) || !priceCur) continue;

            const skuCurMatch = String(off?.url || prod?.sku || "").match(/[0-9.]+-([a-z]{3})\b/i);
            const skuCur = skuCurMatch ? skuCurMatch[1].toUpperCase() : "";
            const localCur = COUNTRY_META[country]?.currency;
            if (skuCur && (skuCur !== priceCur || (localCur && skuCur !== localCur))) {
              continue;
            }

            const components = off?.priceSpecification?.priceComponent || [];
            const baseComp = components.find(
              (c) => /voucher value/i.test(c.name || "") || /BaseService/i.test(c.priceType || "")
            );
            const feeComp = components.find(
              (c) => /service\s*fee/i.test(c.name || "") || /ServiceFee/i.test(c.priceType || "")
            );
            let faceValue = Number(baseComp?.price);
            if (!(faceValue > 0)) {
              const nm = String(prod.name || "").match(/([0-9]+(?:\.[0-9]+)?)/);
              faceValue = Number(nm?.[1]);
            }
            if (!(faceValue > 0)) continue;

            const serviceFee = Number(feeComp?.price) || 0;
            const checkoutLocalPrice = serviceFee > 0 && totalPrice <= faceValue ? totalPrice + serviceFee : totalPrice;
            const payUsd =
              priceCur === "USD" || priceCur === "USDT"
                ? checkoutLocalPrice
                : rechargeRates[priceCur] > 0
                  ? checkoutLocalPrice * rechargeRates[priceCur]
                  : rates[priceCur] > 0
                    ? checkoutLocalPrice / rates[priceCur]
                    : null;
            if (!(payUsd > 0)) continue;

            const fvCur = String(
              off?.priceSpecification?.priceCurrency ||
              String(prod.name || "").match(/\b(USD|EUR|GBP|CAD|AUD|TRY|JPY|CHF|SEK|NOK|DKK|PLN|AED|SAR|NZD|HKD|KRW|MYR|SGD|TWD|MXN|BRL|INR|IDR|THB)\b/i)?.[1] ||
              localCur ||
              priceCur
            ).toUpperCase();

            const inStock = !/OutOfStock/i.test(String(off?.availability || ""));
            const offer = {
              siteId: SITE_ID,
              siteName: SITE_NAME,
              brand,
              paymentType: "fiat",
              country,
              currency: fvCur,
              type: "fixed",
              faceValue: roundNum(faceValue, 2),
              minFaceValue: null,
              maxFaceValue: null,
              step: 1,
              payUsd: roundNum(payUsd, 4),
              unitPayUsd: null,
              inStock,
              stockCount: null,
              url: pageUrl,
              updatedAt: now,
            };

            const key = `${brand}|${country}|${fvCur}|fixed|${offer.faceValue}`;
            const prev = deduped.get(key);
            if (!prev || (offer.inStock && !prev.inStock) || (offer.inStock === prev.inStock && offer.payUsd < prev.payUsd)) {
              deduped.set(key, offer);
            }
          }
        }
      } catch {
        // 404 表示该国家无 Recharge Apple 页，跳过
      }
    },
    100
  );

  return [...deduped.values()];
}
