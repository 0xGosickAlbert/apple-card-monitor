import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, detectBrandSeries, isExcludedCountry, normalizeCountry, roundNum } from "./utils.mjs";
import { fetchExchangeRates } from "./rates.mjs";
import { runCollect } from "./collect.mjs";

const CACHE_FILE = path.join(DATA_DIR, "browser-cache.json");
const PROFILE_DIR = process.env.PW_PROFILE_DIR || "/data/chrome-profile";
const PROXY_URL = process.env.PW_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";
const CHROMIUM_PATH = process.env.PW_CHROMIUM_PATH || "";
const WAIT_HUMAN_SEC = Number(process.env.PW_HUMAN_WAIT_SEC || 0); // 遇人机验证时在 noVNC 停留等待秒数（默认 0 不阻塞其余站点；需要手点过盾时可设 300）

async function loadPlaywright() {
  const candidates = [
    "playwright-core",
    "playwright",
    "/opt/pw/node_modules/playwright-core/index.mjs",
    "/opt/pw/node_modules/playwright/index.mjs",
  ];
  for (const mod of candidates) {
    try {
      const m = await import(mod);
      if (m?.chromium || m?.default?.chromium) return m.default || m;
    } catch {
      // try next
    }
  }
  throw new Error("未找到 playwright-core，请在容器内安装 playwright-core");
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

async function isHumanChallenge(page) {
  const title = await page.title().catch(() => "");
  const body = await page.evaluate(() => (document.body?.innerText || "").slice(0, 1200)).catch(() => "");
  const html = await page.content().catch(() => "");
  return (
    /just a moment|请稍候|attention required|security check|access denied/i.test(title) ||
    /verify you are human|确认您是真人|turnstile|datadome|captcha-delivery|please enable js/i.test(body + " " + html.slice(0, 4000))
  );
}

async function waitForChallengeIfConfigured(page, siteName) {
  if (!(await isHumanChallenge(page))) return true;
  console.warn(`[需要手动过盾] ${siteName} 触发人机验证，请打开 NAS noVNC（:6080/vnc.html）手动点击完成验证`);
  if (WAIT_HUMAN_SEC <= 0) return false;
  const deadline = Date.now() + WAIT_HUMAN_SEC * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    if (!(await isHumanChallenge(page))) {
      console.log(`[过盾成功] ${siteName} 已通过验证，继续采集...`);
      return true;
    }
  }
  console.warn(`[等待超时] ${siteName} 在 ${WAIT_HUMAN_SEC}s 内未完成验证，先跳过本轮`);
  return false;
}

async function browserFetchJson(page, url) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u, { credentials: "include" });
      if (!r.ok) return { ok: false, status: r.status, data: null };
      const data = await r.json();
      return { ok: true, status: r.status, data };
    } catch (e) {
      return { ok: false, status: 0, error: String(e?.message || e) };
    }
  }, url);
}

async function browserFetchText(page, url) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u, { credentials: "include" });
      if (!r.ok) return { ok: false, status: r.status, text: "" };
      const text = await r.text();
      return { ok: true, status: r.status, text };
    } catch (e) {
      return { ok: false, status: 0, text: "", error: String(e?.message || e) };
    }
  }, url);
}

