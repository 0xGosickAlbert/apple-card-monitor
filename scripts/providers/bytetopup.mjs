import { detectBrandSeries, fetchText, isExcludedCountry, mapLimit, normalizeCountry, roundNum } from "../utils.mjs";

const SITE_ID = "bytetopup";
const SITE_NAME = "ByteTopup";
const BASE_URL = "https://www.bytetopup.com";

function extractSkusFromHtml(html) {
  const unescaped = html.replace(/\\"/g, '"');
  const marker = '"skus":[';
  const start = unescaped.indexOf(marker);
  if (start === -1) return [];

  let i = start + marker.length - 1;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (; i < unescaped.length; i++) {
    const ch = unescaped[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inStr) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(unescaped.slice(start + marker.length - 1, i + 1));
          } catch {
            return [];
          }
        }
      }
    }
  }
  return [];
}

/**
 * 采集 ByteTopup 全站 Apple 礼品卡报价
 */
export async function collectByteTopup(rates = {}) {
  const now = new Date().toISOString();
  const productMap = new Map();

  for (const q of ["Apple", "iTunes", "App Store", "PlayStation", "Xbox", "Steam", "Nintendo eShop", "Uber", "Roblox", "Blizzard"]) {
    try {
      const searchHtml = await fetchText(`${BASE_URL}/products?q=${encodeURIComponent(q)}`, {}, { timeoutMs: 15000 });
      const unescaped = searchHtml.replace(/\\"/g, '"');
      const matches = [...unescaped.matchAll(/"id":"(\d+)","name":"([^"]*(?:Apple|iTunes|App\s*Store|PlayStation|PSN|Xbox|Steam|Nintendo|Uber|Roblox|Blizzard|Battle\.?net)[^"]*)"[^}]*?"region":"([A-Z]{2})"/gi)];
      for (const m of matches) {
        const brandSeries = detectBrandSeries(m[2]);
        if (!brandSeries) continue;
        productMap.set(m[1], { id: m[1], name: m[2], region: m[3], brandSeries });
      }
      // 兜底匹配未紧邻 region 的产品 id
      const idMatches = [...unescaped.matchAll(/"id":"(\d+)","name":"([^"]*(?:Apple|iTunes|App\s*Store|PlayStation|PSN|Xbox|Steam|Nintendo|Uber|Roblox|Blizzard|Battle\.?net)[^"]*)"/gi)];
      for (const m of idMatches) {
        const brandSeries = detectBrandSeries(m[2]);
        if (!brandSeries) continue;
        if (!productMap.has(m[1])) {
          productMap.set(m[1], { id: m[1], name: m[2], region: null, brandSeries });
        }
      }
    } catch (err) {
      console.warn(`[ByteTopup] 搜索 ${q} 失败: ${err.message}`);
    }
  }

  for (const fb of [
    { id: "2245", name: "Apple USA", region: "US", brandSeries: "apple" },
    { id: "3667", name: "Playstation USA", region: "US", brandSeries: "playstation" },
    { id: "4410", name: "Xbox USA", region: "US", brandSeries: "xbox" },
    { id: "4038", name: "Steam USD Global", region: "WW", brandSeries: "steam" },
    { id: "8293", name: "Nintendo eShop", region: "US", brandSeries: "nintendo" },
    { id: "4280", name: "Uber Rides & Eats USA", region: "US", brandSeries: "uber" },
    { id: "3871", name: "Roblox USA", region: "US", brandSeries: "roblox" },
    { id: "2355", name: "Blizzard (Battle.net) USA", region: "US", brandSeries: "blizzard" },
  ]) {
    if (!productMap.has(fb.id)) {
      productMap.set(fb.id, fb);
    }
  }

  const offers = [];
  await mapLimit(
    [...productMap.values()],
    3,
    async (prod) => {
      const url = `${BASE_URL}/products/${prod.id}`;
      try {
        const html = await fetchText(url, {}, { timeoutMs: 15000 });
        const unescaped = html.replace(/\\"/g, '"');
        const regionMatch = unescaped.match(/"region":"([A-Z]{2})"/);
        const fvCurMatch = unescaped.match(/"faceValueCurrency":"([A-Z]{3})"/);
        const country = normalizeCountry(prod.region || regionMatch?.[1], prod.name);
        if (isExcludedCountry(country, prod.brandSeries)) return;
        const defaultFvCurrency = fvCurMatch?.[1] || (country === "US" ? "USD" : "USD");

        const skus = extractSkusFromHtml(html);
        for (const sku of skus) {
          const retailPrice = Number(sku.retailPrice ?? sku.pricePresentation?.finalPrice ?? sku.pricePresentation?.unitPrice);
          const payCur = String(sku.currency || "USD").toUpperCase();
          const payUsd = payCur === "USD" || payCur === "USDT" ? retailPrice : (rates[payCur] ? retailPrice / rates[payCur] : null);
          const rawCap = sku.remainingCapacity ?? sku.pricePresentation?.remainingCapacity;
          const stockCount =
            rawCap !== null && rawCap !== undefined && Number.isFinite(Number(rawCap))
              ? Math.max(0, Math.floor(Number(rawCap)))
              : null;
          const inStock = Boolean(sku.inStock ?? (sku.availability === "in_stock"));

          if (!(payUsd > 0)) continue;

          if (sku.isRange && Number(sku.maxValue) > Number(sku.minValue)) {
            const minFV = Number(sku.minValue);
            const maxFV = Number(sku.maxValue);
            const fv = Number(sku.faceValue) || minFV;
            const unitPayUsd = payUsd / fv;
            offers.push({
              siteId: SITE_ID,
              siteName: SITE_NAME,
              brand: prod.brandSeries,
              country,
              currency: defaultFvCurrency,
              type: "range",
              faceValue: null,
              minFaceValue: roundNum(minFV, 2),
              maxFaceValue: roundNum(maxFV, 2),
              step: 1,
              payUsd: null,
              unitPayUsd: roundNum(unitPayUsd, 6),
              inStock,
              stockCount,
              url: `${url}?skuId=${sku.id}`,
              updatedAt: now,
            });
          } else {
            const fv = Number(sku.faceValue ?? sku.minValue);
            if (!(fv > 0)) continue;
            offers.push({
              siteId: SITE_ID,
              siteName: SITE_NAME,
              brand: prod.brandSeries,
              country,
              currency: defaultFvCurrency,
              type: "fixed",
              faceValue: roundNum(fv, 2),
              minFaceValue: null,
              maxFaceValue: null,
              step: 1,
              payUsd: roundNum(payUsd, 4),
              unitPayUsd: null,
              inStock,
              stockCount,
              url: `${url}?skuId=${sku.id}`,
              updatedAt: now,
            });
          }
        }
      } catch (err) {
        console.warn(`[ByteTopup] 商品 ${prod.id} 解析失败: ${err.message}`);
      }
    },
    100
  );

  return offers;
}
