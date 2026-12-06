import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DATA_DIR, detectBrandSeries, isExcludedCountry, normalizeCountry, roundNum } from "./utils.mjs";
import { fetchExchangeRates } from "./rates.mjs";
import { runCollect } from "./collect.mjs";

const CACHE_FILE = path.join(DATA_DIR, "browser-cache.json");
const TMP_RESULT_FILE = path.join(os.tmpdir(), "apple-monitor-browser-sync.json");

function runEgoBrowserScript(scriptCode) {
  return new Promise((resolve, reject) => {
    const child = spawn("ego-browser", ["nodejs"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.write(scriptCode);
    child.stdin.end();
  });
}

function parseKryptomateOffers(giftCards, now) {
  const offers = [];
  for (const gc of giftCards || []) {
    const brand = detectBrandSeries(gc.name);
    if (!brand) continue;
    const isActive = String(gc.status || "ACTIVE").toUpperCase() === "ACTIVE";
    const country = normalizeCountry(gc.countryCode || gc.countries?.[0], gc.name);
    if (isExcludedCountry(country, brand)) continue;
    const url = gc.slug
      ? `https://kryptomate.com/zh/gift-cards/${gc.slug}`
      : "https://kryptomate.com/zh/gift-cards";

    for (const item of gc.items || []) {
      const currency = String(item.currencyCode || gc.currency || "USD").toUpperCase();
      const minFV = Number(item.minValue);
      const maxFV = Number(item.maxValue);
      const price = Number(item.price);
      const rate = Number(item.exchangeRate);

      if (!(minFV > 0)) continue;

      if (item.valueType !== "fixed_denomination" && maxFV > minFV) {
        const unitPayUsd = rate > 0 ? rate : (price > 0 ? price / minFV : null);
        if (!(unitPayUsd > 0)) continue;
        offers.push({
          siteId: "kryptomate",
          siteName: "Kryptomate",
          brand,
          country,
          currency,
          type: "range",
          faceValue: null,
          minFaceValue: roundNum(minFV, 2),
          maxFaceValue: roundNum(maxFV, 2),
          step: 1,
          payUsd: null,
          unitPayUsd: roundNum(unitPayUsd, 6),
          inStock: isActive,
          url,
          updatedAt: now,
        });
      } else {
        const payUsd = price > 0 ? price : (rate > 0 ? minFV * rate : null);
        if (!(payUsd > 0)) continue;
        offers.push({
          siteId: "kryptomate",
          siteName: "Kryptomate",
          brand,
          country,
          currency,
          type: "fixed",
          faceValue: roundNum(minFV, 2),
          minFaceValue: null,
          maxFaceValue: null,
          step: 1,
          payUsd: roundNum(payUsd, 4),
          unitPayUsd: null,
          inStock: isActive,
          url,
          updatedAt: now,
        });
      }
    }
  }
  return offers;
}

function parseBitrefillOffers(products, now) {
  const offers = [];
  for (const det of products || []) {
    if (!det) continue;
    const brand = detectBrandSeries(det.name || det.baseName);
    if (!brand) continue;
    const country = normalizeCountry(det.countryCode || det.countries?.[0], det.name);
    if (isExcludedCountry(country, brand)) continue;
    const currency = String(det.currency || "USD").toUpperCase();
    const inStock = !det.outOfStock;
    const url = `https://www.bitrefill.com/${country.toLowerCase()}/en/gift-cards/${det.slug}/`;

    for (const pkg of det.packages || []) {
      const fv = Number(pkg.amount ?? pkg.value);
      const usd = Number(
        (pkg.prices?.USDT ? pkg.prices.USDT / 1e6 : 0) ||
        (pkg.prices?.USDC ? pkg.prices.USDC / 1e6 : 0) ||
        pkg.usdPrice ||
        (pkg.prices?.USD ? pkg.prices.USD / 100 : 0)
      );
      if (!(fv > 0) || !(usd > 0)) continue;

      offers.push({
        siteId: "bitrefill",
        siteName: "Bitrefill",
        brand,
        country,
        currency,
        type: "fixed",
        faceValue: roundNum(fv, 2),
        minFaceValue: null,
        maxFaceValue: null,
        step: 1,
        payUsd: roundNum(usd, 4),
        unitPayUsd: null,
        inStock,
        url,
        updatedAt: now,
      });
    }

    const r = det.range || (Array.isArray(det.rangedPackages) ? det.rangedPackages[0] : null);
    if (r && Number(r.min) > 0 && Number(r.max) > Number(r.min)) {
      const minFV = Number(r.min);
      const maxFV = Number(r.max);
      const minUsd = Number(
        (r.prices?.USDT ? r.prices.USDT / 1e6 : 0) ||
        (r.prices?.USDC ? r.prices.USDC / 1e6 : 0) ||
        r.minUsdPrice ||
        (r.prices?.USD ? r.prices.USD / 100 : 0)
      );
      const unitPayUsd = minUsd > 0 ? minUsd / minFV : null;
      if (unitPayUsd > 0) {
        offers.push({
          siteId: "bitrefill",
          siteName: "Bitrefill",
          brand,
          country,
          currency,
          type: "range",
          faceValue: null,
          minFaceValue: roundNum(minFV, 2),
          maxFaceValue: roundNum(maxFV, 2),
          step: Number(r.step) || 1,
          payUsd: null,
          unitPayUsd: roundNum(unitPayUsd, 6),
          inStock,
          url,
          updatedAt: now,
        });
      }
    }
  }
  return offers;
}

function parsePrezzeeAuOffers(products, rates, now) {
  const bestMap = new Map();
  const audRateDefault = Number(rates?.AUD) || 1.52;

  for (const prod of products || []) {
    if (!prod) continue;
    const title = String(prod.displayName || prod.name || "").trim();
    const brand = detectBrandSeries(title);
    if (!brand || isExcludedCountry("AU", brand)) continue;

    const prodInStock =
      prod.stockAvailable !== false &&
      String(prod.status || "available").toLowerCase() === "available";
    const url = prod.url || `https://prezzee.com.au/en-au/au/store/${prod.slug || ""}`;

    for (const d of prod.denominations || []) {
      const fv = Number(d?.amount);
      const fvCur = String(d?.currency || "AUD").toUpperCase();
      const priceVal = Number(d?.price ?? d?.amount);
      const priceCur = String(d?.priceCurrency || fvCur).toUpperCase();
      if (!(fv > 0) || !(priceVal > 0)) continue;

      const fvRate = fvCur === "USD" ? 1 : Number(rates?.[fvCur]) || (fvCur === "AUD" ? audRateDefault : 0);
      const payRate = priceCur === "USD" ? 1 : Number(rates?.[priceCur]) || (priceCur === "AUD" ? audRateDefault : 0);
      if (!(fvRate > 0) || !(payRate > 0)) continue;

      const payUsd = priceVal / payRate;
      const officialUsd = fv / fvRate;
      const ratio = payUsd / officialUsd;
      if (ratio < 0.5 || ratio > 1.85) continue;

      const inStock = prodInStock && !/out_?of_?stock|unavailable/i.test(String(d?.stockLevelStatus || ""));
      const dedupKey = `${brand}|AU|${fvCur}|${fv}`;
      const existing = bestMap.get(dedupKey);
      if (existing) {
        if (existing.inStock && !inStock) continue;
        if (existing.inStock === inStock && payUsd >= existing.payUsd) continue;
      }

      bestMap.set(dedupKey, {
        siteId: "prezzee_au",
        siteName: "Prezzee AU",
        paymentType: "fiat",
        brand,
        country: "AU",
        currency: fvCur,
        type: "fixed",
        faceValue: roundNum(fv, 2),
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
  }

  return [...bestMap.values()];
}

async function main() {
  console.log("正在启动 ego-browser 采集 Kryptomate、Bitrefill 与 Prezzee AU 全球礼品卡...");
  await fs.rm(TMP_RESULT_FILE, { force: true }).catch(() => {});

  const browserScript = `
const fs = await import("node:fs/promises");
const TMP_FILE = ${JSON.stringify(TMP_RESULT_FILE)};
const task = await taskSpace("apple-monitor-sync-" + Date.now());
const page = task.page("p1");
const out = { handoff: null, kmCards: [], brProducts: [], prezzeeAuProducts: [], errors: [] };

async function isCfChallenge(targetPage = page) {
  const title = await targetPage.title().catch(() => "");
  const snap = await targetPage.snapshot().catch(() => "");
  return /just a moment|请稍候|attention required|security check/i.test(title) ||
    /verify you are human|确认您是真人|turnstile|captcha-delivery|datadome/i.test(snap);
}

// 1. 采集 Kryptomate
try {
  await page.goto("https://kryptomate.com/zh/gift-cards?query=Apple", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(2500);
  if (await isCfChallenge(page)) {
    await task.handOff();
    out.handoff = { site: "Kryptomate", spaceId: task.spaceId };
    await fs.writeFile(TMP_FILE, JSON.stringify(out), "utf8");
    console.log("HANDOFF_KRYPTOMATE");
    process.exit(0);
  }
  const kmMap = new Map();
  for (const kw of ["Apple", "iTunes", "App Store", "PlayStation", "PSN", "Xbox", "Steam", "Nintendo", "Nintendo eShop", "Uber", "Uber Eats", "Roblox", "Blizzard", "Battle.net"]) {
    const kmRes = await page.fetch("https://cryptomate.store/api/v2/home_search?key=" + encodeURIComponent(kw), { timeout: 15000 });
    if (kmRes.ok) {
      const kmJson = JSON.parse(kmRes.body);
      for (const gc of kmJson?.data?.gift_cards || []) {
        const key = gc._id || gc.slug || gc.name;
        if (key && !kmMap.has(key)) kmMap.set(key, gc);
      }
    } else {
      out.errors.push("KM(" + kw + ") status " + kmRes.status);
    }
  }
  out.kmCards = [...kmMap.values()];
} catch (e) {
  out.errors.push("KM: " + e.message);
}

// 2. 采集 Bitrefill（使用独立新页避免上一页未完成状态造成 null origin CORS）
try {
  const brPage = await task.newPage();
  await brPage.goto("https://www.bitrefill.com/us/en/", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
  let brUrl = await brPage.url().catch(() => "");
  if (!/bitrefill\.com/i.test(brUrl)) {
    await brPage.goto("https://www.bitrefill.com/us/en/gift-cards/apple-usa/", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
    brUrl = await brPage.url().catch(() => "");
  }
  await brPage.waitForTimeout(2000);
  if (!/bitrefill\.com/i.test(brUrl)) {
    out.errors.push("BR 导航未到达 bitrefill.com (当前: " + brUrl + ")");
  } else if (await isCfChallenge(brPage)) {
    await task.handOff();
    out.handoff = { site: "Bitrefill", spaceId: task.spaceId };
    await fs.writeFile(TMP_FILE, JSON.stringify(out), "utf8");
    console.log("HANDOFF_BITREFILL");
    process.exit(0);
  } else {
    const slugSet = new Set();
    for (const q of ["apple", "itunes", "app store", "playstation", "psn", "xbox", "steam", "nintendo", "nintendo eshop", "uber", "uber eats", "roblox", "blizzard", "battle.net"]) {
      const omniRes = await brPage.fetch("https://www.bitrefill.com/api/omni?q=" + encodeURIComponent(q) + "&limit=100", { timeout: 15000 });
      if (omniRes.ok) {
        const oj = JSON.parse(omniRes.body);
        for (const p of oj.products || []) {
          const bn = String(p.baseName || "").toLowerCase();
          const nm = String(p.name || "").toLowerCase();
          const id = String(p._id || "").toLowerCase();
          const isExcludedItem = /(uber[- ]?one|premium|gametime|game[- ]?time|world[- ]?of[- ]?warcraft|diablo|overwatch|battlefield|battlegrounds|game[- ]?pass|gamepass|ps[- ]?plus|playstation[- ]?plus|playstation[- ]?now|ea[- ]?play|switch[- ]?online|online|membership|family|individual|expansion|ultimate|month|days|points|coins|random|mystery|deck|dlc|bundle|edition|skins)/i.test(id + " " + nm);
          if (isExcludedItem) continue;
          if (
            bn === "apple" ||
            bn.includes("itunes") ||
            bn.includes("app store") ||
            bn.includes("playstation") ||
            bn.includes("xbox") ||
            bn.includes("steam") ||
            bn.includes("nintendo") ||
            /\buber\b/.test(bn) ||
            bn.includes("roblox") ||
            bn.includes("blizzard") ||
            /battle\.?net/.test(bn) ||
            nm.includes("itunes") ||
            nm.includes("app store") ||
            nm.includes("playstation") ||
            nm.includes("xbox") ||
            nm.includes("steam") ||
            nm.includes("nintendo") ||
            /\buber\b/.test(nm) ||
            nm.includes("roblox") ||
            nm.includes("blizzard") ||
            /battle\.?net/.test(nm) ||
            id.startsWith("apple-") ||
            id.startsWith("itunes-") ||
            id.startsWith("app-store-") ||
            id.startsWith("playstation-") ||
            id.startsWith("psn-") ||
            id.startsWith("xbox-") ||
            id.startsWith("steam-") ||
            id.startsWith("nintendo-") ||
            id.startsWith("uber-") ||
            id.startsWith("roblox-") ||
            id.startsWith("blizzard-") ||
            id.startsWith("battle-net-")
          ) {
            slugSet.add(p._id);
          }
        }
      } else {
        out.errors.push("BR omni(" + q + ") status " + omniRes.status);
      }
    }
    const slugs = [...slugSet];
    for (let i = 0; i < slugs.length; i += 6) {
      const batch = slugs.slice(i, i + 6);
      const dets = await Promise.all(
        batch.map(async (slug) => {
          try {
            const r = await brPage.fetch("https://www.bitrefill.com/api/product/" + encodeURIComponent(slug) + "?paymentCurrency=USD", { timeout: 12000 });
            return r.ok ? JSON.parse(r.body) : null;
          } catch {
            return null;
          }
        })
      );
      for (const d of dets) {
        if (d) out.brProducts.push(d);
      }
    }
  }
} catch (e) {
  out.errors.push("BR: " + e.message);
}

// 3. 采集 Prezzee AU（澳区官方数字卡；动态扫描 sitemap_store.xml，遇到人机盾先保存前序快照再交回）
try {
  const pzPage = await task.newPage();
  await pzPage.goto("https://prezzee.com.au/en-au/au/store", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
  await pzPage.waitForTimeout(2000);
  if (await isCfChallenge(pzPage)) {
    await task.handOff();
    out.handoff = { site: "Prezzee AU", spaceId: task.spaceId };
    await fs.writeFile(TMP_FILE, JSON.stringify(out), "utf8");
    console.log("HANDOFF_PREZZEE_AU");
    process.exit(0);
  }
  const smRes = await pzPage.fetch("https://prezzee.com.au/sitemap_store.xml", { timeout: 15000 });
  if (smRes.ok) {
    const targetUrls = [];
    for (const m of smRes.body.matchAll(/<loc>([^<]+)<\\/loc>/gi)) {
      const u = m[1];
      if (!/\\/store\\//.test(u)) continue;
      if (!/(apple|itunes|app-store|playstation|psn|xbox|steam|nintendo|eshop|roblox|blizzard|battle-net|(?:^|[\/-])uber(?:[\/-]|$))/i.test(u)) continue;
      if (/(uber[- ]?one|premium|gametime|world[- ]?of[- ]?warcraft|game[- ]?pass|live[- ]?gold|ps[- ]?plus|playstation[- ]?plus|switch[- ]?online|online|membership|family|individual|expansion|ultimate|essential)/i.test(u)) continue;
      targetUrls.push(u);
    }
    let pzBlocked = false;
    for (const pUrl of [...new Set(targetUrls)]) {
      await pzPage.goto(pUrl, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
      await pzPage.waitForTimeout(1800);
      if (await isCfChallenge(pzPage)) {
        pzBlocked = true;
        break;
      }
      const prod = await pzPage.evaluate((curUrl) => {
        const qs = window.__HYDRATION_STATE__?.queryClient?.queries || [];
        const p = qs.find((q) => q?.state?.data?.product)?.state?.data?.product;
        if (!p) return null;
        return {
          url: curUrl,
          slug: p.slug || "",
          name: p.name || "",
          displayName: p.displayName || "",
          status: p.status || "available",
          stockAvailable: p.stockAvailable !== false,
          denominations: Array.isArray(p.denominations) ? p.denominations : [],
        };
      }, pUrl).catch(() => null);
      if (prod && prod.denominations.length) {
        out.prezzeeAuProducts.push(prod);
      }
    }
    if (pzBlocked) {
      await task.handOff();
      out.handoff = { site: "Prezzee AU", spaceId: task.spaceId };
      await fs.writeFile(TMP_FILE, JSON.stringify(out), "utf8");
      console.log("HANDOFF_PREZZEE_AU");
      process.exit(0);
    }
  } else {
    out.errors.push("PrezzeeAU sitemap status " + smRes.status);
  }
} catch (e) {
  out.errors.push("PrezzeeAU: " + e.message);
}

await task.finish({ keep: [] });
await fs.writeFile(TMP_FILE, JSON.stringify(out), "utf8");
console.log("SYNC_BROWSER_OK", { km: out.kmCards.length, br: out.brProducts.length, pzAu: out.prezzeeAuProducts.length });
`;

  const res = await runEgoBrowserScript(browserScript);
  let payload;
  try {
    payload = JSON.parse(await fs.readFile(TMP_RESULT_FILE, "utf8"));
  } catch {
    console.error("ego-browser 未写出结果文件:\n", res.stdout, "\n", res.stderr);
    process.exit(1);
  }
  await fs.rm(TMP_RESULT_FILE, { force: true }).catch(() => {});

  if (payload.errors?.length) {
    console.warn("浏览器采集告警:", payload.errors);
  }

  const now = new Date().toISOString();
  const rateInfo = await fetchExchangeRates().catch(() => ({ rates: { EUR: 0.9143, GBP: 0.7634, SGD: 1.2907, AUD: 1.52 } }));
  const kmOffers = parseKryptomateOffers(payload.kmCards, now);
  const brOffers = parseBitrefillOffers(payload.brProducts, now);
  const pzAuOffers = parsePrezzeeAuOffers(payload.prezzeeAuProducts, rateInfo.rates || {}, now);

  await fs.mkdir(DATA_DIR, { recursive: true });
  let prevCache = { sites: {} };
  try {
    prevCache = JSON.parse(await fs.readFile(CACHE_FILE, "utf8"));
  } catch {
    // 忽略首次不存在
  }

  if (kmOffers.length || brOffers.length || pzAuOffers.length) {
    const prevSites = { ...(prevCache.sites || {}) };
    delete prevSites.loaded;
    const nextCache = {
      updatedAt: now,
      sites: {
        ...prevSites,
        ...(kmOffers.length ? { kryptomate: { updatedAt: now, offers: kmOffers } } : {}),
        ...(brOffers.length ? { bitrefill: { updatedAt: now, offers: brOffers } } : {}),
        ...(pzAuOffers.length ? { prezzee_au: { updatedAt: now, offers: pzAuOffers } } : {}),
      },
    };
    await fs.writeFile(CACHE_FILE, JSON.stringify(nextCache), "utf8");
    console.log(
      `浏览器采集完成: Kryptomate ${payload.kmCards?.length || 0} 国 / ${kmOffers.length} 条 | Bitrefill ${payload.brProducts?.length || 0} 国 / ${brOffers.length} 条 | Prezzee AU ${pzAuOffers.length} 条`
    );
  }

  if (payload.handoff) {
    console.error(
      `\n[需要手动过盾] ${payload.handoff.site} 触发了人机验证（ego-browser 空间 #${payload.handoff.spaceId} 已切换给您），请在浏览器中点击完成验证后重新运行 npm run sync:browser。`
    );
    process.exit(2);
  }

  if (!process.argv.includes("--only-cache")) {
    await runCollect();
  }
}

main().catch((err) => {
  console.error("sync-browser 执行失败:", err);
  process.exit(1);
});
