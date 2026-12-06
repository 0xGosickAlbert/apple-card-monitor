import { detectBrandSeries, fetchText, isExcludedCountry, normalizeCountry, roundNum } from "../utils.mjs";

const SITE_ID = "turgame";
const SITE_NAME = "Turgame";

const CATEGORY_PAGES = [
  { brand: "apple", url: "https://www.turgame.com/app-store-card-apple-gift-card/" },
  { brand: "playstation", url: "https://www.turgame.com/playstation-gift-cards/" },
  { brand: "xbox", url: "https://www.turgame.com/xbox-live-gift-cards/" },
  { brand: "steam", url: "https://www.turgame.com/steam-gift-cards/" },
  { brand: "nintendo", url: "https://www.turgame.com/nintendo/" },
  { brand: "uber", url: "https://www.turgame.com/uber/" },
  { brand: "uber", url: "https://www.turgame.com/uber-eats/" },
  { brand: "roblox", url: "https://www.turgame.com/roblox/" },
  { brand: "blizzard", url: "https://www.turgame.com/blizzard/" },
];

const CUR_TO_COUNTRY = {
  TRY: "TR",
  TL: "TR",
  INR: "IN",
  SAR: "SA",
  AED: "AE",
  GBP: "GB",
  CAD: "CA",
  AUD: "AU",
  CHF: "CH",
  NZD: "NZ",
  BRL: "BR",
  HKD: "HK",
  TWD: "TW",
  KRW: "KR",
  JPY: "JP",
  MYR: "MY",
  THB: "TH",
  IDR: "ID",
  PHP: "PH",
  VND: "VN",
  SGD: "SG",
  PLN: "PL",
  ZAR: "ZA",
  MXN: "MX",
  ARS: "AR",
  CLP: "CL",
  COP: "CO",
  PEN: "PE",
  UAH: "UA",
  KWD: "KW",
  QAR: "QA",
};

