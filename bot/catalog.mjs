import { BRAND_SERIES, COUNTRY_META } from "../scripts/utils.mjs";

const BRAND_BY_ID = new Map(BRAND_SERIES.map((b) => [b.id, b]));

const BRAND_ALIAS_LIST = {
  apple: ["apple", "苹果", "苹果卡", "appstore", "itunes", "ios", "pg", "果卡"],
  playstation: ["playstation", "ps", "psn", "ps5", "ps4", "索尼", "索尼卡", "大法"],
  xbox: ["xbox", "xb", "微软", "微软卡", "ms", "xgp"],
  steam: ["steam", "蒸汽", "st", "v社", "蒸汽卡"],
  nintendo: ["nintendo", "任天堂", "switch", "ns", "eshop", "老任"],
  uber: ["uber", "优步", "ubereats"],
  roblox: ["roblox", "罗布乐思", "rbx", "robux"],
  blizzard: ["blizzard", "暴雪", "战网", "bnet"],
};

const BRAND_ALIAS_MAP = new Map();
for (const [brandId, aliases] of Object.entries(BRAND_ALIAS_LIST)) {
  for (const alias of aliases) {
    BRAND_ALIAS_MAP.set(alias.toLowerCase(), brandId);
  }
}

const COUNTRY_MANUAL_ALIASES = {
  US: ["美国", "美区", "美服", "美", "usa", "us", "unitedstates"],
  GB: ["英国", "英区", "英服", "英", "uk", "gb", "britain", "unitedkingdom"],
  JP: ["日本", "日区", "日服", "日", "jp", "japan"],
  HK: ["香港", "港区", "港服", "中国香港", "hk", "hongkong"],
  TW: ["台湾", "台区", "台服", "中国台湾", "tw", "taiwan"],
  TR: ["土耳其", "土区", "土服", "土", "tr", "turkey", "turkiye"],
  NL: ["荷兰", "荷区", "荷服", "nl", "netherlands"],
  DE: ["德国", "德区", "德服", "德", "de", "germany"],
  FR: ["法国", "法区", "法服", "法", "fr", "france"],
  IT: ["意大利", "意区", "意服", "it", "italy"],
  ES: ["西班牙", "西区", "西服", "es", "spain"],
  PT: ["葡萄牙", "葡区", "葡服", "pt", "portugal"],
  BE: ["比利时", "比区", "be", "belgium"],
  AT: ["奥地利", "奥区", "at", "austria"],
  IE: ["爱尔兰", "爱区", "ie", "ireland"],
  FI: ["芬兰", "芬区", "fi", "finland"],
  CH: ["瑞士", "瑞区", "ch", "switzerland"],
  SE: ["瑞典", "se", "sweden"],
  NO: ["挪威", "no", "norway"],
  DK: ["丹麦", "dk", "denmark"],
  PL: ["波兰", "波区", "波服", "pl", "poland"],
  CZ: ["捷克", "cz", "czech", "czechia"],
  EU: ["欧洲", "欧元区", "欧区", "欧服", "eu", "europe"],
  CA: ["加拿大", "加区", "加服", "ca", "canada"],
  AU: ["澳大利亚", "澳洲", "澳区", "澳服", "au", "australia"],
  NZ: ["新西兰", "纽区", "nz", "newzealand"],
  BR: ["巴西", "巴区", "巴服", "br", "brazil"],
  MX: ["墨西哥", "墨区", "墨服", "mx", "mexico"],
  AR: ["阿根廷", "阿根", "ar", "argentina"],
  CL: ["智利", "cl", "chile"],
  CO: ["哥伦比亚", "co", "colombia"],
  AE: ["阿联酋", "阿区", "迪拜", "ae", "uae"],
  SA: ["沙特", "沙特阿拉伯", "沙区", "sa", "ksa", "saudi"],
  QA: ["卡塔尔", "qa", "qatar"],
  KW: ["科威特", "kw", "kuwait"],
  IN: ["印度", "印区", "印服", "in", "india"],
  ID: ["印尼", "印度尼西亚", "印尼区", "id", "indonesia"],
  SG: ["新加坡", "新区", "新服", "sg", "singapore"],
  MY: ["马来", "马来西亚", "马区", "马服", "my", "malaysia"],
  TH: ["泰国", "泰区", "泰服", "th", "thailand"],
  PH: ["菲律宾", "菲区", "ph", "philippines"],
  VN: ["越南", "越区", "vn", "vietnam"],
  KR: ["韩国", "韩区", "韩服", "kr", "korea", "southkorea"],
  NG: ["尼日利亚", "尼区", "尼服", "ng", "nigeria"],
  ZA: ["南非", "南非区", "za", "southafrica"],
  EG: ["埃及", "埃区", "eg", "egypt"],
  CN: ["中国", "国区", "国服", "中国大陆", "大陆", "cn", "china"],
  RU: ["俄罗斯", "俄区", "俄服", "ru", "russia"],
  UA: ["乌克兰", "乌区", "ua", "ukraine"],
  IL: ["以色列", "il", "israel"],
  GR: ["希腊", "gr", "greece"],
  HU: ["匈牙利", "hu", "hungary"],
  RO: ["罗马尼亚", "ro", "romania"],
  SK: ["斯洛伐克", "sk", "slovakia"],
  HR: ["克罗地亚", "hr", "croatia"],
  BG: ["保加利亚", "bg", "bulgaria"],
};

