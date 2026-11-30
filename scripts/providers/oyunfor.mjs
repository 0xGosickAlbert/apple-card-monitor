import { fetchText, isExcludedCountry, roundNum } from "../utils.mjs";

const SITE_ID = "oyunfor";
const SITE_NAME = "Oyunfor";

const CATEGORY_PAGES = [
  { brand: "apple", url: "https://www.oyunfor.com/apple-store/apple-store-itunes-gift-card" },
  { brand: "playstation", url: "https://www.oyunfor.com/playstation-network/playstation-hediye-karti-try" },
  { brand: "xbox", url: "https://www.oyunfor.com/xbox-microsoft/xbox-hediye-karti-tl" },
  { brand: "steam", url: "https://www.oyunfor.com/steam-wallet-card/steam-cuzdan-kodu" },
];

function extractModels(html) {
  const models = [];
  const lds = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of lds) {
    try {
      const j = JSON.parse(m[1]);
      if (Array.isArray(j?.model)) {
        models.push(...j.model);
      }
    } catch {
      // 忽略无效 JSON-LD 块
    }
  }
  return models;
}

function parseFaceValue(name, brand) {
  const s = String(name || "").trim();
  // 排除区间卡（例如 100 - 2000 TL App Store Card）
  if (/\d+\s*[-–]\s*\d+/.test(s)) return null;

  if (brand === "steam") {
    const usdM = s.match(/\b(\d+(?:[.,]\d+)?)\s*USD\b/i);
    if (usdM) {
      const fv = Number(usdM[1].replace(",", "."));
      return fv > 0 ? { faceValue: fv, currency: "USD" } : null;
    }
  }

  const tlM = s.match(/\b(\d+(?:[.,]\d+)?)\s*(?:TL|TRY)\b/i);
  if (tlM) {
    const fv = Number(tlM[1].replace(",", "."));
    return fv > 0 ? { faceValue: fv, currency: "TRY" } : null;
  }
  return null;
}

/**
 * 采集 Oyunfor 土耳其全 4 大系列礼品卡实时报价（JSON-LD 直连）
 */
export async function collectOyunfor(rates = {}) {
  const now = new Date().toISOString();
  const tryRate = rates.TRY || 50.79;
  const bestMap = new Map();

  await Promise.all(
    CATEGORY_PAGES.map(async ({ brand, url }) => {
      if (isExcludedCountry("TR", brand)) return;
      try {
        const html = await fetchText(url, {}, { timeoutMs: 18000, retries: 1 });
        const models = extractModels(html);
        for (const md of models) {
          const name = String(md?.name || md?.offers?.name || "").trim();
          const offer = md?.offers;
          if (!name || !offer) continue;

          // 排除月卡订阅或游戏本体
          if (/\b(game\s*pass|plus|month|aylık|subscription)\b/i.test(name)) continue;

          const parsed = parseFaceValue(name, brand);
          if (!parsed) continue;
          const { faceValue, currency } = parsed;

          const priceNum = Number(offer.price);
          if (!(priceNum > 0)) continue;
          const priceCur = String(offer.priceCurrency || "TRY").toUpperCase();
          const priceRate = priceCur === "USD" ? 1 : priceCur === "TRY" ? tryRate : rates[priceCur];
          if (!(priceRate > 0)) continue;
          const payUsd = priceNum / priceRate;

          const faceRate = currency === "USD" ? 1 : rates[currency];
          if (!(faceRate > 0)) continue;
          const officialUsd = faceValue / faceRate;
          const ratio = payUsd / officialUsd;
          if (ratio < 0.6 || ratio > 1.6) continue;

          const inStock = String(offer.availability || "").includes("InStock");
          const itemUrl = offer.url || url;

          const dedupKey = `${brand}|TR|${currency}|${faceValue}`;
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
            country: "TR",
            currency,
            type: "fixed",
            faceValue: roundNum(faceValue, 2),
            minFaceValue: null,
            maxFaceValue: null,
            step: 1,
            payUsd: roundNum(payUsd, 4),
            unitPayUsd: null,
            inStock,
            url: itemUrl,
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
