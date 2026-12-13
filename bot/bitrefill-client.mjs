import http from "node:http";
import https from "node:https";
import { isIPv4 } from "node:net";
import tls from "node:tls";
import { detectBrandSeries, normalizeCountry } from "../scripts/utils.mjs";

const DEFAULT_API_BASE = "https://api.bitrefill.com/v2";

// 品牌对应的检索关键词（优先覆盖主流国家商品）
const BRAND_SEARCH_QUERIES = {
  apple: ["apple", "itunes"],
  playstation: ["playstation"],
  xbox: ["xbox"],
  steam: ["steam"],
  nintendo: ["nintendo"],
  uber: ["uber"],
  roblox: ["roblox"],
  blizzard: ["blizzard", "battle.net"],
};

// 已实测验证的主力国家 Apple 直达 product_id，命中可省去首次 2 次 /products/search 请求
const KNOWN_PRODUCT_SLUGS = {
  apple: {
    AT: "apple-austria",
    IE: "apple-ireland",
    GB: "apple-united-kingdom",
    DE: "itunes-germany",
    FR: "apple-france",
    ES: "apple-spain",
    IT: "itunes-italy",
    NL: "itunes-netherlands",
    BE: "itunes-belgium",
    PT: "apple-portugal",
    FI: "itunes-finland",
    PL: "apple-poland",
    NO: "apple-norway",
    JP: "itunes-japan",
    TR: "itunes-turkey",
    AE: "apple-united-arab-emirates",
    SA: "apple-gift-card-sa",
    ID: "apple-itunes-indonesia",
    IN: "app-store-and-itunes-inr-india",
    BR: "app-store-and-itunes-brazil",
    MX: "app-store-and-itunes-mexico",
    CN: "app-store-and-itunes-cn",
  },
};

const SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseProxy(url) {
  try {
    const proxy = new URL(url);
    if (!["http:", "https:"].includes(proxy.protocol) || proxy.pathname !== "/" ||
        proxy.search || proxy.hash || proxy.port === "0") return null;
    decodeURIComponent(proxy.username);
    decodeURIComponent(proxy.password);
    return proxy;
  } catch {
    return null;
  }
}

export function describeProxy(url) {
  const proxy = parseProxy(url);
  return proxy ? proxy.origin : "";
}

export function validateProxies(proxy, proxy2, requireBoth) {
  const routes = [proxy, proxy2].map((url, index) => {
    if (!url && !requireBoth) return null;
    const parsed = parseProxy(url);
    if (!parsed) throw new Error(`请为账号${index + 1}设置有效的 HTTP(S) 代理`);
    return parsed;
  });
  if (routes[0] && routes[0].href === routes[1]?.href) {
    throw new Error("两个账号不能使用同一个代理配置");
  }
}

// 复用付款的 CONNECT 实现。探测请求绝不携带 Bitrefill 的认证头或订单信息。
export async function checkProxyExits(proxy, proxy2, request = requestViaProxy) {
  validateProxies(proxy, proxy2, true);
  const ips = await Promise.all([proxy, proxy2].map(async (proxyUrl, i) => {
    try {
      const res = await request({ url: "https://api.ipify.org/", proxyUrl, timeoutMs: 8000 });
      const ip = res.text.trim();
      if (res.status === 200 && isIPv4(ip)) return ip;
    } catch {
      // 不转发可能带有代理凭据的底层错误。
    }
    throw new Error(`账号${i + 1} 出口 IP 检测失败，请检查代理和 ipify 连通性`);
  }));
  if (ips[0] === ips[1]) throw new Error("两个代理的出口 IP 相同，请更换固定节点");
  return ips;
}

/**
 * 零外部依赖 HTTP/HTTPS 请求封装（支持独立 HTTP CONNECT 代理，不干扰微信容器网络）
 */
function requestViaProxy({ url, method = "GET", headers = {}, body = null, proxyUrl, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const proxy = parseProxy(proxyUrl);
    if (!proxy) return reject(new Error("无效的 HTTP(S) 代理地址"));
    const targetPort = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);

    let settled = false;
    let tunnel;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tunnel?.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    const proxyHeaders = {
      Host: `${target.hostname}:${targetPort}`,
    };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      ).toString("base64");
      proxyHeaders["Proxy-Authorization"] = `Basic ${auth}`;
    }

    const transport = proxy.protocol === "https:" ? https : http;
    const connectReq = transport.request({
      host: proxy.hostname.replace(/^\[|\]$/g, ""),
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
    });

    const timer = setTimeout(() => {
      try {
        connectReq.destroy();
      } catch {
        // ignore
      }
      finish(new Error(`代理请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    connectReq.on("error", (err) => finish(new Error(`代理连接失败: ${err.message}`)));

    connectReq.on("connect", (res, socket) => {
      if (settled) return socket.destroy();
      tunnel = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`));
        return;
      }

      const sendRequest = (stream) => {
        const reqHeaders = { ...headers };
        const bodyBuf = body !== null && body !== undefined ? Buffer.from(body, "utf8") : null;
        if (bodyBuf && !reqHeaders["Content-Length"]) {
          reqHeaders["Content-Length"] = String(bodyBuf.length);
        }

        const mod = target.protocol === "https:" ? https : http;
        const req = mod.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method,
            headers: reqHeaders,
            createConnection: () => stream,
          },
          (resp) => {
            const chunks = [];
            resp.on("data", (c) => chunks.push(c));
            resp.on("end", () => {
              const rawText = Buffer.concat(chunks).toString("utf8");
              finish(null, {
                status: resp.statusCode || 0,
                headers: resp.headers,
                text: rawText,
              });
            });
            resp.on("error", (err) => finish(err));
          }
        );

        req.on("error", (err) => finish(err));
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      };

      if (target.protocol === "https:") {
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
        });
        tlsSocket.on("error", (err) => finish(new Error(`TLS 握手失败: ${err.message}`)));
        sendRequest(tlsSocket);
      } else {
        sendRequest(socket);
      }
    });

    connectReq.end();
  });
}