const COUNTRY_ALIAS_MAP = new Map();

// 自动从监控站 COUNTRY_META 注册全部 100+ 国家中英文名
for (const [code, meta] of Object.entries(COUNTRY_META)) {
  const upper = code.toUpperCase();
  COUNTRY_ALIAS_MAP.set(upper.toLowerCase(), upper);
  if (meta?.name) {
    const zh = meta.name.trim().toLowerCase();
    COUNTRY_ALIAS_MAP.set(zh, upper);
    COUNTRY_ALIAS_MAP.set(`${zh}区`, upper);
    COUNTRY_ALIAS_MAP.set(`${zh}服`, upper);
  }
  if (meta?.en) {
    COUNTRY_ALIAS_MAP.set(meta.en.trim().toLowerCase().replace(/\s+/g, ""), upper);
  }
}

// 人工高频简称覆盖优先级更高
for (const [code, aliases] of Object.entries(COUNTRY_MANUAL_ALIASES)) {
  for (const alias of aliases) {
    COUNTRY_ALIAS_MAP.set(alias.toLowerCase(), code);
  }
}

const SITE_ALIASES = {
  auto: "auto",
  自动: "auto",
  默认: "auto",
  取消: "auto",
  最便宜: "auto",
  statero: "tamana",
  tamana: "tamana",
  cryptorefills: "cryptorefills",
  coinsbee: "coinsbee",
  tokenstore: "tokenstore",
  coingate: "coingate",
  bytetopup: "bytetopup",
  bitrefill: "bitrefill",
  kryptomate: "kryptomate",
  bitgift: "bitgift",
  recharge: "recharge",
  instantgaming: "instantgaming",
  ig: "instantgaming",
  driffle: "driffle",
  turgame: "turgame",
  oyunfor: "oyunfor",
  jbhifi: "jbhifi",
  prezzee: "prezzee_au",
  prezzee_au: "prezzee_au",
};

export function resolveBrand(token) {
  if (!token) return null;
  const clean = String(token).trim().toLowerCase().replace(/系列$/u, "");
  return BRAND_ALIAS_MAP.get(clean) || null;
}

export function getBrandMeta(brandId) {
  const found = BRAND_BY_ID.get(brandId);
  if (found) return found;
  return { id: brandId, name: brandId, icon: "🎁" };
}

export function resolveCountry(token) {
  if (!token) return null;
  const clean = String(token)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/地区$/u, "");
  if (COUNTRY_ALIAS_MAP.has(clean)) return COUNTRY_ALIAS_MAP.get(clean);
  if (clean.endsWith("区") || clean.endsWith("服")) {
    const trimmed = clean.slice(0, -1);
    if (COUNTRY_ALIAS_MAP.has(trimmed)) return COUNTRY_ALIAS_MAP.get(trimmed);
  }
  return null;
}

export function getCountryMeta(countryCode, latestData = null) {
  const code = String(countryCode || "").toUpperCase();
  const fromData = latestData?.countries?.[code];
  const fromStatic = COUNTRY_META[code];
  return {
    code,
    name: fromData?.name || fromStatic?.name || code,
    en: fromData?.en || fromStatic?.en || code,
    flag: fromData?.flag || fromStatic?.flag || "🏳️",
    currency: fromData?.currency || fromStatic?.currency || "USD",
  };
}

export function resolveSiteId(token, sitesMeta = null) {
  if (!token) return null;
  const clean = String(token).trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (SITE_ALIASES[clean]) return SITE_ALIASES[clean];
  const rawLower = String(token).trim().toLowerCase();
  if (SITE_ALIASES[rawLower]) return SITE_ALIASES[rawLower];
  if (sitesMeta && typeof sitesMeta === "object") {
    for (const [id, info] of Object.entries(sitesMeta)) {
      if (id.toLowerCase() === rawLower) return id;
      if (info?.name && info.name.toLowerCase().replace(/\s+/g, "") === clean) return id;
    }
  }
  return null;
}

/**
 * 解析规格面值 Token：如 100 / 50.5 / 100USD / 100美元 / 50欧 / 5000日元 / 25刀
 */
export function parseFaceValueToken(token) {
  if (token === null || token === undefined) return null;
  const s = String(token).trim();
  const m = s.match(
    /^(\d+(?:\.\d+)?)(?:[a-zA-Z]{2,4}|美元|美金|刀|欧|欧元|英镑|镑|日元|円|里拉|港币|港元|台币|澳元|加元|韩元|卢比|泰铢|比索|雷亚尔|元|块)?$/u
  );
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function formatFaceValue(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val ?? "");
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

export { BRAND_SERIES, COUNTRY_META };