function parseProductsFromHtml(html) {
  const items = [];
  // WooCommerce 卡片项通常包含 class="...product..."，同时兼容直接按 title + woocs_price_code 切块
  const regex = /<li[^>]*class="([^"]*product[^"]*)"[^>]*>([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const cls = m[1];
    const block = m[2];
    const linkM =
      block.match(/<h[23][^>]*class="[^"]*title[^"]*"[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a[^>]+href="(https:\/\/www\.turgame\.com\/[^"]+)"[^>]*>[\s\S]*?<h[23][^>]*>([\s\S]*?)<\/h[23]>/i);
    if (!linkM) continue;
    const url = linkM[1];
    const title = linkM[2].replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#8211;|&ndash;/g, "-").replace(/\s+/g, " ").trim();

    const priceM = block.match(/woocs_price_code[^>]*>([\s\S]*?)<\/span>/i);
    if (!priceM) continue;
    const rawPriceText = priceM[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    const numCur = rawPriceText.match(/([\d.,]+)\s*(USD|EUR|TRY|TL|GBP)/i) || rawPriceText.match(/(\$|€|£)\s*([\d.,]+)/);
    if (!numCur) continue;

    let priceVal;
    let priceCur;
    if (/^[\$€£]$/.test(numCur[1])) {
      priceVal = Number(numCur[2].replace(/\./g, "").replace(",", "."));
      priceCur = numCur[1] === "$" ? "USD" : numCur[1] === "€" ? "EUR" : "GBP";
    } else {
      // Turgame 使用欧式逗号小数（如 19,72 USD 或 1.234,56 USD）
      const rawNum = numCur[1];
      if (rawNum.includes(",") && rawNum.includes(".")) {
        priceVal = Number(rawNum.replace(/\./g, "").replace(",", "."));
      } else if (rawNum.includes(",")) {
        priceVal = Number(rawNum.replace(",", "."));
      } else {
        priceVal = Number(rawNum);
      }
      priceCur = numCur[2].toUpperCase() === "TL" ? "TRY" : numCur[2].toUpperCase();
    }
    if (!(priceVal > 0)) continue;

    const inStock = !/\boutofstock\b/i.test(cls) && !/out of stock/i.test(block);
    items.push({ title, url, priceVal, priceCur, inStock });
  }
  return items;
}

function parseFaceAndCountry(title, defaultBrand) {
  const s = String(title || "").trim();
  // 排除区间卡（例如 100-2000 TL）
  if (/\d+\s*[-–]\s*\d+/.test(s)) return null;

  const fvM = s.match(/\b(\d+(?:[.,]\d+)?)\s*(TL|TRY|USD|EUR|GBP|CAD|AUD|CHF|NZD|INR|SAR|AED|BRL|HKD|TWD|KRW|JPY|MYR|THB|IDR|PHP|VND|SGD|PLN|ZAR|MXN|ARS|CLP|COP|PEN|UAH|KWD|QAR)\b/i);
  if (!fvM) return null;

  const faceValue = Number(fvM[1].replace(",", "."));
  const currency = fvM[2].toUpperCase() === "TL" ? "TRY" : fvM[2].toUpperCase();
  if (!(faceValue > 0)) return null;

  let country = null;
  if (currency === "TRY" || /\bturkey\b/i.test(s)) {
    country = "TR";
  } else if (defaultBrand === "steam" && currency === "USD" && !/\b(usa|united states|global)\b/i.test(s)) {
    // Steam 土耳其区已切换为 USD 美元结算，Turgame 的 Steam USD 钱包卡对应土耳其 Steam 专区
    country = "TR";
  } else if (CUR_TO_COUNTRY[currency]) {
    country = CUR_TO_COUNTRY[currency];
  } else if (currency === "EUR") {
    country = normalizeCountry("", s);
    if (country === "WW") country = "EU";
  } else {
    country = normalizeCountry("", s);
    if (country === "WW" && currency === "USD") country = "US";
  }

  return country && country !== "WW" ? { faceValue, currency, country } : null;
}

/**
 * 采集 Turgame 土耳其全 4 大系列及多区 Steam 实时报价（HTTP 200 SSR 直连）
 */
export async function collectTurgame(rates = {}) {
  const now = new Date().toISOString();
  const bestMap = new Map();

  await Promise.all(
    CATEGORY_PAGES.map(async ({ brand: catBrand, url }) => {
      try {
        const html1 = await fetchText(url, {}, { timeoutMs: 18000, retries: 1 });
        const rawItems = parseProductsFromHtml(html1);

        // 若存在第 2 页分页则一并采集
        if (html1.includes(`${url}page/2/`)) {
          try {
            const html2 = await fetchText(`${url}page/2/`, {}, { timeoutMs: 18000, retries: 1 });
            rawItems.push(...parseProductsFromHtml(html2));
          } catch {
            // 第 2 页偶发失败忽略
          }
        }

        for (const item of rawItems) {
          const normTitle = item.title.replace(/\bplay\s+station\b/gi, "PlayStation");
          const detected = detectBrandSeries(normTitle);
          if (!detected || detected !== catBrand) continue;

          const parsed = parseFaceAndCountry(item.title, catBrand);
          if (!parsed) continue;
          const { faceValue, currency, country } = parsed;
          if (isExcludedCountry(country, detected)) continue;

          const priceRate = item.priceCur === "USD" ? 1 : rates[item.priceCur];
          if (!(priceRate > 0)) continue;
          const payUsd = item.priceVal / priceRate;

          const faceRate = currency === "USD" ? 1 : rates[currency];
          if (!(faceRate > 0)) continue;
          const officialUsd = faceValue / faceRate;
          const ratio = payUsd / officialUsd;
          if (ratio < 0.6 || ratio > 1.6) continue;

          const dedupKey = `${detected}|${country}|${currency}|${faceValue}`;
          const existing = bestMap.get(dedupKey);
          if (existing) {
            if (existing.inStock && !item.inStock) continue;
            if (existing.inStock === item.inStock && payUsd >= existing.payUsd) continue;
          }

          bestMap.set(dedupKey, {
            siteId: SITE_ID,
            siteName: SITE_NAME,
            paymentType: "fiat",
            brand: detected,
            country,
            currency,
            type: "fixed",
            faceValue: roundNum(faceValue, 2),
            minFaceValue: null,
            maxFaceValue: null,
            step: 1,
            payUsd: roundNum(payUsd, 4),
            unitPayUsd: null,
            inStock: item.inStock,
            url: item.url,
            updatedAt: now,
          });
        }
      } catch {
        // 单分类失败不影响其余分类
      }
    })
  );

  return [...bestMap.values()];
}
