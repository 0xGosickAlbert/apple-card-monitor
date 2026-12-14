import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT_DIR, "docs", "data");

export const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 记录已知需要通过系统 curl 访问的域名，避免每次重试都先卡在 undici TLS 握手
const curlPreferredHosts = new Set();

async function curlRequest(url, options = {}, timeoutMs = 15000) {
  const args = [
    "-sS",
    "-L",
    "--max-time",
    String(Math.max(3, Math.ceil(timeoutMs / 1000))),
    "-w",
    "\n__HTTP_CODE__:%{http_code}",
    "-X",
    options.method || "GET",
  ];
  const headers = {
    "User-Agent": CHROME_UA,
    Accept: "application/json, text/html, */*",
    "Accept-Language": "en-US,en;q=0.9",
    ...(options.headers || {}),
  };
  for (const [k, v] of Object.entries(headers)) {
    args.push("-H", `${k}: ${v}`);
  }
  if (options.body !== undefined && options.body !== null) {
    args.push("--data-raw", typeof options.body === "string" ? options.body : JSON.stringify(options.body));
  }
  args.push(url);

  const { stdout } = await execFileAsync("curl", args, { maxBuffer: 25 * 1024 * 1024 });
  const marker = "\n__HTTP_CODE__:";
  const idx = stdout.lastIndexOf(marker);
  const status = idx !== -1 ? Number(stdout.slice(idx + marker.length).trim()) : 200;
  const textBody = idx !== -1 ? stdout.slice(0, idx) : stdout;
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return textBody;
    },
    async json() {
      return JSON.parse(textBody);
    },
  };
}

/**
 * 加载项目根目录 .env 文件到 process.env（不覆盖已有环境变量）
 */
