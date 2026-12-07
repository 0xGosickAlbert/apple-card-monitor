import fs from "node:fs";
import { getBrandMeta, getCountryMeta } from "./catalog.mjs";

/**
 * 读取并按文件 mtime 热缓存监控站 docs/data/latest.json
 */
export class MonitorDataStore {
  constructor(filePath) {
    this.filePath = filePath;
    this._mtimeMs = 0;
    this._cache = null;
  }

  load() {
    try {
      const stat = fs.statSync(this.filePath);
      if (this._cache && stat.mtimeMs === this._mtimeMs) {
        return this._cache;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      this._cache = JSON.parse(raw);
      this._mtimeMs = stat.mtimeMs;
      return this._cache;
    } catch (err) {
      if (this._cache) return this._cache;
      throw new Error(`无法读取监控站数据文件 (${this.filePath}): ${err.message}`);
    }
  }

  getSafe() {
    try {
      return this.load();
    } catch {
      return null;
    }
  }

  getCnyRate() {
    const data = this.getSafe();
    const rate = Number(data?.rateInfo?.rates?.CNY);
    return Number.isFinite(rate) && rate > 0 ? rate : 7;
  }
}

function offerMatchesFaceValue(offer, fv) {
  if (offer.type === "fixed") {
    return Math.abs(Number(offer.faceValue) - fv) < 1e-6;
  }
  if (offer.type === "range") {
    const minV = Number(offer.minFaceValue);
    const maxV = Number(offer.maxFaceValue);
    if (fv < minV || fv > maxV) return false;
    const step = Number(offer.step) || 1;
    if (step > 1) {
      const steps = (fv - minV) / step;
      return Math.abs(steps - Math.round(steps)) < 1e-4;
    }
    return true;
  }
  return false;
}

/**
 * 复刻 docs/index.html 的 ≤3 张拆分凑单更便宜算法
 */
function findCheaperSplitCombos(brandOffers, country, currency, targetFv, directBestUsd) {
  const targetC = Math.round(targetFv * 100);
  if (!(targetC > 0)) return [];

  const inStockPool = brandOffers.filter(
    (o) => o.country === country && o.currency === currency && o.inStock && o.stockCount !== 0
  );
  if (!inStockPool.length) return [];

  const offersByCents = new Map();
  const pushOffer = (c, item) => {
    if (!(c > 0) || c >= targetC || !(item.calcPayUsd > 0)) return;
    let arr = offersByCents.get(c);
    if (!arr) {
      arr = [];
      offersByCents.set(c, arr);
    }
    arr.push(item);
  };

  const fixedCentsSet = new Set();
  for (const o of inStockPool) {
    if (o.type === "fixed" && o.faceValue > 0 && o.payUsd > 0) {
      const c = Math.round(o.faceValue * 100);
      if (c > 0 && c < targetC) {
        fixedCentsSet.add(c);
        pushOffer(c, { ...o, calcPayUsd: o.payUsd, unitFv: o.faceValue });
      }
    }
  }

  const ranges = inStockPool.filter((o) => o.type === "range" && o.unitPayUsd > 0 && o.minFaceValue > 0);
  if (ranges.length) {
    const probeCents = new Set(fixedCentsSet);
    for (const fc of fixedCentsSet) {
      const rem = targetC - fc;
      if (rem > 0 && rem < targetC) probeCents.add(rem);
    }
    for (const r of ranges) {
      const maxC = Math.round(r.maxFaceValue * 100);
      if (maxC > 0 && maxC < targetC) {
        probeCents.add(maxC);
        if (targetC - maxC > 0) probeCents.add(targetC - maxC);
        if (targetC - 2 * maxC > 0) probeCents.add(targetC - 2 * maxC);
      }
    }
    for (const r of ranges) {
      const step = r.step || 1;
      for (const c of probeCents) {
        const v = c / 100;
        if (v < r.minFaceValue || v > r.maxFaceValue) continue;
        if (step > 1 && Math.abs((v - r.minFaceValue) / step - Math.round((v - r.minFaceValue) / step)) >= 1e-4) {
          continue;
        }
        pushOffer(c, { ...r, calcPayUsd: v * r.unitPayUsd, unitFv: v });
      }
    }
  }

  for (const arr of offersByCents.values()) {
    arr.sort((a, b) => a.calcPayUsd - b.calcPayUsd);
  }

  let unitCentsList = [...offersByCents.keys()];
  if (unitCentsList.length > 48) {
    unitCentsList.sort(
      (a, b) => offersByCents.get(a)[0].calcPayUsd / a - offersByCents.get(b)[0].calcPayUsd / b
    );
    unitCentsList = unitCentsList.slice(0, 48);
  }
  unitCentsList.sort((a, b) => a - b);

  const pickForCombo = (centsTuple) => {
    const qtyMap = new Map();
    for (const c of centsTuple) qtyMap.set(c, (qtyMap.get(c) || 0) + 1);
    const legs = [];
    let totalUsd = 0;
    const siteIds = new Set();

    for (const [c, needQty] of qtyMap.entries()) {
      const pool = offersByCents.get(c) || [];
      let remain = needQty;
      for (const item of pool) {
        const avail = typeof item.stockCount === "number" && item.stockCount > 0 ? item.stockCount : Infinity;
        const take = Math.min(remain, avail);
        if (take <= 0) continue;
        legs.push({
          fv: c / 100,
          qty: take,
          siteId: item.siteId,
          siteName: item.siteName,
          subtotalUsd: item.calcPayUsd * take,
        });
        totalUsd += item.calcPayUsd * take;
        siteIds.add(item.siteId);
        remain -= take;
        if (remain === 0) break;
      }
      if (remain > 0) return null;
    }

    legs.sort((a, b) => b.fv - a.fv);
    return {
      totalUsd,
      totalCount: centsTuple.length,
      legs,
      isSingleSite: siteIds.size === 1,
    };
  };

  let bestOverall = null;
  const isAcceptable = (plan) => {
    if (!plan) return false;
    if (directBestUsd !== null && directBestUsd > 0) {
      return directBestUsd - plan.totalUsd >= 0.01;
    }
    return true;
  };
  const isBetter = (cand, cur) => {
    if (!cand) return false;
    if (!cur) return true;
    if (Math.abs(cand.totalUsd - cur.totalUsd) > 1e-4) return cand.totalUsd < cur.totalUsd;
    return cand.totalCount < cur.totalCount;
  };

  const n = unitCentsList.length;
  const centsSet = new Set(unitCentsList);
  for (let i = 0; i < n; i++) {
    const a = unitCentsList[i];
    const b = targetC - a;
    if (b >= a && centsSet.has(b)) {
      const plan = pickForCombo([a, b]);
      if (isAcceptable(plan) && isBetter(plan, bestOverall)) bestOverall = plan;
    }
  }
  for (let i = 0; i < n; i++) {
    const a = unitCentsList[i];
    if (a * 3 > targetC) break;
    for (let j = i; j < n; j++) {
      const b = unitCentsList[j];
      const c = targetC - a - b;
      if (c < b) break;
      if (centsSet.has(c)) {
        const plan = pickForCombo([a, b, c]);
        if (isAcceptable(plan) && isBetter(plan, bestOverall)) bestOverall = plan;
      }
    }
  }

  return bestOverall ? [bestOverall] : [];
}

/**
 * 列出某系列+某国家可查的常见面值与参考价速览
 */
export function queryCountryOverview(data, { brand, country, marginFactor, baseSite, platformFeeRate }) {
  const offers = Array.isArray(data?.offers) ? data.offers : [];
  const brandCountryOffers = offers.filter((o) => (o.brand || "apple") === brand && o.country === country);
  const cMeta = getCountryMeta(country, data);
  const bMeta = getBrandMeta(brand);

  if (!brandCountryOffers.length) {
    return { ok: false, reason: "no_country_offers", brandMeta: bMeta, countryMeta: cMeta };
  }

  const inStockSet = new Set();
  const outStockSet = new Set();
  const rangeNotes = [];
  for (const o of brandCountryOffers) {
    if (o.type === "fixed" && o.faceValue > 0) {
      if (o.inStock) inStockSet.add(Number(o.faceValue));
      else outStockSet.add(Number(o.faceValue));
    }
    if (o.type === "range" && o.minFaceValue > 0 && o.maxFaceValue > 0) {
      rangeNotes.push(`${o.siteName}(${o.minFaceValue}~${o.maxFaceValue})`);
    }
  }
  const inStockFaces = [...inStockSet].sort((a, b) => a - b);
  const outOnlyFaces = [...outStockSet].filter((v) => !inStockSet.has(v)).sort((a, b) => a - b);
  const orderedFaces = inStockFaces.length ? inStockFaces : outOnlyFaces;
  const displayFaces = orderedFaces.slice(0, 18);
  const extraFaces = orderedFaces.slice(18);
  const items = displayFaces.map((fv) =>
    queryQuote(data, {
      brand,
      country,
      faceValue: fv,
      marginFactor,
      baseSite,
      platformFeeRate,
      includeSplits: false,
    })
  );

  return {
    ok: true,
    brandMeta: bMeta,
    countryMeta: cMeta,
    generatedAt: data.generatedAt,
    cnyRate: Number(data?.rateInfo?.rates?.CNY || 7),
    marginFactor,
    baseSite: baseSite || "auto",
    totalFaceCount: orderedFaces.length,
    faceValues: orderedFaces,
    extraFaces,
    rangeNotes: [...new Set(rangeNotes)].slice(0, 4),
    items: items.filter((x) => x.ok),
  };
}

/**
 * 精确规格查价与利润率计算（与 docs/index.html 100% 同源）
 */
export function queryQuote(
  data,
  {
    brand,
    country,
    faceValue,
    marginFactor = 1.17,
    baseSite = "auto",
    platformFeeRate = 0.016,
    includeSplits = true,
  }
) {
  const offers = Array.isArray(data?.offers) ? data.offers : [];
  const brandOffers = offers.filter((o) => (o.brand || "apple") === brand);
  const countryOffers = brandOffers.filter((o) => o.country === country);
  const bMeta = getBrandMeta(brand);
  const cMeta = getCountryMeta(country, data);

  const candidates = countryOffers.filter((o) => offerMatchesFaceValue(o, faceValue));
  const currency = candidates[0]?.currency || countryOffers[0]?.currency || cMeta.currency || "USD";
  const rate = currency === "USD" || currency === "USDT" ? 1 : Number(data?.rateInfo?.rates?.[currency] || 0);
  const cnyRate = Number(data?.rateInfo?.rates?.CNY || 7);
  const realUsd = rate > 0 ? faceValue / rate : 0;

  if (!candidates.length) {
    const availableFaces = [
      ...new Set(countryOffers.filter((o) => o.type === "fixed" && o.inStock).map((o) => o.faceValue)),
    ].sort((a, b) => a - b);
    const splitPlans = includeSplits
      ? findCheaperSplitCombos(brandOffers, country, currency, faceValue, null)
      : [];
    return {
      ok: false,
      reason: "no_offer",
      brandMeta: bMeta,
      countryMeta: cMeta,
      currency,
      faceValue,
      cnyRate,
      availableFaces: availableFaces.slice(0, 12),
      splitPlans,
    };
  }

  const computed = candidates
    .map((o) => {
      const calcPayUsd = o.type === "range" ? faceValue * Number(o.unitPayUsd) : Number(o.payUsd);
      const calcFxRatio = realUsd > 0 ? (calcPayUsd / realUsd) * 100 : 0;
      const diffPctFromReal = calcFxRatio - 100;
      return { ...o, calcPayUsd, calcFxRatio, diffPctFromReal };
    })
    .filter((o) => Number.isFinite(o.calcPayUsd) && o.calcPayUsd > 0);

  computed.sort((a, b) => {
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
    return a.calcPayUsd - b.calcPayUsd;
  });

  const inStockList = computed.filter((x) => x.inStock);
  const bestOffer = inStockList[0] || computed[0];

  let matchedBaseOffer = null;
  if (baseSite && baseSite !== "auto") {
    matchedBaseOffer =
      computed.find((x) => x.siteId === baseSite && x.inStock) ||
      computed.find((x) => x.siteId === baseSite) ||
      null;
  }
  const refOffer = matchedBaseOffer || bestOffer;

  // 与 docs/index.html L2760-L2767 完全一致的计算公式
  const refDisplayUsd = Number(refOffer.calcPayUsd.toFixed(2));
  const costCny = refDisplayUsd * cnyRate;
  const refPriceCny = refDisplayUsd * marginFactor * cnyRate;
  const platformFeeCny = refPriceCny * platformFeeRate;
  const netProfitCny = refPriceCny - costCny - platformFeeCny;
  const grossMarginPct = refPriceCny > 0 ? ((refPriceCny - costCny) / refPriceCny) * 100 : 0;
  const realNetMarginPct = grossMarginPct - platformFeeRate * 100;

  const splitPlans = includeSplits
    ? findCheaperSplitCombos(brandOffers, country, currency, faceValue, inStockList[0]?.calcPayUsd ?? null)
    : [];

  return {
    ok: true,
    generatedAt: data.generatedAt,
    brandMeta: bMeta,
    countryMeta: cMeta,
    faceValue,
    currency,
    rate,
    realUsd,
    cnyRate,
    marginFactor,
    platformFeeRate,
    baseSite: baseSite || "auto",
    matchedBaseOffer: Boolean(matchedBaseOffer),
    refOffer,
    bestOffer,
    inStockTop: inStockList.slice(0, 3),
    outOfStockCount: computed.length - inStockList.length,
    pricing: {
      costUsd: refDisplayUsd,
      costCny,
      refPriceCny,
      platformFeeCny,
      netProfitCny,
      grossMarginPct,
      realNetMarginPct,
    },
    splitPlans,
  };
}