async function requestDirect({ url, method = "GET", headers = {}, body = null, timeoutMs = 15000 }) {
  const res = await fetch(url, {
    method,
    headers,
    body: body !== null && body !== undefined ? body : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const outHeaders = {};
  res.headers.forEach((v, k) => {
    outHeaders[k.toLowerCase()] = v;
  });
  return { status: res.status, headers: outHeaders, text };
}

export class BitrefillApiError extends Error {
  constructor(message, { status = 0, errorCode = "", raw = null } = {}) {
    super(message);
    this.name = "BitrefillApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.raw = raw;
  }
}

/**
 * 精准解析 Bitrefill 账单实付金额与币种（优先 USD，并正确处理 BTC 聪整数）
 */
export function extractInvoicePayment(invoice) {
  const pay = invoice?.payment || {};
  const rawCur = String(pay.currency || "USD").toUpperCase();
  const priceUsd = Number(pay.price_usd);

  if (Number.isFinite(priceUsd) && priceUsd > 0) {
    return { price: priceUsd, currency: "USD", rawCurrency: rawCur };
  }

  const amountNum = Number(pay.amount);
  if (Number.isFinite(amountNum) && amountNum > 0) {
    return { price: amountNum, currency: rawCur, rawCurrency: rawCur };
  }

  let priceNum = Number(pay.price ?? 0);
  const decimals = Number(pay.decimals);
  if (
    rawCur === "BTC" &&
    Number.isFinite(priceNum) &&
    Number.isInteger(priceNum) &&
    priceNum >= 1 &&
    decimals === 8
  ) {
    priceNum = priceNum / 1e8;
  }
  return { price: Number.isFinite(priceNum) ? priceNum : 0, currency: rawCur, rawCurrency: rawCur };
}

const CURRENCY_MINOR_DECIMALS = {
  USD: 2,
  EUR: 2,
  BTC: 8,
  XBT: 8,
};

function normalizeMinorBalance(rawVal, currency, itemDecimals, topDecimals, topCurrency, hasMinorUnits) {
  const num = Number(rawVal ?? 0);
  if (!Number.isFinite(num)) return 0;
  if (!hasMinorUnits) return num;
  const cur = String(currency || "").toUpperCase();
  let dec = null;
  if (Number.isInteger(itemDecimals) && itemDecimals >= 0) {
    dec = itemDecimals;
  } else if (cur && cur === topCurrency && Number.isInteger(topDecimals) && topDecimals >= 0) {
    dec = topDecimals;
  } else if (Object.prototype.hasOwnProperty.call(CURRENCY_MINOR_DECIMALS, cur)) {
    dec = CURRENCY_MINOR_DECIMALS[cur];
  } else if (Number.isInteger(topDecimals) && topDecimals >= 0) {
    dec = topDecimals;
  }
  if (!dec) return num;
  return Number((num / 10 ** dec).toFixed(dec));
}

export class BitrefillClient {
  constructor(cfg = {}) {
    this.apiBase = (cfg.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.apiKey = (cfg.apiKey || "").trim();
    this.apiId = (cfg.apiId || "").trim();
    this.apiSecret = (cfg.apiSecret || "").trim();
    this.proxy = (cfg.proxy || "").trim();
    this.requireProxy = Boolean(cfg.apiKey2 || (cfg.apiId2 && cfg.apiSecret2));
    this.timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 15000);
    this.cacheTtlMs = Math.max(60000, Number(cfg.cacheTtlMs) || 60 * 60 * 1000);

    // 品牌商品列表缓存：brand -> { fetchedAt, items: [...] }
    this._brandCache = new Map();
    // 商品详情缓存（默认 30 分钟，减少重复往返；下单时 Bitrefill 服务端会实时校验库存）
    this._detailCache = new Map();
    this.detailTtlMs = Math.max(60000, Number(cfg.detailTtlMs) || 30 * 60 * 1000);
    // 余额短缓存（供预下单并发复用，扣款后自动失效）
    this._balanceCache = null;
  }

  /**
   * 运行期热更新 API 密钥与独立代理配置（供管理后台免改 .env 保存后立即生效）
   */
  updateConfig(cfg = {}) {
    if (cfg.apiBase !== undefined && String(cfg.apiBase).trim()) {
      this.apiBase = String(cfg.apiBase).trim().replace(/\/+$/, "");
    }
    if (cfg.apiKey !== undefined) this.apiKey = String(cfg.apiKey || "").trim();
    if (cfg.apiId !== undefined) this.apiId = String(cfg.apiId || "").trim();
    if (cfg.apiSecret !== undefined) this.apiSecret = String(cfg.apiSecret || "").trim();
    if (cfg.proxy !== undefined) this.proxy = String(cfg.proxy || "").trim();
    if (cfg.apiKey2 !== undefined || cfg.apiId2 !== undefined) {
      this.requireProxy = Boolean(cfg.apiKey2 || (cfg.apiId2 && cfg.apiSecret2));
    }
    this._brandCache.clear();
    this._detailCache.clear();
    this._balanceCache = null;
  }

  isConfigured() {
    return Boolean(this.apiKey || (this.apiId && this.apiSecret));
  }

  getAuthMode() {
    if (this.apiId && this.apiSecret) return "business_basic";
    if (this.apiKey) return "personal_bearer";
    return "unconfigured";
  }

  _buildHeaders() {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.apiId && this.apiSecret) {
      const token = Buffer.from(`${this.apiId}:${this.apiSecret}`).toString("base64");
      headers.Authorization = `Basic ${token}`;
    } else if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    } else {
      throw new BitrefillApiError("未配置 BITREFILL_API_KEY（或 Business API 凭证）", {
        errorCode: "not_configured",
      });
    }
    return headers;
  }

  async _request(endpoint, { method = "GET", body = null, timeoutMs = null, retries = null } = {}) {
    const proxyUrl = this.proxy;
    if (this.requireProxy && !proxyUrl) {
      throw new BitrefillApiError("双账号模式下请先配置本账号的代理", { errorCode: "proxy_required" });
    }
    const url = `${this.apiBase}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const headers = this._buildHeaders();
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const effectiveTimeout = timeoutMs || this.timeoutMs;
    // 仅 GET 允许自动重试，POST 写操作严禁盲目重试以防重复下单/扣款
    const maxAttempts = retries !== null ? retries : method === "GET" ? 2 : 1;

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const resp = proxyUrl
          ? await requestViaProxy({
              url,
              method,
              headers,
              body: payload,
              proxyUrl,
              timeoutMs: effectiveTimeout,
            })
          : await requestDirect({
              url,
              method,
              headers,
              body: payload,
              timeoutMs: effectiveTimeout,
            });

        let parsed = null;
        try {
          parsed = resp.text ? JSON.parse(resp.text) : {};
        } catch {
          parsed = { message: resp.text.slice(0, 300) };
        }

        if (resp.status >= 200 && resp.status < 300) {
          return parsed;
        }

        const errObj = parsed?.error && typeof parsed.error === "object" ? parsed.error : null;
        const errorCode = String(
          parsed?.error_code || errObj?.status || (typeof parsed?.error === "string" ? parsed.error : "")
        ).trim();
        const msg = String(errObj?.message || parsed?.message || `HTTP ${resp.status}`).trim();
        const apiErr = new BitrefillApiError(msg, {
          status: resp.status,
          errorCode,
          raw: parsed,
        });

        // 4xx 业务错误直接抛出不重试；5xx 且为 GET 时重试一次
        if (resp.status >= 500 && attempt < maxAttempts) {
          lastErr = apiErr;
          await SLEEP(800);
          continue;
        }
        throw apiErr;
      } catch (err) {
        if (err instanceof BitrefillApiError) {
          throw err;
        }
        lastErr = err;
        if (attempt < maxAttempts) {
          await SLEEP(800);
          continue;
        }
        throw new BitrefillApiError(`Bitrefill 网络请求失败: ${err.message}`, {
          errorCode: "network_error",
        });
      }
    }
    throw lastErr || new BitrefillApiError("未知请求错误");
  }

  async ping() {
    return this._request("/ping");
  }

  async getBalance({ maxAgeMs = 0, preferredCurrency = "USD" } = {}) {
    const now = Date.now();
    const targetCur = String(preferredCurrency || "USD").toUpperCase();
    if (
      maxAgeMs > 0 &&
      this._balanceCache &&
      this._balanceCache.preferredCurrency === targetCur &&
      now - this._balanceCache.fetchedAt < maxAgeMs
    ) {
      return this._balanceCache.data;
    }
    const res = await this._request("/accounts/balance");
    const d = res?.data || {};
    const topCurrency = String(d.currency || "USD").toUpperCase();
    const topDecimals = Number.isInteger(d.decimals) ? d.decimals : null;
    // Bitrefill v2 /accounts/balance 带 decimals 字段时，balance 与 balances[] 均为最小货币单位整数（USD=美分/100，BTC=聪/1e8）
    const hasMinorUnits = topDecimals !== null;

    const list = Array.isArray(d.balances)
      ? d.balances.map((b) => {
          const cur = String(b.currency || "").toUpperCase();
          return {
            currency: cur,
            balance: normalizeMinorBalance(
              b.balance,
              cur,
              Number.isInteger(b.decimals) ? b.decimals : null,
              topDecimals,
              topCurrency,
              hasMinorUnits
            ),
            primary: Boolean(b.primary),
          };
        })
      : [];

    const primaryItem = list.find((b) => b.primary) || {
      currency: topCurrency,
      balance: normalizeMinorBalance(
        d.balance,
        topCurrency,
        topDecimals,
        topDecimals,
        topCurrency,
        hasMinorUnits
      ),
      primary: true,
    };

    const preferredItem = list.find((b) => b.currency === targetCur);
    const chosen = preferredItem || primaryItem;
    const otherBalances = list.filter((b) => b.currency !== chosen.currency && b.balance > 0);

    const info = {
      balance: Number(chosen.balance ?? 0),
      currency: String(chosen.currency || targetCur).toUpperCase(),
      primaryCurrency: primaryItem.currency,
      primaryBalance: Number(primaryItem.balance ?? 0),
      balances: list,
      otherBalances,
      raw: d,
    };
    this._balanceCache = { fetchedAt: now, preferredCurrency: targetCur, data: info };
    return info;
  }

  async getProductDetail(productId, { forceFresh = false } = {}) {
    const now = Date.now();
    const cached = this._detailCache.get(productId);
    if (!forceFresh && cached && now - cached.fetchedAt < this.detailTtlMs) {
      return cached.data;
    }
    const res = await this._request(`/products/${encodeURIComponent(productId)}`);
    const data = res?.data;
    if (!data) {
      throw new BitrefillApiError(`商品 ${productId} 返回为空`, { errorCode: "not_found" });
    }
    this._detailCache.set(productId, { fetchedAt: now, data });
    return data;
  }

  async _fetchBrandCatalog(brand) {
    const now = Date.now();
    const cached = this._brandCache.get(brand);
    if (cached && now - cached.fetchedAt < this.cacheTtlMs) {
      return cached.items;
    }

    const queries = BRAND_SEARCH_QUERIES[brand] || [brand];
    const byId = new Map();

    // 多关键词并发搜索，大幅缩短首次目录拉取耗时
    const responses = await Promise.all(
      queries.map((q) =>
        this._request(`/products/search?q=${encodeURIComponent(q)}&limit=50&include_test_products=false`)
      )
    );
    for (const res of responses) {
      for (const item of res?.data || []) {
        const name = item.name || item.base_name || "";
        const detected = detectBrandSeries(name);
        if (detected !== brand) continue;
        const country = normalizeCountry(item.country_code || item.country, name);
        if (!country) continue;
        if (!byId.has(item.id)) {
          byId.set(item.id, {
            id: item.id,
            name,
            country,
            currency: String(item.currency || "").toUpperCase(),
            in_stock: Boolean(item.in_stock ?? true),
            packages: item.packages || [],
            range: item.range || null,
          });
        }
      }
    }

    const items = [...byId.values()];
    this._brandCache.set(brand, { fetchedAt: now, items });
    return items;
  }

  /**
   * 按品牌+国家匹配 Bitrefill 可购买商品（优先直达 slug + 30分钟详情缓存，免去多余搜索往返）
   */
  async resolveProduct({ brand, country, isTest = false, forceFresh = false }) {
    if (isTest) {
      const detail = await this.getProductDetail("test-gift-card-code", { forceFresh });
      return {
        id: detail.id || "test-gift-card-code",
        name: detail.name || "Test Gift Card Code",
        country: "TEST",
        currency: String(detail.currency || "USD").toUpperCase(),
        inStock: Boolean(detail.in_stock ?? true),
        packages: detail.packages || [],
        range: detail.range || null,
      };
    }

    const targetCountry = String(country || "").toUpperCase();
    const directSlug = KNOWN_PRODUCT_SLUGS[brand]?.[targetCountry];
    if (directSlug) {
      try {
        const detail = await this.getProductDetail(directSlug, { forceFresh });
        return {
          id: detail.id || directSlug,
          name: detail.name || directSlug,
          country: targetCountry,
          currency: String(detail.currency || "USD").toUpperCase(),
          inStock: Boolean(detail.in_stock ?? true),
          packages: detail.packages || [],
          range: detail.range || null,
        };
      } catch (err) {
        // 若直达 slug 失效（404/403），回退到目录搜索
        if (err?.status !== 404 && err?.status !== 403 && err?.errorCode !== "not_found") {
          throw err;
        }
      }
    }

    const items = await this._fetchBrandCatalog(brand);
    const candidates = items.filter((it) => it.country === targetCountry);

    if (!candidates.length) {
      throw new BitrefillApiError(
        `当前 Bitrefill API 账号未开放 ${brand.toUpperCase()} ${targetCountry} 商品（可能受地区/B2B权限限制）`,
        { errorCode: "not_available" }
      );
    }

    // 多候选时优先选有货、标准命名且无订阅字样的商品
    candidates.sort((a, b) => {
      const score = (x) => {
        let s = 0;
        if (x.in_stock) s += 100;
        const low = `${x.id} ${x.name}`.toLowerCase();
        if (/subscription|prime|plus|pass|gold|ultimate|music|tv/.test(low)) s -= 30;
        if (low.startsWith(`${brand}-`) || low.includes("gift")) s += 10;
        return s;
      };
      return score(b) - score(a);
    });

    const chosen = candidates[0];
    const detail = await this.getProductDetail(chosen.id, { forceFresh });
    return {
      id: detail.id || chosen.id,
      name: detail.name || chosen.name,
      country: targetCountry,
      currency: String(detail.currency || chosen.currency || "USD").toUpperCase(),
      inStock: Boolean(detail.in_stock ?? chosen.in_stock),
      packages: detail.packages || chosen.packages || [],
      range: detail.range || chosen.range || null,
    };
  }

  /**
   * 将目标面值匹配为固定 package_id 或区间 value
   */
  matchDenomination(product, faceValue) {
    const fv = Number(faceValue);
    if (!(fv > 0)) {
      throw new BitrefillApiError(`无效面值: ${faceValue}`, { errorCode: "invalid_value" });
    }

    const pkgs = Array.isArray(product.packages) ? product.packages : [];
    const exactPkg = pkgs.find((p) => Math.abs(Number(p.value) - fv) < 1e-6);
    if (exactPkg) {
      const pkgId = exactPkg.id || exactPkg.package_id;
      if (pkgId) {
        return { mode: "package", packageId: pkgId, value: fv };
      }
    }

    const rng = product.range;
    if (rng && Number(rng.min) > 0 && Number(rng.max) >= Number(rng.min)) {
      const min = Number(rng.min);
      const max = Number(rng.max);
      const step = Number(rng.step) > 0 ? Number(rng.step) : 1;
      const inRange = fv >= min - 1e-6 && fv <= max + 1e-6;
      const stepsFromMin = (fv - min) / step;
      const onStep = Math.abs(stepsFromMin - Math.round(stepsFromMin)) < 1e-4;
      if (inRange && onStep) {
        return { mode: "range", packageId: null, value: fv };
      }
    }

    const avail = pkgs
      .map((p) => Number(p.value))
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    const tips = [];
    if (avail.length) tips.push(`固定面值: ${avail.join(" / ")} ${product.currency}`);
    if (rng && Number(rng.min) > 0) {
      tips.push(`区间面值: ${rng.min}~${rng.max} (步长${rng.step || 1}) ${product.currency}`);
    }
    throw new BitrefillApiError(
      `${product.name} 不支持面值 ${fv} ${product.currency}${tips.length ? `。可选 ${tips.join("；")}` : ""}`,
      { errorCode: "invalid_value" }
    );
  }

  /**
   * 为无单档位的目标面值寻找最少张数的固定面值精准组合（例如 25 -> 20 + 5）
   * 返回匹配好的 [{ mode, packageId, value, quantity }] 或 null
   */
  findBestDenominationSplit(product, targetFaceValue, maxQty = 5) {
    const targetCents = Math.round(Number(targetFaceValue) * 100);
    const lim = Math.max(2, Math.min(20, Math.floor(Number(maxQty) || 5)));
    if (!(targetCents > 0)) return null;

    const pkgs = (Array.isArray(product?.packages) ? product.packages : [])
      .map((p) => {
        const val = Number(p.value);
        const cents = Math.round(val * 100);
        const pkgId = p.id || p.package_id || "";
        return { val, cents, pkgId };
      })
      .filter((p) => p.cents > 0 && p.cents < targetCents && p.pkgId)
      .sort((a, b) => b.cents - a.cents);

    if (!pkgs.length) return null;

    // 按总张数 k = 2..lim 递增 DFS（优先大面值，找到的第一组即为张数最少且大面值优先的精准组合）
    let found = null;
    const dfs = (remCents, startIdx, needCount, picked) => {
      if (found) return;
      if (needCount === 0) {
        if (remCents === 0) found = picked.slice();
        return;
      }
      if (startIdx >= pkgs.length) return;
      // 剪枝：即便全选剩余最大面值也不够
      if (pkgs[startIdx].cents * needCount < remCents) return;
      // 剪枝：即便全选最小面值也超了
      if (pkgs[pkgs.length - 1].cents * needCount > remCents) return;

      for (let i = startIdx; i < pkgs.length; i++) {
        const c = pkgs[i].cents;
        if (c > remCents) continue;
        if (c * needCount < remCents) break;
        picked.push(pkgs[i]);
        dfs(remCents - c, i, needCount - 1, picked);
        picked.pop();
        if (found) return;
      }
    };

    for (let k = 2; k <= lim; k++) {
      dfs(targetCents, 0, k, []);
      if (found) break;
    }

    if (!found) return null;

    const merged = new Map();
    for (const p of found) {
      const prev = merged.get(p.pkgId);
      if (prev) prev.quantity += 1;
      else merged.set(p.pkgId, { mode: "package", packageId: p.pkgId, value: p.val, quantity: 1 });
    }
    return [...merged.values()].sort((a, b) => b.value - a.value);
  }

  /**
   * 匹配单个或多个面值（支持显式 5+20 组合，也支持单面值如 25 自动拆分为 20+5）
   */
  matchDenominationCombo(product, faceValues, { repeat = 1, maxQty = 5, allowAutoSplit = true } = {}) {
    const vals = (Array.isArray(faceValues) ? faceValues : [faceValues]).map(Number);
    const mult = Math.max(1, Math.floor(Number(repeat) || 1));
    if (!vals.length || vals.some((v) => !(v > 0))) {
      throw new BitrefillApiError(`无效面值: ${faceValues}`, { errorCode: "invalid_value" });
    }

    // 单面值优先直接匹配，匹配失败时尝试自动拆单
    if (vals.length === 1) {
      try {
        const d = this.matchDenomination(product, vals[0]);
        return {
          items: [{ ...d, quantity: mult }],
          totalFaceValue: Number((vals[0] * mult).toFixed(2)),
          totalQty: mult,
          autoSplit: false,
        };
      } catch (err) {
        if (!allowAutoSplit || err?.errorCode !== "invalid_value") throw err;
        const maxPerUnit = Math.floor(maxQty / mult);
        const splitItems = maxPerUnit >= 2 ? this.findBestDenominationSplit(product, vals[0], maxPerUnit) : null;
        if (!splitItems) throw err;
        const scaled = splitItems.map((it) => ({ ...it, quantity: it.quantity * mult }));
        const totalQty = scaled.reduce((s, it) => s + it.quantity, 0);
        return {
          items: scaled,
          totalFaceValue: Number((vals[0] * mult).toFixed(2)),
          totalQty,
          autoSplit: true,
        };
      }
    }

    // 显式多面值组合（如 5+20 或 5+5+20）：逐项校验并合并相同规格
    const merged = new Map();
    for (const v of vals) {
      const d = this.matchDenomination(product, v);
      const key = d.packageId ? `pkg:${d.packageId}` : `rng:${d.value}`;
      const prev = merged.get(key);
      if (prev) prev.quantity += mult;
      else merged.set(key, { ...d, quantity: mult });
    }
    const items = [...merged.values()].sort((a, b) => b.value - a.value);
    const totalQty = items.reduce((s, it) => s + it.quantity, 0);
    const totalFaceValue = Number(items.reduce((s, it) => s + it.value * it.quantity, 0).toFixed(2));
    return {
      items,
      totalFaceValue,
      totalQty,
      autoSplit: false,
    };
  }

  /**
   * 预创建未支付发票（auto_pay: false，绝对不扣钱，返回实时库存校验与精确实付金额）
   * 支持单规格入参或 products 数组多规格组合下单（如 20 + 5 合并为一张账单）
   */
  async createInvoice({
    productId,
    packageId = null,
    value = null,
    quantity = 1,
    products = null,
    balanceCurrency = "USD",
  }) {
    let productItems = [];
    if (Array.isArray(products) && products.length > 0) {
      productItems = products.map((p) => {
        const it = {
          product_id: p.productId || p.product_id || productId,
          quantity: Number(p.quantity) || 1,
        };
        if (p.packageId || p.package_id) {
          it.package_id = p.packageId || p.package_id;
        } else if (p.value !== null && p.value !== undefined) {
          it.value = Number(p.value);
        }
        return it;
      });
    } else {
      const item = {
        product_id: productId,
        quantity: Number(quantity) || 1,
      };
      if (packageId) {
        item.package_id = packageId;
      } else if (value !== null && value !== undefined) {
        item.value = Number(value);
      }
      productItems = [item];
    }

    const res = await this._request("/invoices", {
      method: "POST",
      body: {
        products: productItems,
        payment_method: "balance",
        balance_currency: String(balanceCurrency || "USD").toUpperCase(),
        auto_pay: false,
      },
      timeoutMs: Math.max(this.timeoutMs, 20000),
      retries: 1,
    });

    const inv = res?.data;
    if (!inv || !inv.id) {
      throw new BitrefillApiError("Bitrefill 未返回有效账单 ID", {
        errorCode: "create_invoice_failed",
        raw: res,
      });
    }
    return inv;
  }

  /**
   * 触发余额支付（仅对未支付的 balance 账单生效）
   */
  async payInvoice(invoiceId) {
    this._balanceCache = null;
    const res = await this._request(`/invoices/${encodeURIComponent(invoiceId)}/pay`, {
      method: "POST",
      body: {},
      timeoutMs: Math.max(this.timeoutMs, 25000),
      retries: 1,
    });
    return res?.data || res;
  }

  async getInvoice(invoiceId) {
    const res = await this._request(`/invoices/${encodeURIComponent(invoiceId)}`);
    return res?.data || res;
  }

  async getOrder(orderId) {
    const res = await this._request(`/orders/${encodeURIComponent(orderId)}`);
    return res?.data || res;
  }

  /**
   * 统计 Bitrefill 账号滚动 24 小时限额及下一次恢复时间
   * - 总限额（账号1默认25 / 账号2默认15）：统计过去 24h 内所有已发货(delivered)子订单（含英国区、网页购买、余额充值等）
   * - 可选单品专项限额（如英国区 apple-united-kingdom 默认 5 张/24h）：从同一批 24h 订单中同步统计，零额外请求
   * - extraDeliveredOrders：传入刚出卡的子单（按 orderId 去重），避免刚扣款后 /orders 索引短暂延迟漏算
   */
  async getDailyPurchaseQuota({
    dailyLimit = 25,
    productId = "",
    productDailyLimit = 0,
    extraDeliveredOrders = [],
    quotaObservation = null,
    nowMs = Date.now(),
    pageSize = 50,
    maxPages = 3,
  } = {}) {
    const limit = Math.max(1, Math.floor(Number(dailyLimit) || 25));
    const targetPid = String(productId || "").trim().toLowerCase();
    const prodLimit = Math.max(0, Math.floor(Number(productDailyLimit) || 0));
    const windowMs = 24 * 60 * 60 * 1000;
    const windowStart = nowMs - windowMs;
    const futureToleranceMs = nowMs + 5 * 60 * 1000;

    const seenIds = new Set();
    const allTimestamps = [];
    const prodTimestamps = [];
    let depositCount = 0;

    const tryCollect = (orderId, status, timeVal, itemProductId = "") => {
      if (String(status || "").toLowerCase() !== "delivered") return;
      const ts = typeof timeVal === "number" ? timeVal : new Date(timeVal || 0).getTime();
      if (!Number.isFinite(ts) || ts <= windowStart || ts > futureToleranceMs) return;
      const idKey = orderId ? String(orderId) : "";
      if (idKey) {
        if (seenIds.has(idKey)) return;
        seenIds.add(idKey);
      }
      allTimestamps.push(ts);
      if (/^bitrefill-deposit(?:-|$)/i.test(itemProductId)) depositCount++;
      if (targetPid && prodLimit > 0 && String(itemProductId || "").trim().toLowerCase() === targetPid) {
        prodTimestamps.push(ts);
      }
    };

    let start = 0;
    const size = Math.max(10, Math.min(100, Math.floor(Number(pageSize) || 50)));
    for (let page = 0; page < maxPages; page++) {
      const res = await this._request(`/orders?start=${start}&limit=${size}`, {
        method: "GET",
        timeoutMs: Math.min(this.timeoutMs, 12000),
      });
      const items = Array.isArray(res?.data) ? res.data : [];
      if (!items.length) break;

      let oldestInPageMs = Infinity;
      for (const o of items) {
        const refTime = o?.delivered_time || o?.created_time;
        const ts = new Date(refTime || 0).getTime();
        if (Number.isFinite(ts) && ts < oldestInPageMs) {
          oldestInPageMs = ts;
        }
        const pid = o?.product?.id || o?.product_id || "";
        tryCollect(o?.id, o?.status, refTime, pid);
      }

      if (items.length < size || oldestInPageMs < windowStart) {
        break;
      }
      start += items.length;
    }

    if (Array.isArray(extraDeliveredOrders)) {
      for (const eo of extraDeliveredOrders) {
        if (!eo) continue;
        tryCollect(
          eo.orderId || eo.id,
          eo.status || "delivered",
          eo.deliveredTime || eo.delivered_time || eo.created_time || nowMs,
          eo.productId || eo.product_id || eo.product?.id || ""
        );
      }
    }

    const calcBucket = (timestamps, bucketLimit) => {
      timestamps.sort((a, b) => a - b);
      const used = timestamps.length;
      const remaining = Math.max(0, bucketLimit - used);
      let nextRestoreAt = null;
      let nextRestoreCount = 0;
      if (timestamps.length > 0) {
        const oldestMs = timestamps[0];
        nextRestoreAt = new Date(oldestMs + windowMs).toISOString();
        nextRestoreCount = timestamps.filter((ts) => ts - oldestMs <= 60 * 1000).length;
      }
      return {
        limit: bucketLimit,
        used,
        remaining,
        nextRestoreAt,
        nextRestoreCount,
      };
    };

    const totalBucket = calcBucket(allTimestamps, limit);
    // 订单列表不包含平台的所有额度占用。官网读数只能收紧订单估算，不能放宽。
    const observed = quotaObservation;
    const validObservation = observed && observed.limit === limit &&
      Number.isInteger(observed.remaining) && observed.remaining >= 0 && observed.remaining <= limit &&
      Number.isFinite(observed.at) && observed.at <= nowMs &&
      Number.isFinite(observed.updateAt) && observed.updateAt > observed.at &&
      observed.updateAt - observed.at <= windowMs;
    const active = validObservation && nowMs < observed.updateAt;
    const orderRemaining = totalBucket.remaining;
    if (active) {
      const newOrders = allTimestamps.filter(ts => ts > observed.at).length;
      totalBucket.remaining = Math.min(orderRemaining, Math.max(0, observed.remaining - newOrders));
      totalBucket.used = limit - totalBucket.remaining;
      // 官网只提供下一次更新时间，不能据此推算释放数量。
      totalBucket.nextRestoreAt = null;
      totalBucket.nextRestoreCount = 0;
    }
    const productQuota =
      targetPid && prodLimit > 0
        ? {
            productId: targetPid,
            ...calcBucket(prodTimestamps, prodLimit),
          }
        : null;

    return {
      ...totalBucket,
      depositCount,
      orderRemaining,
      observation: active ? observed : null,
      needsReview: Boolean(validObservation && !active),
      productQuota,
    };
  }

  /**
   * 轮询发票直到终态并并发拉取全部子订单卡密
   * - 若 payInvoice 返回体已直接包含终态发票，跳过多余的 GET /invoices/{id}
   * - 轮询间隔采用前快后稳（400ms -> 700ms -> 1000ms）
   * - 多张卡子订单并发拉取
   */
  async waitAndFetchOrders(
    invoiceId,
    { initialInvoice = null, maxAttempts = 15, intervalMs = 1200 } = {}
  ) {
    let invoice = initialInvoice && typeof initialInvoice === "object" ? initialInvoice : null;
    const finalInvoiceStatuses = new Set(["complete", "denied", "payment_error", "blocked"]);
    const finalOrderStatuses = new Set(["delivered", "failed", "refunded"]);

    const isDone = (inv) => {
      if (!inv) return false;
      const st = String(inv.status || "").toLowerCase();
      const orders = Array.isArray(inv.orders) ? inv.orders : [];
      const allOrdersDone =
        orders.length > 0 &&
        orders.every((o) => finalOrderStatuses.has(String(o.status || "").toLowerCase()));
      return finalInvoiceStatuses.has(st) || allOrdersDone;
    };

    const fastDelays = [400, 600, 800, 1000];
    if (!isDone(invoice)) {
      for (let i = 0; i < maxAttempts; i++) {
        if (i > 0 || invoice) {
          const delay = fastDelays[i] ?? Math.min(1500, intervalMs);
          await SLEEP(delay);
        }
        invoice = await this.getInvoice(invoiceId);
        if (isDone(invoice)) {
          break;
        }
      }
    }

    const orderSummaries = Array.isArray(invoice?.orders) ? invoice.orders : [];
    const cards = await Promise.all(
      orderSummaries.map(async (os) => {
        try {
          const det = await this.getOrder(os.id);
          const ri = det?.redemption_info || {};
          const parsedFv = Number(det?.product?.value ?? os?.product?.value ?? 0);
          return {
            orderId: det?.id || os.id,
            productId: det?.product?.id || os?.product?.id || "",
            faceValue: Number.isFinite(parsedFv) && parsedFv > 0 ? parsedFv : null,
            currency: String(det?.product?.currency || os?.product?.currency || "").toUpperCase(),
            status: String(det?.status || os.status || "unknown").toLowerCase(),
            code: ri.code || "",
            link: ri.link || "",
            pin: ri.pin || "",
            instructions: ri.instructions || "",
            expirationDate: ri.expiration_date || "",
            deliveredTime: det?.delivered_time || det?.created_time || "",
            error: det?.error || "",
            refund: det?.refund || null,
          };
        } catch (err) {
          return {
            orderId: os.id,
            status: String(os.status || "unknown").toLowerCase(),
            code: "",
            link: "",
            pin: "",
            instructions: "",
            expirationDate: "",
            error: err.message,
            refund: null,
          };
        }
      })
    );

    return { invoice, cards };
  }

  /**
   * 官方余额充值接口（POST /v2/accounts/deposit）
   * 默认 USD 账户余额 + BNB Smart Chain USDT (usdt_bsc)，返回官方链上收款地址与精确应付 USDT 数量
   */
  async createDepositInvoice({ currency = "USD", paymentMethod = "usdt_bsc", amount } = {}) {
    const cur = String(currency || "USD").trim().toUpperCase();
    const method = String(paymentMethod || "usdt_bsc").trim().toLowerCase();
    const amt = Number(amount);
    if (cur !== "USD") {
      throw new BitrefillApiError(`暂仅支持 USD 账户余额充值（收到: ${cur}）`, { errorCode: "invalid_currency" });
    }
    if (method !== "usdt_bsc") {
      throw new BitrefillApiError(`暂仅支持 BSC 链 USDT 充值（收到: ${method}）`, { errorCode: "invalid_method" });
    }
    if (!Number.isFinite(amt) || amt <= 0 || amt > 2000) {
      throw new BitrefillApiError("充值金额须大于 0 且不超过 2000", { errorCode: "invalid_amount" });
    }

    const res = await this._request("/accounts/deposit", {
      method: "POST",
      body: {
        currency: cur,
        payment_method: method,
        amount: Number(amt.toFixed(2)),
      },
      retries: 1,
    });

    const data = res?.data || res || {};
    const pay = data?.payment || {};
    const invoiceId = String(data?.id || "").trim();
    const address = String(pay?.address || "").trim();
    const retMethod = String(pay?.method || "").trim().toLowerCase();
    const retPayCurrency = String(pay?.currency || "").trim().toUpperCase();
    const payStatus = String(pay?.status || "").trim().toLowerCase();

    if (!invoiceId || retMethod !== "usdt_bsc" || retPayCurrency !== "USDT") {
      throw new BitrefillApiError("官方充值单网络或币种校验未通过，已中止出码", {
        errorCode: "invalid_deposit_response",
        raw: data,
      });
    }
    if (payStatus && payStatus !== "unpaid") {
      throw new BitrefillApiError(`充值单状态异常 (${payStatus})，已中止出码`, {
        errorCode: "invalid_deposit_status",
        raw: data,
      });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(address) || /^0x0{40}$/i.test(address)) {
      throw new BitrefillApiError("官方返回的 BSC 收款地址无效，已中止出码", {
        errorCode: "invalid_deposit_address",
        raw: data,
      });
    }

    const rawAmtStr = String(pay?.amount ?? "").trim();
    let usdtNum = Number(rawAmtStr);
    if (!Number.isFinite(usdtNum) || usdtNum <= 0) {
      const decimals = Number.isFinite(Number(pay?.decimals)) ? Number(pay.decimals) : 6;
      const baseNum = Number(pay?.amount_base ?? pay?.price);
      if (Number.isFinite(baseNum) && baseNum > 0) {
        usdtNum = baseNum / Math.pow(10, decimals);
      }
    }
    if (!Number.isFinite(usdtNum) || usdtNum <= 0) {
      throw new BitrefillApiError("官方返回的 USDT 应付金额无效，已中止出码", {
        errorCode: "invalid_deposit_amount",
        raw: data,
      });
    }

    // 保留至少 2 位小数，同时不截断超过 2 位的有效尾数（例如 10.000000 -> 10.00，10.015000 -> 10.015）
    let usdtAmount = rawAmtStr && /^\d+(?:\.\d+)?$/.test(rawAmtStr)
      ? rawAmtStr.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "")
      : String(usdtNum);
    if (!usdtAmount.includes(".")) {
      usdtAmount = `${usdtAmount}.00`;
    } else if (usdtAmount.split(".")[1].length === 1) {
      usdtAmount = `${usdtAmount}0`;
    }

    const priceUsd = Number.isFinite(Number(pay?.price_usd)) ? Number(pay.price_usd) : Number(amt.toFixed(2));
    this._balanceCache = null;

    return {
      invoiceId,
      email: String(data?.user?.email || "").trim(),
      currency: cur,
      method: retMethod,
      payCurrency: retPayCurrency,
      amountRequested: Number(amt.toFixed(2)),
      usdtAmount,
      rawUsdtAmount: rawAmtStr || usdtAmount,
      priceUsd,
      address,
      expiresAt: String(pay?.expires_at || "").trim(),
      expirationMinutes: Number(pay?.expiration_minutes) || 0,
      status: payStatus || "unpaid",
      raw: data,
    };
  }
}