export async function loadEnv() {
  try {
    const raw = await fs.readFile(path.join(ROOT_DIR, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // .env 不存在时忽略（GitHub Actions 环境使用 Secrets）
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function fetchWithRetry(url, options = {}, { timeoutMs = 15000, retries = 2 } = {}) {
  const host = new URL(url).host;
  const hasEnvProxy = Boolean(
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  );
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      let res;
      if (hasEnvProxy || curlPreferredHosts.has(host)) {
        res = await curlRequest(url, options, timeoutMs);
      } else {
        try {
          const headers = {
            "User-Agent": CHROME_UA,
            Accept: "application/json, text/html, */*",
            "Accept-Language": "en-US,en;q=0.9",
            ...(options.headers || {}),
          };
          res = await fetch(url, {
            ...options,
            headers,
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (fetchErr) {
          // Node undici 在部分 TLS 环境下会断连，自动记忆域名并切换系统 curl
          curlPreferredHosts.add(host);
          res = await curlRequest(url, options, timeoutMs);
        }
      }
      if (res.status === 429) {
        const err = new Error("HTTP 429");
        err.is429 = true;
        throw err;
      }
      if (res.status >= 500) {
        throw new Error(`HTTP ${res.status}`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (i < retries) {
        await sleep((err.is429 ? 1500 : 500) * (i + 1));
      }
    }
  }
  throw lastErr;
}

export async function fetchJson(url, options = {}, cfg = {}) {
  const res = await fetchWithRetry(url, options, cfg);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 160)}`);
  }
  return res.json();
}

export async function fetchText(url, options = {}, cfg = {}) {
  const res = await fetchWithRetry(url, options, cfg);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

/**
 * 并发限制执行器
 */
export async function mapLimit(items, concurrency, fn, delayMs = 0) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
      if (delayMs > 0 && idx < items.length) {
        await sleep(delayMs);
      }
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export const COUNTRY_META = {
  US: { name: "美国", en: "United States", flag: "🇺🇸", currency: "USD" },
  GB: { name: "英国", en: "United Kingdom", flag: "🇬🇧", currency: "GBP" },
  JP: { name: "日本", en: "Japan", flag: "🇯🇵", currency: "JPY" },
  HK: { name: "中国香港", en: "Hong Kong", flag: "🇭🇰", currency: "HKD" },
  TW: { name: "中国台湾", en: "Taiwan", flag: "🇹🇼", currency: "TWD" },
  TR: { name: "土耳其", en: "Turkey", flag: "🇹🇷", currency: "TRY" },
  NG: { name: "尼日利亚", en: "Nigeria", flag: "🇳🇬", currency: "NGN" },
  IN: { name: "印度", en: "India", flag: "🇮🇳", currency: "INR" },
  AU: { name: "澳大利亚", en: "Australia", flag: "🇦🇺", currency: "AUD" },
  CA: { name: "加拿大", en: "Canada", flag: "🇨🇦", currency: "CAD" },
  DE: { name: "德国", en: "Germany", flag: "🇩🇪", currency: "EUR" },
  FR: { name: "法国", en: "France", flag: "🇫🇷", currency: "EUR" },
  IT: { name: "意大利", en: "Italy", flag: "🇮🇹", currency: "EUR" },
  ES: { name: "西班牙", en: "Spain", flag: "🇪🇸", currency: "EUR" },
  NL: { name: "荷兰", en: "Netherlands", flag: "🇳🇱", currency: "EUR" },
  BE: { name: "比利时", en: "Belgium", flag: "🇧🇪", currency: "EUR" },
  AT: { name: "奥地利", en: "Austria", flag: "🇦🇹", currency: "EUR" },
  PT: { name: "葡萄牙", en: "Portugal", flag: "🇵🇹", currency: "EUR" },
  FI: { name: "芬兰", en: "Finland", flag: "🇫🇮", currency: "EUR" },
  IE: { name: "爱尔兰", en: "Ireland", flag: "🇮🇪", currency: "EUR" },
  GR: { name: "希腊", en: "Greece", flag: "🇬🇷", currency: "EUR" },
  LU: { name: "卢森堡", en: "Luxembourg", flag: "🇱🇺", currency: "EUR" },
  CH: { name: "瑞士", en: "Switzerland", flag: "🇨🇭", currency: "CHF" },
  SE: { name: "瑞典", en: "Sweden", flag: "🇸🇪", currency: "SEK" },
  NO: { name: "挪威", en: "Norway", flag: "🇳🇴", currency: "NOK" },
  DK: { name: "丹麦", en: "Denmark", flag: "🇩🇰", currency: "DKK" },
  PL: { name: "波兰", en: "Poland", flag: "🇵🇱", currency: "PLN" },
  CZ: { name: "捷克", en: "Czechia", flag: "🇨🇿", currency: "CZK" },
  RO: { name: "罗马尼亚", en: "Romania", flag: "🇷🇴", currency: "RON" },
  HU: { name: "匈牙利", en: "Hungary", flag: "🇭🇺", currency: "HUF" },
  AE: { name: "阿联酋", en: "UAE", flag: "🇦🇪", currency: "AED" },
  SA: { name: "沙特阿拉伯", en: "Saudi Arabia", flag: "🇸🇦", currency: "SAR" },
  QA: { name: "卡塔尔", en: "Qatar", flag: "🇶🇦", currency: "QAR" },
  KW: { name: "科威特", en: "Kuwait", flag: "🇰🇼", currency: "KWD" },
  BH: { name: "巴林", en: "Bahrain", flag: "🇧🇭", currency: "BHD" },
  OM: { name: "阿曼", en: "Oman", flag: "🇴🇲", currency: "OMR" },
  EG: { name: "埃及", en: "Egypt", flag: "🇪🇬", currency: "EGP" },
  ZA: { name: "南非", en: "South Africa", flag: "🇿🇦", currency: "ZAR" },
  KE: { name: "肯尼亚", en: "Kenya", flag: "🇰🇪", currency: "KES" },
  SG: { name: "新加坡", en: "Singapore", flag: "🇸🇬", currency: "SGD" },
  MY: { name: "马来西亚", en: "Malaysia", flag: "🇲🇾", currency: "MYR" },
  ID: { name: "印度尼西亚", en: "Indonesia", flag: "🇮🇩", currency: "IDR" },
  TH: { name: "泰国", en: "Thailand", flag: "🇹🇭", currency: "THB" },
  PH: { name: "菲律宾", en: "Philippines", flag: "🇵🇭", currency: "PHP" },
  VN: { name: "越南", en: "Vietnam", flag: "🇻🇳", currency: "VND" },
  KR: { name: "韩国", en: "South Korea", flag: "🇰🇷", currency: "KRW" },
  NZ: { name: "新西兰", en: "New Zealand", flag: "🇳🇿", currency: "NZD" },
  BR: { name: "巴西", en: "Brazil", flag: "🇧🇷", currency: "BRL" },
  MX: { name: "墨西哥", en: "Mexico", flag: "🇲🇽", currency: "MXN" },
  AR: { name: "阿根廷", en: "Argentina", flag: "🇦🇷", currency: "ARS" },
  CL: { name: "智利", en: "Chile", flag: "🇨🇱", currency: "CLP" },
  CO: { name: "哥伦比亚", en: "Colombia", flag: "🇨🇴", currency: "COP" },
  CN: { name: "中国大陆", en: "China", flag: "🇨🇳", currency: "CNY" },
  RU: { name: "俄罗斯", en: "Russia", flag: "🇷🇺", currency: "RUB" },
  UA: { name: "乌克兰", en: "Ukraine", flag: "🇺🇦", currency: "UAH" },
  IL: { name: "以色列", en: "Israel", flag: "🇮🇱", currency: "ILS" },
  PE: { name: "秘鲁", en: "Peru", flag: "🇵🇪", currency: "PEN" },
  SK: { name: "斯洛伐克", en: "Slovakia", flag: "🇸🇰", currency: "EUR" },
  HR: { name: "克罗地亚", en: "Croatia", flag: "🇭🇷", currency: "EUR" },
  BG: { name: "保加利亚", en: "Bulgaria", flag: "🇧🇬", currency: "BGN" },
  SI: { name: "斯洛文尼亚", en: "Slovenia", flag: "🇸🇮", currency: "EUR" },
  LT: { name: "立陶宛", en: "Lithuania", flag: "🇱🇹", currency: "EUR" },
  LV: { name: "拉脱维亚", en: "Latvia", flag: "🇱🇻", currency: "EUR" },
  EE: { name: "爱沙尼亚", en: "Estonia", flag: "🇪🇪", currency: "EUR" },
  CY: { name: "塞浦路斯", en: "Cyprus", flag: "🇨🇾", currency: "EUR" },
  MT: { name: "马耳他", en: "Malta", flag: "🇲🇹", currency: "EUR" },
  IS: { name: "冰岛", en: "Iceland", flag: "🇮🇸", currency: "ISK" },
  LB: { name: "黎巴嫩", en: "Lebanon", flag: "🇱🇧", currency: "USD" },
  JO: { name: "约旦", en: "Jordan", flag: "🇯🇴", currency: "JOD" },
  MA: { name: "摩洛哥", en: "Morocco", flag: "🇲🇦", currency: "MAD" },
  TN: { name: "突尼斯", en: "Tunisia", flag: "🇹🇳", currency: "TND" },
  PK: { name: "巴基斯坦", en: "Pakistan", flag: "🇵🇰", currency: "PKR" },
  UY: { name: "乌拉圭", en: "Uruguay", flag: "🇺🇾", currency: "UYU" },
  EC: { name: "厄瓜多尔", en: "Ecuador", flag: "🇪🇨", currency: "USD" },
  CR: { name: "哥斯达黎加", en: "Costa Rica", flag: "🇨🇷", currency: "CRC" },
  PA: { name: "巴拿马", en: "Panama", flag: "🇵🇦", currency: "USD" },
  PR: { name: "波多黎各", en: "Puerto Rico", flag: "🇵🇷", currency: "USD" },
  SV: { name: "萨尔瓦多", en: "El Salvador", flag: "🇸🇻", currency: "USD" },
  GT: { name: "危地马拉", en: "Guatemala", flag: "🇬🇹", currency: "GTQ" },
  HN: { name: "洪都拉斯", en: "Honduras", flag: "🇭🇳", currency: "HNL" },
  NI: { name: "尼加拉瓜", en: "Nicaragua", flag: "🇳🇮", currency: "NIO" },
  PY: { name: "巴拉圭", en: "Paraguay", flag: "🇵🇾", currency: "PYG" },
  BO: { name: "玻利维亚", en: "Bolivia", flag: "🇧🇴", currency: "BOB" },
  RS: { name: "塞尔维亚", en: "Serbia", flag: "🇷🇸", currency: "RSD" },
  KZ: { name: "哈萨克斯坦", en: "Kazakhstan", flag: "🇰🇿", currency: "KZT" },
  AM: { name: "亚美尼亚", en: "Armenia", flag: "🇦🇲", currency: "AMD" },
  AZ: { name: "阿塞拜疆", en: "Azerbaijan", flag: "🇦🇿", currency: "AZN" },
  FM: { name: "密克罗尼西亚", en: "Micronesia", flag: "🇫🇲", currency: "USD" },
  GE: { name: "格鲁吉亚", en: "Georgia", flag: "🇬🇪", currency: "GEL" },
  KG: { name: "吉尔吉斯斯坦", en: "Kyrgyzstan", flag: "🇰🇬", currency: "KGS" },
  MD: { name: "摩尔多瓦", en: "Moldova", flag: "🇲🇩", currency: "MDL" },
  PW: { name: "帕劳", en: "Palau", flag: "🇵🇼", currency: "USD" },
  TJ: { name: "塔吉克斯坦", en: "Tajikistan", flag: "🇹🇯", currency: "TJS" },
  UZ: { name: "乌兹别克斯坦", en: "Uzbekistan", flag: "🇺🇿", currency: "UZS" },
  XI: { name: "国际区", en: "International", flag: "🌐", currency: "USD" },
  DM: { name: "多米尼克", en: "Dominica", flag: "🇩🇲", currency: "XCD" },
  AD: { name: "安道尔", en: "Andorra", flag: "🇦🇩", currency: "EUR" },
  BD: { name: "孟加拉国", en: "Bangladesh", flag: "🇧🇩", currency: "BDT" },
  DO: { name: "多米尼加", en: "Dominican Republic", flag: "🇩🇴", currency: "DOP" },
  LK: { name: "斯里兰卡", en: "Sri Lanka", flag: "🇱🇰", currency: "LKR" },
  EU: { name: "欧元区", en: "Europe", flag: "🇪🇺", currency: "EUR" },
  WW: { name: "全球", en: "Global", flag: "🌐", currency: "USD" },
};

const NAME_TO_CODE = {
  usa: "US",
  "united states": "US",
  us: "US",
  uk: "GB",
  "united kingdom": "GB",
  britain: "GB",
  gb: "GB",
  ksa: "SA",
  "saudi arabia": "SA",
  uae: "AE",
  "united arab emirates": "AE",
  turkey: "TR",
  turkiye: "TR",
  "türkiye": "TR",
  japan: "JP",
  "hong kong": "HK",
  taiwan: "TW",
  nigeria: "NG",
  india: "IN",
  australia: "AU",
  canada: "CA",
  germany: "DE",
  france: "FR",
  italy: "IT",
  spain: "ES",
  netherlands: "NL",
  belgium: "BE",
  austria: "AT",
  portugal: "PT",
  finland: "FI",
  ireland: "IE",
  greece: "GR",
  luxembourg: "LU",
  switzerland: "CH",
  sweden: "SE",
  norway: "NO",
  denmark: "DK",
  poland: "PL",
  czech: "CZ",
  czechia: "CZ",
  romania: "RO",
  hungary: "HU",
  egypt: "EG",
  "south africa": "ZA",
  singapore: "SG",
  malaysia: "MY",
  indonesia: "ID",
  thailand: "TH",
  philippines: "PH",
  vietnam: "VN",
  "south korea": "KR",
  korea: "KR",
  "new zealand": "NZ",
  brazil: "BR",
  mexico: "MX",
  argentina: "AR",
  chile: "CL",
  colombia: "CO",
  qatar: "QA",
  kuwait: "KW",
  bahrain: "BH",
  oman: "OM",
  china: "CN",
  russia: "RU",
  ukraine: "UA",
  israel: "IL",
  peru: "PE",
  slovakia: "SK",
  croatia: "HR",
  bulgaria: "BG",
  slovenia: "SI",
  lithuania: "LT",
  latvia: "LV",
  estonia: "EE",
  cyprus: "CY",
  malta: "MT",
  iceland: "IS",
  lebanon: "LB",
  jordan: "JO",
  morocco: "MA",
  tunisia: "TN",
  pakistan: "PK",
  uruguay: "UY",
  ecuador: "EC",
  "costa rica": "CR",
  panama: "PA",
  "puerto rico": "PR",
  "el salvador": "SV",
  guatemala: "GT",
  honduras: "HN",
  nicaragua: "NI",
  paraguay: "PY",
  bolivia: "BO",
  serbia: "RS",
  kazakhstan: "KZ",
  armenia: "AM",
  azerbaijan: "AZ",
  micronesia: "FM",
  georgia: "GE",
  kyrgyzstan: "KG",
  moldova: "MD",
  palau: "PW",
  tajikistan: "TJ",
  uzbekistan: "UZ",
  dominica: "DM",
  andorra: "AD",
  bangladesh: "BD",
  "dominican republic": "DO",
  "sri lanka": "LK",
  europe: "EU",
  global: "WW",
};

export const BRAND_SERIES = [
  { id: "apple", name: "Apple 系列", icon: "🍎" },
  { id: "playstation", name: "PlayStation 系列", icon: "🎮" },
  { id: "xbox", name: "Xbox 系列", icon: "❎" },
  { id: "steam", name: "Steam 系列", icon: "🕹️" },
  { id: "nintendo", name: "Nintendo 系列", icon: "🍄" },
  { id: "uber", name: "Uber 系列", icon: "🚗" },
  { id: "roblox", name: "Roblox 系列", icon: "🧱" },
  { id: "blizzard", name: "Blizzard 系列", icon: "❄️" },
];

export const EXCLUDED_COUNTRIES = new Set(["KR", "MY", "HK", "DM"]);
export const EXCLUDED_COUNTRIES_BY_BRAND = {
  apple: new Set(["KR", "MY", "HK", "DM", "NA", "ZA", "EU"]),
  playstation: new Set(["TW"]),
  xbox: new Set(["DM", "MH", "TL", "ZW", "WW"]),
  steam: new Set(["DM"]),
  nintendo: new Set(["DM"]),
  uber: new Set(["DM"]),
  roblox: new Set(["DM"]),
  blizzard: new Set(["DM"]),
};

const GLOBAL_EXCLUDED_COUNTRIES = new Set(["WW", "XI"]);
const zhRegionNames = typeof Intl !== "undefined" && Intl.DisplayNames
  ? new Intl.DisplayNames(["zh-Hans"], { type: "region" })
  : null;
const enRegionNames = typeof Intl !== "undefined" && Intl.DisplayNames
  ? new Intl.DisplayNames(["en"], { type: "region" })
  : null;

/**
 * 获取国家/地区中文名与国旗（优先查表，未知合法两位 ISO 代码自动生成中文名与国旗 Emoji）
 */
export function getCountryMeta(rawCode) {
  const cc = String(rawCode || "").trim().toUpperCase();
  if (COUNTRY_META[cc]) return COUNTRY_META[cc];
  let name = cc;
  let en = cc;
  let flag = "🏳️";
  if (/^[A-Z]{2}$/.test(cc)) {
    flag = String.fromCodePoint(0x1f1e6 + cc.charCodeAt(0) - 65, 0x1f1e6 + cc.charCodeAt(1) - 65);
    try {
      const zh = zhRegionNames?.of(cc);
      if (zh && zh !== cc) name = zh;
    } catch {
      // ignore
    }
    try {
      const enVal = enRegionNames?.of(cc);
      if (enVal && enVal !== cc) en = enVal;
    } catch {
      // ignore
    }
  }
  return { name, en, flag, currency: "USD" };
}

/**
 * 判断该国家在指定品牌系列下是否需要排除（全系列统一剔除全球 WW 与国际区 XI）
 */
export function isExcludedCountry(country, brand = "apple") {
  if (GLOBAL_EXCLUDED_COUNTRIES.has(country)) return true;
  const set = EXCLUDED_COUNTRIES_BY_BRAND[brand] || EXCLUDED_COUNTRIES;
  return set.has(country);
}

/**
 * 归一化国家代码（ISO 3166-1 alpha-2 大写）
 */
export function normalizeCountry(raw, fallbackText = "") {
  if (raw) {
    const code = String(raw).trim().toUpperCase();
    if (code === "UK") return "GB";
    if (code === "EN") return "US";
    if (/^[A-Z]{2}$/.test(code)) return code;
    const mapped = NAME_TO_CODE[String(raw).trim().toLowerCase()];
    if (mapped) return mapped;
  }
  if (fallbackText) {
    const lower = fallbackText.toLowerCase();
    for (const [key, code] of Object.entries(NAME_TO_CODE)) {
      if (new RegExp(`\\b${key}\\b`, "i").test(lower)) {
        return code;
      }
    }
  }
  return "WW";
}

export function isAppleBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(applebee|applebees|apple\s*&\s*eve|pineapple|snapple|big\s*apple|red\s*apple|green\s*apple|bad\s*apple|macbook\s*repair|airpods|iphone|ipad|macbook|imac|apple\s*watch|watch\s*(se|series|ultra)|pencil|airtag|homepod|vision\s*pro|magsafe|earpods|magic\s*(mouse|keyboard|trackpad)|studio\s*display|mac\s*(mini|studio|pro)|beats|charger|adapter|cable|aluminium|aluminum|sport\s*band|gps|40mm|42mm|44mm|46mm|128gb|256gb|512gb|1tb|usb-c)\b|애플펜슬|主動消噪|클라우드/i;
  if (excluded.test(s)) return false;
  return /\b(apple|itunes|app\s*store|appstore)\b|苹果/i.test(s);
}

/**
 * 识别 PlayStation / PSN 储值礼品卡（严格排除游戏本体、点数、PS Plus 订阅及硬件）
 */
export function isPlayStationBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(plus|now|essential|extra|deluxe|premium|subscription|membership|ps\s*plus|console|dualsense|controller|headset|vr\d?|portal|remote|camera|charger|cable|points|coins|vbucks|v-bucks|fifa|fc\s*2\d|cod|call\s*of\s*duty|apex|fortnite|minecraft|roblox|gta|edition|bundle|dlc|season|pass|\d+\s*(month|months|day|days|week|weeks|year|years|mo|yr))\b/i;
  if (excluded.test(s)) return false;
  return /^(?:sony\s+)?(?:playstation|psn)\b/i.test(s) ||
    /\b(?:playstation\s+(?:store|network|gift\s*card|wallet|card|top[- ]?up|voucher)|psn\s+(?:gift\s*)?(?:card|voucher|top[- ]?up|wallet))\b/i.test(s);
}

/**
 * 识别 Xbox / Xbox Live 储值礼品卡（严格排除 Game Pass 订阅月卡、游戏本体、内购点数及硬件）
 */
export function isXboxBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(game\s*pass|gamepass|core|gold|ultimate|ea\s*play|subscription|membership|console|series\s*[xs]|one\s*[xs]|controller|headset|wireless|charger|cable|coins|points|vbucks|v-bucks|fifa|fc\s*2\d|apex|cod|call\s*of\s*duty|fortnite|minecraft|roblox|gta|edition|dlc|bundle|branded|season|pass|\d+\s*(month|months|day|days|week|weeks|year|years|mo|yr))\b/i;
  if (excluded.test(s)) return false;
  return /^(?:microsoft\s+)?(?:gc-)?xbox\b/i.test(s) ||
    /\bxbox\s+(?:live\s+)?(?:gift\s*card|card|store|wallet|voucher|top[- ]?up)\b/i.test(s);
}

/**
 * 识别 Steam 钱包/礼品卡（严格排除游戏本体、随机 Key、DLC、皮肤点数及硬件）
 */
export function isSteamBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(game|games|deck|random|mystery|surprise|bundle|dlc|edition|supporter|demo|beta|soundtrack|pack|controller|dock|console|points|coins|skins|csgo|cs2|dota|tf2|rust|pubg|pass|subscription|membership)\b/i;
  if (excluded.test(s)) return false;
  return /^steam\b/i.test(s) || /\bsteam\s+(?:wallet|gift\s*card|card|top[- ]?up|voucher)\b/i.test(s);
}

/**
 * 识别 Nintendo / Nintendo eShop 储值礼品卡（严格排除 Switch Online 会员订阅、游戏本体及硬件）
 */
export function isNintendoBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(online|membership|subscription|family|individual|expansion|pack|pass|plus|games?|pokemon|pokémon|mario|zelda|splatoon|kirby|console|oled|lite|joy[- ]?con|controller|amiibo|dock|charger|cable|case|edition|bundle|dlc|season|demo|beta|soundtrack|points|coins|vbucks|v-bucks|skins|random|mystery|\d+\s*(?:m|mo|month|months|day|days|week|weeks|year|years|yr)|aylık)\b/i;
  if (excluded.test(s)) return false;
  return /^nintendo\b/i.test(s) ||
    /\bnintendo\s+(?:eshop(?:\s+(?:gift\s*)?card)?|gift\s*card|store\s*(?:gift\s*)?card|wallet|voucher|top[- ]?up|balance|prepaid\s*card)\b/i.test(s);
}

/**
 * 识别 Uber / Uber Eats 通用储值礼品卡（严格排除 Uber One 订阅会员及近似拼写品牌）
 */
export function isUberBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(uber\s*one|membership|subscription|pass|plus|monthly|annual|driver|promo|coupon|\d+\s*(?:m|mo|month|months|day|days|week|weeks|year|years|yr)|aylık)\b/i;
  if (excluded.test(s)) return false;
  return /^uber\b/i.test(s) ||
    /\buber(?:\s+(?:eats|rides))?\s+(?:gift\s*card|card|voucher|cash|credit|wallet|top[- ]?up)\b/i.test(s);
}

/**
 * 识别 Roblox 储值礼品卡（严格排除 Premium 会员、纯 Robux 点数包及游戏内道具）
 */
export function isRobloxBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(premium|membership|subscription|gametime|game\s*time|blade\s*ball|tokens?|pass|bundle|edition|dlc|console|controller|toy|plush|xbox|\d+\s*robux|\d+\s*(?:m|mo|month|months|day|days|week|weeks|year|years|yr)|aylık)\b/i;
  if (excluded.test(s)) return false;
  return /^roblox\b/i.test(s) ||
    /\broblox\s+(?:digital\s+)?(?:gift\s*card|card|voucher|top[- ]?up|balance|credit|e-?card)\b/i.test(s);
}

/**
 * 识别 Blizzard / Battle.net 战网余额礼品卡（严格排除 WoW 点卡月卡、游戏本体/DLC/点数及近似拼写）
 */
export function isBlizzardBrandName(name) {
  if (!name) return false;
  const s = String(name).trim();
  const excluded =
    /\b(world\s*of\s*warcraft|wow|gametime|game\s*time|diablo|overwatch|hearthstone|starcraft|call\s*of\s*duty|warzone|warcraft|battlefield|battlegrounds|battletech|membership|subscription|expansion|pack|pass|plus|bundle|edition|dlc|points|coins|tokens?|skins|console|controller|\d+\s*(?:m|mo|month|months|day|days|week|weeks|year|years|yr)|aylık)\b/i;
  if (excluded.test(s)) return false;
  return /^(?:blizzard|battle\.?net)\b/i.test(s) ||
    /\b(?:blizzard|battle\.?net)\s+(?:balance|gift\s*card|card|voucher|top[- ]?up|credit|e-?card)\b/i.test(s);
}

/**
 * 统一判断商品名称所属礼品卡系列（apple / playstation / xbox / steam / nintendo / uber / roblox / blizzard），非目标礼品卡返回 null
 */
export function detectBrandSeries(name) {
  if (isAppleBrandName(name)) return "apple";
  if (isPlayStationBrandName(name)) return "playstation";
  if (isXboxBrandName(name)) return "xbox";
  if (isSteamBrandName(name)) return "steam";
  if (isNintendoBrandName(name)) return "nintendo";
  if (isUberBrandName(name)) return "uber";
  if (isRobloxBrandName(name)) return "roblox";
  if (isBlizzardBrandName(name)) return "blizzard";
  return null;
}

export function roundNum(n, digits = 4) {
  const f = 10 ** digits;
  return Math.round(Number(n) * f) / f;
}