async function main() {
  const { chromium } = await loadPlaywright();
  await fs.mkdir(PROFILE_DIR, { recursive: true });

  console.log(`正在启动 Docker Playwright Chromium（代理: ${PROXY_URL || "直连"}）采集 Kryptomate、Bitrefill 与 Prezzee AU...`);

  const launchOpts = {
    headless: false,
    ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
    viewport: { width: 1366, height: 820 },
    locale: "en-AU",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1366,820",
    ],
    ...(PROXY_URL ? { proxy: { server: PROXY_URL } } : {}),
  };

  const context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  const kmCards = [];
  const brProducts = [];
  const prezzeeAuProducts = [];
  const blockedSites = [];
  const errors = [];

  try {
    // 1. Kryptomate
    const kmPage = context.pages()[0] || (await context.newPage());
    try {
      await kmPage.goto("https://kryptomate.com/zh/gift-cards?query=Apple", { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await kmPage.waitForTimeout(3000);
      if (await waitForChallengeIfConfigured(kmPage, "Kryptomate")) {
        const kmMap = new Map();
        for (const kw of ["Apple", "iTunes", "App Store", "PlayStation", "PSN", "Xbox", "Steam", "Nintendo", "Nintendo eShop", "Uber", "Uber Eats", "Roblox", "Blizzard", "Battle.net"]) {
          const r = await browserFetchJson(kmPage, `https://cryptomate.store/api/v2/home_search?key=${encodeURIComponent(kw)}`);
          if (r.ok) {
            for (const gc of r.data?.data?.gift_cards || []) {
              const key = gc._id || gc.slug || gc.name;
              if (key && !kmMap.has(key)) kmMap.set(key, gc);
            }
          } else {
            errors.push(`KM(${kw}) status ${r.status}`);
          }
        }
        kmCards.push(...kmMap.values());
      } else {
        blockedSites.push("Kryptomate");
      }
    } catch (e) {
      errors.push(`KM: ${e.message}`);
    }

    // 2. Bitrefill
    const brPage = await context.newPage();
    try {
      await brPage.goto("https://www.bitrefill.com/us/en/", { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await brPage.waitForTimeout(2500);
      if (await waitForChallengeIfConfigured(brPage, "Bitrefill")) {
        const slugSet = new Set();
        for (const q of ["apple", "itunes", "app store", "playstation", "psn", "xbox", "steam", "nintendo", "nintendo eshop", "uber", "uber eats", "roblox", "blizzard", "battle.net"]) {
          const r = await browserFetchJson(brPage, `https://www.bitrefill.com/api/omni?q=${encodeURIComponent(q)}&limit=100`);
          if (r.ok) {
            for (const p of r.data?.products || []) {
              const bn = String(p.baseName || "").toLowerCase();
              const nm = String(p.name || "").toLowerCase();
              const id = String(p._id || "").toLowerCase();
              if (/(uber[- ]?one|premium|gametime|game[- ]?time|world[- ]?of[- ]?warcraft|diablo|overwatch|battlefield|battlegrounds|game[- ]?pass|gamepass|ps[- ]?plus|playstation[- ]?plus|playstation[- ]?now|ea[- ]?play|switch[- ]?online|online|membership|family|individual|expansion|ultimate|month|days|points|coins|random|mystery|deck|dlc|bundle|edition|skins)/i.test(id + " " + nm)) {
                continue;
              }
              if (
                bn === "apple" || bn.includes("itunes") || bn.includes("app store") ||
                bn.includes("playstation") || bn.includes("xbox") || bn.includes("steam") || bn.includes("nintendo") || /\buber\b/.test(bn) || bn.includes("roblox") || bn.includes("blizzard") || /battle\.?net/.test(bn) ||
                nm.includes("itunes") || nm.includes("app store") || nm.includes("playstation") ||
                nm.includes("xbox") || nm.includes("steam") || nm.includes("nintendo") || /\buber\b/.test(nm) || nm.includes("roblox") || nm.includes("blizzard") || /battle\.?net/.test(nm) ||
                id.startsWith("apple-") || id.startsWith("itunes-") || id.startsWith("app-store-") ||
                id.startsWith("playstation-") || id.startsWith("psn-") || id.startsWith("xbox-") || id.startsWith("steam-") || id.startsWith("nintendo-") || id.startsWith("uber-") || id.startsWith("roblox-") || id.startsWith("blizzard-") || id.startsWith("battle-net-")
              ) {
                slugSet.add(p._id);
              }
            }
          } else {
            errors.push(`BR omni(${q}) status ${r.status}`);
          }
        }
        const slugs = [...slugSet];
        for (let i = 0; i < slugs.length; i += 6) {
          const batch = slugs.slice(i, i + 6);
          const dets = await Promise.all(
            batch.map(async (slug) => {
              const r = await browserFetchJson(brPage, `https://www.bitrefill.com/api/product/${encodeURIComponent(slug)}?paymentCurrency=USD`);
              return r.ok ? r.data : null;
            })
          );
          for (const d of dets) {
            if (d) brProducts.push(d);
          }
        }
      } else {
        blockedSites.push("Bitrefill");
      }
    } catch (e) {
      errors.push(`BR: ${e.message}`);
    } finally {
      await brPage.close().catch(() => {});
    }

    // 3. Prezzee AU
    const pzPage = await context.newPage();
    try {
      await pzPage.goto("https://prezzee.com.au/en-au/au/store", { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await pzPage.waitForTimeout(2500);
      if (await waitForChallengeIfConfigured(pzPage, "Prezzee AU")) {
        const smRes = await browserFetchText(pzPage, "https://prezzee.com.au/sitemap_store.xml");
        if (smRes.ok) {
          const targetUrls = [];
          for (const m of smRes.text.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
            const u = m[1];
            if (!/\/store\//.test(u)) continue;
            if (!/(apple|itunes|app-store|playstation|psn|xbox|steam|nintendo|eshop|roblox|blizzard|battle-net|(?:^|[\/-])uber(?:[\/-]|$))/i.test(u)) continue;
            if (/(uber[- ]?one|premium|gametime|world[- ]?of[- ]?warcraft|game[- ]?pass|live[- ]?gold|ps[- ]?plus|playstation[- ]?plus|switch[- ]?online|online|membership|family|individual|expansion|ultimate|essential)/i.test(u)) continue;
            targetUrls.push(u);
          }
          for (const pUrl of [...new Set(targetUrls)]) {
            await pzPage.goto(pUrl, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
            await pzPage.waitForTimeout(2000);
            if (!(await waitForChallengeIfConfigured(pzPage, "Prezzee AU"))) {
              blockedSites.push("Prezzee AU");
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
              prezzeeAuProducts.push(prod);
            }
          }
        } else {
          errors.push(`PrezzeeAU sitemap status ${smRes.status}`);
        }
      } else {
        blockedSites.push("Prezzee AU");
      }
    } catch (e) {
      errors.push(`PrezzeeAU: ${e.message}`);
    } finally {
      await pzPage.close().catch(() => {});
    }
  } finally {
    await context.close().catch(() => {});
  }

  if (errors.length) {
    console.warn("浏览器采集告警:", errors);
  }

  const now = new Date().toISOString();
  const rateInfo = await fetchExchangeRates().catch(() => ({ rates: { EUR: 0.9143, GBP: 0.7634, SGD: 1.2907, AUD: 1.52 } }));
  const kmOffers = parseKryptomateOffers(kmCards, now);
  const brOffers = parseBitrefillOffers(brProducts, now);
  const pzAuOffers = parsePrezzeeAuOffers(prezzeeAuProducts, rateInfo.rates || {}, now);

  await fs.mkdir(DATA_DIR, { recursive: true });
  let prevCache = { sites: {} };
  try {
    prevCache = JSON.parse(await fs.readFile(CACHE_FILE, "utf8"));
  } catch {
    // ignore first run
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
  }

  console.log(
    `Docker 浏览器采集完成: Kryptomate ${kmCards.length} 国 / ${kmOffers.length} 条 | Bitrefill ${brProducts.length} 国 / ${brOffers.length} 条 | Prezzee AU ${pzAuOffers.length} 条`
  );

  if (!process.argv.includes("--only-cache")) {
    await runCollect();
  }

  if (blockedSites.length) {
    console.warn(`[待人工过盾] ${[...new Set(blockedSites)].join(", ")}`);
    process.exit(2);
  }
}

main().catch((err) => {
  console.error("sync-browser-playwright 执行失败:", err);
  process.exit(1);
});
