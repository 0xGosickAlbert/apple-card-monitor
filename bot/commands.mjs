import { createHash } from "node:crypto";
import {
  formatFaceValue,
  getBrandMeta,
  getCountryMeta,
  parseFaceValueToken,
  resolveBrand,
  resolveCountry,
  resolveSiteId,
} from "./catalog.mjs";
import { getShanghaiTimeParts } from "./db.mjs";
import { queryCountryOverview, queryQuote } from "./pricing.mjs";
import { extractInvoicePayment, checkProxyExits, validateProxies } from "./bitrefill-client.mjs";

const SEP = "--------------------";

function formatTimeCN(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return getShanghaiTimeParts(d).dateTime;
}

function formatShortTimeCN(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const full = getShanghaiTimeParts(d).dateTime;
  return full.slice(5, 16);
}

function quotaSource(q) {
  if (q.observation) return "（官网校正后估算）";
  if (q.needsReview) return "（订单估算，官网读数已过期）";
  return "（订单估算）";
}

function quotaUpdate(q) {
  if (q.observation) return `官网下次更新: ${formatShortTimeCN(q.observation.updateAt)}，届时请复核`;
  if (q.needsReview) return "官网更新时间已到，请重新核对限额";
  return q.nextRestoreAt
    ? `下次恢复时间: ${formatShortTimeCN(q.nextRestoreAt)} (+${q.nextRestoreCount || 1}笔)`
    : "过去24小时未查到已交付订单";
}

function balanceQuota(q, label) {
  if (!q) return `${label}: 获取失败`;
  const obs = q.observation;
  const pq = q.productQuota;
  const ukLine = pq
    ? `英国区限额: ${pq.remaining}/${pq.limit} 笔${
        pq.remaining < pq.limit && pq.nextRestoreAt
          ? ` (${formatShortTimeCN(pq.nextRestoreAt)} +${pq.nextRestoreCount || 1}笔)`
          : ""
      }`
    : null;
  return [
    `${label}: ${q.remaining}/${q.limit} 笔${quotaSource(q)}`,
    obs ? `官网记录: ${formatShortTimeCN(obs.at)} 剩余 ${obs.remaining} 笔` : null,
    obs ? `仅按订单估算剩余 ${q.orderRemaining} 笔` : null,
    q.depositCount ? `近24小时含余额充值 ${q.depositCount} 笔` : null,
    quotaUpdate(q),
    ukLine,
  ].filter(Boolean).join("\n");
}

function money(n) {
  return Number(n || 0).toFixed(2);
}

function formatPayAmount(amount, currency) {
  const num = Number(amount);
  const cur = String(currency || "").toUpperCase();
  if (!Number.isFinite(num)) return "-";
  if (cur === "BTC" || cur === "ETH") {
    return `${Number(num.toFixed(8))} ${cur}`;
  }
  return `${num.toFixed(2)} ${cur || "USD"}`;
}

const BITREFILL_STATUS_ZH = {
  pending_confirm: "待确认",
  paying: "处理中",
  complete: "已完成",
  partial: "部分成功",
  failed: "失败",
  expired: "已过期",
  cancelled: "已取消",
};

function shiftDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const pad = (v) => String(v).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/**
 * 群名规范化比对（忽略中间空格与大小写，避免 "Card库存管理" 与 "Card 库存管理" 误判）
 */
function normalizeGroupKey(name) {
  return String(name || "")
    .replace(/\s+/g, "")
    .trim()
    .toLowerCase();
}

function groupListIncludes(list, chatId) {
  if (!Array.isArray(list) || !list.length) return false;
  const target = normalizeGroupKey(chatId);
  if (!target) return false;
  return list.some((g) => normalizeGroupKey(g) === target);
}

/**
 * 去除微信群 @机器人昵称 前缀（兼容微信 U+2005/U+2006/U+200B/全角空格 与换行 @）
 */
export function stripAtPrefix(rawText, botName = "") {
  let text = String(rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/^[\u200b\ufeff]+/, "")
    .trim();
  let mentioned = false;

  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^@${escaped}[\\s\\u2005\\u2006\\u200b\\u3000\\u00a0]*`, "i");
    if (re.test(text)) {
      text = text.replace(re, "").trim();
      mentioned = true;
    }
  }
  // 通用处理：@任意昵称 + 微信特殊空格/普通空格/换行（支持昵称含普通空格后跟 U+2005 的微信原生 @ 格式）
  if (!mentioned && /^@[^\n\u2005\u2006\u3000]{1,40}[\u2005\u2006\u3000\u00a0]+/.test(text)) {
    text = text.replace(/^@[^\n\u2005\u2006\u3000]{1,40}[\u2005\u2006\u3000\u00a0]+/, "").trim();
    mentioned = true;
  }
  if (!mentioned && /^@[^\s\u2005\u2006\u200b\u3000\u00a0\n]+[\s\u2005\u2006\u200b\u3000\u00a0]+/.test(text)) {
    text = text
      .replace(/^@[^\s\u2005\u2006\u200b\u3000\u00a0\n]+[\s\u2005\u2006\u200b\u3000\u00a0]+/, "")
      .trim();
    mentioned = true;
  }

  return { text, mentioned };
}

/**
 * 将首行指令拆分为规范 token（兼容空格、+号分隔、以及连写如 入库AT 10、AT10、GB20）
 */
function tokenizeCommandLine(firstLine) {
  let line = String(firstLine || "").trim();
  if (!line) return [];

  // 采购指令中允许 "5+20" / "5*2+20" 作为组合面值整体；非面值处的 "+" 仍兼容当空格分隔
  const isBuyLine =
    /^(?:采购-[12]|买卡-[12]|代买-[12]|买-[12]|bf买-[12]|采购|买卡|代买|买|bf买)(?:$|\s|[+＋]|[A-Za-z])/iu.test(
      line
    );
  if (isBuyLine) {
    line = line.replace(/[+＋](?=\s*\d+(?:\.\d+)?[张个件套组份])/gu, " ");
    while (/(\d)\s*[+＋]\s*(\d)/.test(line)) {
      const next = line.replace(
        /(\d)\s*[+＋]\s*(\d+(?:\.\d+)?(?:[*×x]\d+)?)(?![张个件套组份])/gu,
        "$1+$2"
      );
      if (next === line) break;
      line = next;
    }
    line = line.replace(/(?<!\d)[+＋]|[+＋](?!\d)/g, " ");
  }

  // 兼容用户输入 "+" 作为分隔符，例如 "入库+AT+10+XXXX" 或 "出库+GB+20"
  const rawParts = line
    .split(isBuyLine ? /\s+/ : /[\s+＋]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const out = [];
  for (let i = 0; i < rawParts.length; i++) {
    const tk = rawParts[i];

    // 首 token 连写指令+国家，例如 "入库AT" / "出库GB" / "查询AT" / "查价IE" / "采购AT10" / "采购GB5+20"
    if (i === 0) {
      const cmdGlue = tk.match(
        /^(入库|加卡|录卡|进货|出库|提取|取卡|发卡|提卡|查询|库存|查库存|查价|报价|统计|查单|退回|作废|采购-[12]|买卡-[12]|代买-[12]|买-[12]|采购|买卡|代买|买)([A-Za-z]{2,}(?:\d+(?:\.\d+)?(?:[*×x]\d+)?(?:[+＋]\d+(?:\.\d+)?(?:[*×x]\d+)?)*)?)?$/iu
      );
      if (cmdGlue && cmdGlue[2]) {
        out.push(cmdGlue[1]);
        const rest = cmdGlue[2];
        const countryNum = rest.match(/^([A-Za-z]{2,3})(.+)$/);
        if (countryNum && /^\d/.test(countryNum[2]) && resolveCountry(countryNum[1])) {
          out.push(countryNum[1], countryNum[2]);
        } else {
          out.push(rest);
        }
        continue;
      }
    }

    // 前置参数位兼容国家+面值连写，如 "AT10"、"GB20"、"GB5+20"（排除 LK12位订单号、长卡密及确认/查单类指令）
    const cmd0 = out[0] || "";
    const allowCountryFaceSplit =
      ![
        "查单",
        "订单",
        "查订单",
        "单号",
        "退回",
        "回库",
        "撤回出库",
        "撤销提取",
        "作废",
        "坏卡",
        "确认",
        "确认买",
        "确认采购",
        "取消",
        "取消买",
        "取消采购",
        "查买",
        "采购单",
        "买单",
        "bf订单",
      ].includes(cmd0);
    if (allowCountryFaceSplit && out.length >= 1 && out.length <= 2 && !/^LK\d{12}$/i.test(tk)) {
      const cn = tk.match(/^([A-Za-z]{2,3})(\d{1,6}(?:\.\d{1,2})?(?:[*×x]\d+)?(?:[+＋]\d+(?:\.\d+)?(?:[*×x]\d+)?)*)$/u);
      if (cn && resolveCountry(cn[1])) {
        out.push(cn[1], cn[2]);
        continue;
      }
    }

    out.push(tk);
  }
  return out;
}

/**
 * 解析成本标记，如：成本680 / 成本¥680 / 成本$95 / 进价680 / cost=95usd
 */
function parseCostToken(token, cnyRate) {
  const s = String(token || "").trim();
  const m = s.match(
    /^(?:成本|进价|单价|cost)[:=：]?\s*(¥|￥|\$|usd|cny|rmb)?\s*(\d+(?:\.\d+)?)\s*(¥|￥|\$|usd|u|美元|美金|刀|元|cny|rmb)?$/i
  );
  if (!m) return null;
  const prefix = (m[1] || "").toLowerCase();
  const num = Number(m[2]);
  const suffix = (m[3] || "").toLowerCase();
  if (!(num > 0)) return null;

  const isUsd =
    prefix === "$" ||
    prefix === "usd" ||
    ["$", "usd", "u", "美元", "美金", "刀"].includes(suffix);
  if (isUsd) {
    return { costUsd: num, costCny: Number((num * cnyRate).toFixed(2)) };
  }
  return { costCny: num, costUsd: cnyRate > 0 ? Number((num / cnyRate).toFixed(4)) : null };
}

/**
 * 解析数量标记，如：2 / 2张 / x2 / *2 / 2套
 */
function parseQtyToken(token) {
  const s = String(token || "").trim();
  const m = s.match(/^(?:[xX*×])?(\d+)(?:张|个|件|套|组|份)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

/**
 * 解析单个或组合面值 Token：
 * - 单面值: "10" / "20GBP" -> { faceValues: [10], hasExplicitCombo: false }
 * - 组合面值: "5+20" / "5+5+20" / "5*2+20" -> { faceValues: [5, 5, 20], hasExplicitCombo: true }
 */
function parseComboFaceValuesToken(token) {
  const s = String(token || "").trim();
  if (!s) return null;
  const parts = s
    .split(/[+＋]/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!parts.length) return null;

  const faceValues = [];
  let hasExplicitMul = false;
  for (const part of parts) {
    const mulMatch = part.match(/^(.+?)[*×x](\d+)$/iu);
    if (mulMatch) {
      const fv = parseFaceValueToken(mulMatch[1]);
      const cnt = Number(mulMatch[2]);
      if (!fv || !Number.isInteger(cnt) || cnt < 1 || cnt > 20) return null;
      if (cnt > 1) hasExplicitMul = true;
      for (let i = 0; i < cnt; i++) faceValues.push(fv);
    } else {
      const fv = parseFaceValueToken(part);
      if (!fv) return null;
      faceValues.push(fv);
    }
    if (faceValues.length > 40) return null;
  }

  return {
    faceValues,
    hasExplicitCombo: parts.length > 1 || hasExplicitMul,
  };
}

/**
 * 若首 token 为显式品牌名则消费之，否则默认返回 defaultBrand（当前默认 apple）
 */
function extractOptionalBrand(tokens, defaultBrand = "apple") {
  if (tokens.length > 0) {
    const maybeBrand = resolveBrand(tokens[0]);
    if (maybeBrand) {
      return { brand: maybeBrand, rest: tokens.slice(1), explicit: true };
    }
  }
  return { brand: defaultBrand, rest: tokens, explicit: false };
}

function buildHelpText(defaultMargin, feePct) {
  return [
    "----使用说明------",
    "#Apple 礼品卡库存 & 比价助手",
    SEP,
    "入库 AT 10 兑换码 [成本80]",
    "  (支持换行贴多条兑换码批量入库)",
    "出库 GB 20 [数量] [备注]",
    "查询 [国家缩写] [面值]",
    "统计 [今日/昨日/本周/本月/国家/面值]",
    "查单 [LK订单编号]",
    "退回 <LK订单编号/卡片ID>",
    "作废 <卡片ID/完整卡密> [原因]",
    SEP,
    "查价 AT 10 [临时系数] (默认Apple)",
    "查价 AT (查看该国全部面值报价)",
    `设系数 AT 1.15 (默认${defaultMargin}, 费率${feePct}%)`,
    "锁站 AT statero (或 自动)",
    "规则 / 流水 [10] / 群ID",
    SEP,
    "Bitrefill 采购 (仅指定群内店主 @机器人 可用):",
    "  余额 / 余额-1 / 余额-2",
    "  账号-1 充值 10 / 账号-2 充值 10（USD 余额，USDT / BSC）",
    "  校正限额-1 / 校正限额-2 剩余笔数 YYYY-MM-DD HH:mm（官网下次更新时间，北京时间）",
    "  采购-1 AT 10 [数量] [入库]  (账号1，可简写「采购」)",
    "  采购 GB 5+20 [套数] [入库]  (多面值合单一键采购)",
    "  采购 GB 25  (无单档位自动拆成 20+5 合单采购)",
    "  采购-2 GB 20 [数量] [入库]  (账号2)",
    "  采购 测试 10  (免费测试卡演练)",
    "  确认 <4位码>  |  取消 <4位码>  |  查买 [单号]",
    SEP,
    "待办提醒 (每次回复尾部自动展示):",
    "  代办 <事情内容>  |  代办 (查看)",
    "  完成代办 <编号>  |  清代办",
    SEP,
    "说明: 群内 @机器人 后发指令即可",
  ].join("\n");
}

function formatQuoteReply(q, skuStats, actor) {
  const cLabel = `${q.countryMeta.code} ${q.countryMeta.name}`;
  const fvLabel = `${formatFaceValue(q.faceValue)} ${q.currency}`;
  const brandTag = q.brandMeta?.id === "apple" ? "" : `${q.brandMeta.name} `;

  if (!q.ok) {
    const lines = [
      "----查价无单卡报价------",
      `#${brandTag}${q.countryMeta.code} ${fvLabel}`,
      SEP,
    ];
    if (q.availableFaces?.length) {
      lines.push(`在售面值: ${q.availableFaces.map(formatFaceValue).join(" / ")} ${q.currency}`);
    } else {
      lines.push("监控站暂无该规格报价");
    }
    if (q.splitPlans?.length) {
      const p = q.splitPlans[0];
      const legDesc = p.legs
        .map((l) => `${formatFaceValue(l.fv)}${l.qty > 1 ? `×${l.qty}` : ""}(${l.siteName})`)
        .join(" + ");
      lines.push(`拆分方案: ${legDesc} = $${money(p.totalUsd)} (¥${money(p.totalUsd * q.cnyRate)})`);
    }
    lines.push(SEP, `当前库存: ${skuStats?.count || 0}张`);
    if (actor) lines.push(`记录客服: ${actor}`);
    return lines.join("\n");
  }

  const p = q.pricing;
  const ref = q.refOffer;
  const stockTag = ref.inStock ? "有货" : "缺货";
  const baseMode =
    q.baseSite === "auto"
      ? "自动最低"
      : q.matchedBaseOffer
        ? "已锁定"
        : "锁站无货,按最低";
  const feePctStr = (q.platformFeeRate * 100).toFixed(1);

  const lines = [
    "----查价结果------",
    `#${brandTag}${cLabel} ${fvLabel}`,
    SEP,
    `成本价: $${money(p.costUsd)} ≈ ¥${money(p.costCny)}`,
    `基准站: ${ref.siteName} (${baseMode}·${stockTag}·汇率比${ref.calcFxRatio.toFixed(2)}%)`,
    `参考售价: ¥${money(p.refPriceCny)} (系数 ${q.marginFactor})`,
    `预计净利: ¥${money(p.netProfitCny)} (净利率 ${p.realNetMarginPct.toFixed(2)}%)`,
    `费用明细: 毛利${p.grossMarginPct.toFixed(2)}% - ${feePctStr}%费¥${money(p.platformFeeCny)}`,
  ];

  if (q.inStockTop.length > 0) {
    lines.push(SEP, "全网低价 Top3:");
    q.inStockTop.forEach((o, i) => {
      const cny = o.calcPayUsd * q.cnyRate;
      const stockStr =
        typeof o.stockCount === "number" && o.stockCount > 0 ? ` 余${o.stockCount}` : "";
      lines.push(`  ${i + 1}. ${o.siteName}: $${money(o.calcPayUsd)} (¥${money(cny)})${stockStr}`);
    });
  } else {
    lines.push("全网状态: 当前 10 站该规格均缺货");
  }

  if (q.splitPlans?.length) {
    const sp = q.splitPlans[0];
    const saveUsd = q.inStockTop[0] ? q.inStockTop[0].calcPayUsd - sp.totalUsd : 0;
    const legDesc = sp.legs
      .map((l) => `${formatFaceValue(l.fv)}${l.qty > 1 ? `×${l.qty}` : ""}(${l.siteName})`)
      .join(" + ");
    lines.push(
      `拆分更省: ${legDesc} = $${money(sp.totalUsd)} (¥${money(sp.totalUsd * q.cnyRate)}${saveUsd > 0 ? `, 省¥${money(saveUsd * q.cnyRate)}` : ""})`
    );
  }

  lines.push(SEP);
  if (skuStats && skuStats.count > 0) {
    let invLine = `当前库存: ${skuStats.count}张`;
    if (skuStats.avgCostCny !== null) {
      const ownNet = p.refPriceCny - skuStats.avgCostCny - p.platformFeeCny;
      const ownRate = p.refPriceCny > 0 ? (ownNet / p.refPriceCny) * 100 : 0;
      invLine += ` (均价 ¥${money(skuStats.avgCostCny)})`;
      lines.push(invLine);
      lines.push(`自持净利: ¥${money(ownNet)}/张 (净利率 ${ownRate.toFixed(2)}%)`);
    } else {
      lines.push(invLine);
    }
  } else {
    lines.push("当前库存: 0张");
  }
  lines.push(`数据更新: ${formatShortTimeCN(q.generatedAt)} | 汇率 ${q.cnyRate.toFixed(3)}`);
  if (actor) lines.push(`记录客服: ${actor}`);
  return lines.join("\n");
}

export class CommandEngine {
  constructor({ db, monitorStore, config, bitrefillClient = null, bitrefillClients = null, checkExits = checkProxyExits }) {
    this.db = db;
    this.monitorStore = monitorStore;
    this.config = config;
    this.bitrefillClients = {
      1: bitrefillClients?.[1] || bitrefillClient || null,
      2: bitrefillClients?.[2] || null,
    };
    this.bitrefill = this.bitrefillClients[1];
    this.checkExits = checkExits;
    this.defaultBrand = config.defaultBrand || "apple";
    this._lastDepositAt = new Map();
    this._issuedDepositAddresses = new Set();
    this._depositBusy = false;
  }

  _getBitrefillClient(account = 1) {
    const acc = Number(account) === 2 ? 2 : 1;
    return this.bitrefillClients?.[acc] || (acc === 1 ? this.bitrefill : null);
  }

  _hasSecondBitrefillAccount() {
    const c2 = this._getBitrefillClient(2);
    return Boolean(c2 && typeof c2.isConfigured === "function" && c2.isConfigured());
  }

  _getAccountDailyLimit(account = 1) {
    return Number(account) === 2
      ? this.config.bitrefill?.dailyLimit2 || 15
      : this.config.bitrefill?.dailyLimit || 25;
  }

  _quotaKey(account = 1) {
    const acc = Number(account) === 2 ? 2 : 1;
    const client = this._getBitrefillClient(acc);
    const identity = client?.apiId || client?.apiKey;
    return identity ? `bf_quota_${acc}_` + createHash("sha256").update(identity).digest("hex") : null;
  }

  _quotaObservation(account) {
    const acc = Number(account) === 2 ? 2 : 1;
    const key = this._quotaKey(acc);
    const raw = key && this.db.getSetting(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  _recordQuota(account, tokens) {
    const acc = Number(account) === 2 ? 2 : 1;
    const key = this._quotaKey(acc);
    if (!key) return `账号${acc}未配置`;
    if (tokens.length === 2 && tokens[1] === "清除") {
      this.db.setSetting(key, "");
      return `已清除账号${acc}的官网限额记录，恢复订单估算。`;
    }
    const [, count, date, time] = tokens;
    const limit = this._getAccountDailyLimit(acc);
    const remaining = Number(count);
    const at = Date.now();
    const updateAt = Date.parse(`${date}T${time}:00+08:00`);
    if (tokens.length !== 4 || !/^\d+$/.test(count) || remaining > limit ||
        !Number.isFinite(updateAt) || formatTimeCN(updateAt).slice(0, 16) !== `${date} ${time}` ||
        updateAt <= at || updateAt > at + 86400000) {
      return `格式: 校正限额-${acc} 剩余笔数 YYYY-MM-DD HH:mm\n剩余笔数须为 0 至 ${limit}，请填写未来24小时内的官网下次更新时间（北京时间）。`;
    }
    this.db.setSetting(key, JSON.stringify({ limit, remaining, at, updateAt }));
    return `已记录账号${acc}官网剩余 ${remaining}/${limit} 笔，${date} ${time} 更新后请复核。校正仅影响本地估算，不能提高官网限额。\n发送「校正限额-${acc} 清除」可撤销。`;
  }

  _getUkDailyLimit() {
    return this.config.bitrefill?.ukDailyLimit || 5;
  }

  _isUkAppleItem(brand, country, isTest = false) {
    return (
      !isTest &&
      String(brand || "").toLowerCase() === "apple" &&
      String(country || "").toUpperCase() === "GB"
    );
  }

  /**
   * 构建所有回复消息尾部的待办提醒区块（有则列出，无则显示「待办事项: 无」）
   */
  _buildTodoFooter() {
    const openTodos = this.db.listTodos({ status: "open", limit: 15 });
    if (!openTodos.length) {
      return `${SEP}\n待办事项: 无`;
    }
    const lines = [SEP, "待办事项:"];
    openTodos.forEach((t, idx) => {
      lines.push(`${idx + 1}. [#${t.id}] ${t.content}`);
    });
    return lines.join("\n");
  }

  /**
   * 扩展消息入口：返回 { reply, replies }，支持单条指令连续发送多条独立消息
   * - replies[0] 为完整主回复（尾部自动附带待办事项）
   * - replies[1..] 为独立便于复制的纯文本消息（如纯兑换码、纯「确认 4301」，不附带待办尾部）
   */
  async handleMessageEx(params) {
    const res = await this._dispatchMessage(params);
    if (!res) return { reply: null, replies: [] };

    if (typeof res === "string") {
      const main = `${res}\n${this._buildTodoFooter()}`;
      return { reply: main, replies: [main] };
    }

    if (res.deposit) {
      const depText = String(res.deposit.text || "").trim() || null;
      return { reply: depText, replies: depText ? [depText] : [], deposit: res.deposit };
    }
    const baseText = String(res.text || "").trim();
    if (!baseText) return { reply: null, replies: [] };
    const main = `${baseText}\n${this._buildTodoFooter()}`;
    const extras = Array.isArray(res.extras)
      ? res.extras.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    return { reply: main, replies: [main, ...extras] };
  }

  /**
   * 统一消息入口（异步），返回主回复文本；返回 null 表示不触发（忽略普通群聊）
   * 任何有效回复尾部均自动附带当前待办事项
   */
  async handleMessage(params) {
    const { reply } = await this.handleMessageEx(params);
    return reply;
  }

  async _dispatchMessage({
    text,
    chatId = "",
    senderId = "",
    senderName = "",
    isGroup = false,
    isDirectCommand = false,
    botNameOverride = "",
    depositBridge = false,
  }) {
    const activeBotName = botNameOverride || this.config.wechat?.botName || "";
    const { text: cleanText, mentioned } = stripAtPrefix(text, activeBotName);
    if (!cleanText) return null;

    const actor = senderName || senderId || "系统";
    const lines = cleanText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return null;

    const tokens = tokenizeCommandLine(lines[0]);
    if (!tokens.length) return null;
    const cmd = tokens[0].toLowerCase();

    // 「群ID」指令不受白名单限制，方便查看会话标识
    if (["群id", "chatid", "查看群id", "本群id"].includes(cmd)) {
      const inWhite = groupListIncludes(this.config.allowedGroups, chatId);
      return [
        "----会话信息------",
        `#${chatId || "(空)"}`,
        SEP,
        `类型: ${isGroup ? "群聊" : "私聊"}`,
        `白名单: ${
          !isGroup
            ? this.config.allowPrivate
              ? "私聊已开放"
              : "私聊未开放"
            : this.config.allowedGroups.length === 0
              ? "未设限制(监听群可用)"
              : inWhite
                ? "已在白名单"
                : "未在白名单"
        }`,
        SEP,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    // 权限 / 白名单 / 群内 @机器人 门禁
    if (!isDirectCommand) {
      if (isGroup) {
        if (this.config.allowedGroups.length > 0 && !groupListIncludes(this.config.allowedGroups, chatId)) {
          return null;
        }
        if (this.config.requireAtInGroup && !mentioned) {
          return null;
        }
      } else if (!this.config.allowPrivate) {
        return null;
      }
    }

    if (["帮助", "菜单", "指令", "help", "/help", "?"].includes(cmd)) {
      return buildHelpText(
        this.config.defaultMarginFactor,
        (this.config.platformFeeRate * 100).toFixed(1)
      );
    }

    if (["入库", "加卡", "录卡", "进货"].includes(cmd)) {
      return this.handleStockIn({
        tokens: tokens.slice(1),
        extraLines: lines.slice(1),
        actor,
        chatId,
      });
    }

    if (["查询", "库存", "查库存", "余量"].includes(cmd)) {
      return this.handleInventoryQuery({ tokens: tokens.slice(1), actor });
    }

    if (["出库", "提取", "取卡", "发卡", "提卡"].includes(cmd)) {
      return this.handleExtract({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["统计", "报表", "汇总"].includes(cmd)) {
      return this.handleStats({ tokens: tokens.slice(1), actor });
    }

    if (["查单", "订单", "查订单", "单号"].includes(cmd)) {
      return this.handleOrderQuery({ tokens: tokens.slice(1), actor });
    }

    if (["退回", "回库", "撤回出库", "撤销提取"].includes(cmd)) {
      return this.handleReturn({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["作废", "坏卡"].includes(cmd)) {
      return this.handleVoid({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["流水", "日志", "记录", "明细"].includes(cmd)) {
      return this.handleLogs({ tokens: tokens.slice(1), actor });
    }

    if (["查价", "价格", "报价", "利润", "测算", "比价"].includes(cmd)) {
      return this.handlePriceQuery({ tokens: tokens.slice(1), actor });
    }

    if (["设系数", "改系数", "利润系数", "系数"].includes(cmd)) {
      return this.handleSetMargin({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["锁站", "基准站", "设基准站"].includes(cmd)) {
      return this.handleSetBaseSite({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["规则", "系数列表", "定价规则"].includes(cmd)) {
      return this.handleListRules(actor);
    }

    // ==================== 待办事项指令（支持连写与多行内容） ====================
    if (["完成代办", "完成待办", "删代办", "删待办", "删除代办", "删除待办", "消代办", "消待办"].includes(cmd)) {
      return this.handleTodoComplete({ tokens: tokens.slice(1), actor, chatId });
    }
    if (["清代办", "清空代办", "清待办", "清空待办"].includes(cmd)) {
      return this.handleTodoClear({ actor, chatId });
    }
    if (["代办列表", "待办列表", "查代办", "查待办", "查看代办", "查看待办", "待办事项", "代办事项"].includes(cmd)) {
      return this.handleTodoList({ actor });
    }
    const todoAddMatch = cleanText.match(/^(?:加代办|记代办|加待办|记待办|代办|待办|todo)(?:[\s:：]+([\s\S]*)|([^\s\d][\s\S]*))?$/iu);
    if (todoAddMatch) {
      const content = String(todoAddMatch[1] ?? todoAddMatch[2] ?? "").trim();
      if (!content) {
        return this.handleTodoList({ actor });
      }
      return this.handleTodoAdd({ content, actor, chatId });
    }

    // ==================== Bitrefill 采购指令（三重安全门禁，支持双账号 采购-1 / 采购-2 / 余额-1 / 余额-2 / 账号-1 充值） ====================
    if (cmd === "充值" || /^账号-\d+$/.test(cmd)) {
      if (!isGroup || !mentioned || !activeBotName ||
          !String(text).trim().startsWith("@" + activeBotName)) return null;
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      const depositMatch = cleanText.match(/^账号-([12])[ \t]+充值[ \t]+([0-9]{1,4}(?:\.[0-9]{1,2})?)(?: *USDT)?$/i);
      const amount = depositMatch?.[2];
      if (!amount || Number(amount) <= 0 || Number(amount) > 2000)
        return "请指定账号，发送「@机器人 账号-1 充值 10」或「@机器人 账号-2 充值 10」。金额须大于 0，最多两位小数，实际限额以官网为准。";
      if (!depositBridge) return "充值二维码需要新版 Windows 微信桥接端。";
      return this.handleBitrefillDeposit({
        account: Number(depositMatch[1]),
        amount: Number(amount),
      });
    }
    const quotaFixMatch = cmd.match(/^校正限额(?:-([12]))?$/u);
    if (quotaFixMatch) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      const acc = quotaFixMatch[1] ? Number(quotaFixMatch[1]) : 1;
      return this._recordQuota(acc, tokens);
    }
    const balMatch = cmd.match(/^(余额|查余额|bf余额|bitrefill余额)(?:-([12]))?$/u);
    if (balMatch) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      const acc = balMatch[2] ? Number(balMatch[2]) : null;
      return this.handleBitrefillBalance({ actor, account: acc });
    }

    const buyMatch = cmd.match(/^(采购|买|买卡|代买|bf买)(?:-([12]))?$/u);
    if (buyMatch) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      const acc = buyMatch[2] ? Number(buyMatch[2]) : 1;
      return this.handleBitrefillPrepare({
        tokens: tokens.slice(1),
        actor,
        chatId,
        account: acc,
      });
    }

    if (["确认", "确认买", "确认采购"].includes(cmd)) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      return this.handleBitrefillConfirm({
        tokens: tokens.slice(1),
        actor,
        chatId,
      });
    }

    if (["取消", "取消买", "取消采购"].includes(cmd)) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      return this.handleBitrefillCancel({
        tokens: tokens.slice(1),
        actor,
        chatId,
      });
    }

    if (["查买", "采购单", "买单", "bf订单", "bf查单"].includes(cmd)) {
      const gate = this._checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand });
      if (!gate.ok) return gate.reply;
      return this.handleBitrefillQuery({
        tokens: tokens.slice(1),
        actor,
      });
    }

    // 快捷查价免前缀：支持 "AT 10" / "AT 10 1.2" 或带系列 "苹果 荷兰 100" / "ps 美区 50"
    if (lines.length === 1 && tokens.length >= 2 && tokens.length <= 4) {
      const { rest } = extractOptionalBrand(tokens, this.defaultBrand);
      if (rest.length >= 2 && rest.length <= 3) {
        const c = resolveCountry(rest[0]);
        const fv = parseFaceValueToken(rest[1]);
        const maybeMargin = rest[2] ? Number(rest[2]) : null;
        const validExtra =
          !rest[2] || (Number.isFinite(maybeMargin) && maybeMargin > 0.5 && maybeMargin < 5);
        if (c && fv && validExtra) {
          return this.handlePriceQuery({ tokens, actor });
        }
      }
    }

    // 被 @ 但无法识别指令时给出简洁提示；普通闲聊直接忽略
    if (mentioned || isDirectCommand) {
      return [
        "----指令未识别------",
        "#发送「帮助」查看格式",
        SEP,
        "入库 AT 10 兑换码",
        "出库 GB 20 [数量]",
        "查询 / 查价 AT 10 / 统计",
        SEP,
        `记录客服: ${actor}`,
      ].join("\n");
    }
    return null;
  }

  handleStockIn({ tokens, extraLines, actor, chatId }) {
    const { brand, rest } = extractOptionalBrand(tokens, this.defaultBrand);

    if (rest.length < 2) {
      return [
        "----入库格式错误------",
        "#默认 Apple 系列，无需写系列名",
        SEP,
        "单张: 入库 AT 10 兑换码 [成本80]",
        "批量: 首行写「入库 GB 20」，换行每行一条兑换码",
        SEP,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    const country = resolveCountry(rest[0]);
    const faceValue = parseFaceValueToken(rest[1]);
    if (!country) {
      return `----入库失败------\n无法识别国家缩写「${rest[0]}」(示例: AT / IE / GB / US / NL)`;
    }
    if (!faceValue) {
      return `----入库失败------\n无法识别面值规格「${rest[1]}」(示例: 10 / 20 / 50 / 100)`;
    }

    const latest = this.monitorStore.getSafe();
    const cnyRate = this.monitorStore.getCnyRate();
    const cMeta = getCountryMeta(country, latest);

    let costCny = null;
    let costUsd = null;
    let source = "";
    const noteParts = [];
    const inlineCodes = [];

    for (const tk of rest.slice(2)) {
      const parsedCost = parseCostToken(tk, cnyRate);
      if (parsedCost) {
        costCny = parsedCost.costCny;
        costUsd = parsedCost.costUsd;
        continue;
      }
      const srcMatch = tk.match(/^(?:渠道|来源|平台|站)[:=：]?(.*)$/u);
      if (srcMatch && srcMatch[1]) {
        source = srcMatch[1].trim();
        continue;
      }
      const noteMatch = tk.match(/^(?:备注|说明|单号|批次)[:=：]?(.*)$/u);
      if (noteMatch && noteMatch[1]) {
        noteParts.push(noteMatch[1].trim());
        continue;
      }
      if (extraLines.length === 0) {
        for (const piece of tk
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)) {
          inlineCodes.push(piece);
        }
      } else {
        noteParts.push(tk);
      }
    }

    const codes = extraLines.length > 0 ? extraLines : inlineCodes;
    if (!codes.length) {
      return "----入库失败------\n未检测到兑换码本体，请在指令后附带兑换码或换行粘贴。";
    }

    const res = this.db.addCards({
      brand,
      country,
      faceValue,
      currency: cMeta.currency,
      codes,
      costCny,
      costUsd,
      source,
      note: noteParts.join(" "),
      actor,
      chatId,
    });

    const fvStr = `${formatFaceValue(faceValue)} ${cMeta.currency}`;

    if (res.inserted.length === 0) {
      return [
        "----入库未新增------",
        `#${cMeta.code} ${fvStr} (重复跳过 ${res.duplicates.length}张)`,
        SEP,
        "提交的兑换码均已存在于库存中",
        SEP,
        `当前库存: ${res.skuStats.count}张`,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    const out = [
      "----入库成功------",
      `#${cMeta.code} ${fvStr} × ${res.inserted.length}张`,
      SEP,
    ];

    if (res.inserted.length === 1) {
      out.push(`卡密: ${res.inserted[0].code}`);
    } else {
      out.push(
        `成功入库: ${res.inserted.length}张${res.duplicates.length ? ` (重复跳过: ${res.duplicates.length}张)` : ""}`
      );
      if (res.inserted.length <= 5) {
        res.inserted.forEach((item, i) => out.push(`${i + 1}. ${item.code}`));
      } else {
        out.push(`首尾卡号: #${res.inserted[0].id} ~ #${res.inserted[res.inserted.length - 1].id}`);
      }
    }

    if (costCny !== null) {
      out.push(`单卡成本: ¥${money(costCny)}${costUsd ? ` ($${money(costUsd)})` : ""}`);
    }
    if (source) out.push(`采购渠道: ${source}`);
    if (noteParts.length) out.push(`入库备注: ${noteParts.join(" ")}`);

    out.push(
      SEP,
      `当前库存: ${res.skuStats.count}张${
        res.skuStats.avgCostCny !== null ? ` (均价 ¥${money(res.skuStats.avgCostCny)})` : ""
      }`,
      `记录客服: ${actor}`,
      `订单编号: ${res.orderNo}`
    );
    return out.join("\n");
  }

  handleInventoryQuery({ tokens, actor }) {
    let brand = this.defaultBrand;
    let country = null;
    let faceValue = null;

    for (const tk of tokens) {
      if (tk === "全部" || tk.toLowerCase() === "all") {
        brand = null;
        continue;
      }
      const b = resolveBrand(tk);
      if (b) {
        brand = b;
        continue;
      }
      if (!country) {
        const c = resolveCountry(tk);
        if (c) {
          country = c;
          continue;
        }
      }
      if (faceValue === null) {
        const fv = parseFaceValueToken(tk);
        if (fv) {
          faceValue = fv;
          continue;
        }
      }
      return `----查询失败------\n无法识别筛选条件「${tk}」。示例: 查询 / 查询 AT / 查询 GB 20`;
    }

    const rows = this.db.getInventorySummary({ brand, country, faceValue });
    const latest = this.monitorStore.getSafe();

    const scopeParts = [
      brand ? getBrandMeta(brand).name : "全部系列",
      country ? country : "",
      faceValue !== null ? formatFaceValue(faceValue) : "",
    ].filter(Boolean);
    const scopeLabel = scopeParts.length === 1 && !country ? `${scopeParts[0]} 全部库存` : scopeParts.join(" ");

    if (!rows.length) {
      return [
        "----库存查询结果------",
        `#${scopeLabel}`,
        SEP,
        "暂无在库礼品卡",
        SEP,
        "当前库存: 0张",
        `记录客服: ${actor}`,
      ].join("\n");
    }

    let totalCards = 0;
    let totalCostCny = 0;
    let costedCards = 0;
    const grouped = new Map();

    for (const r of rows) {
      totalCards += Number(r.count);
      totalCostCny += Number(r.totalCostCny || 0);
      costedCards += Number(r.costCount || 0);
      const gk = `${r.brand}|${r.country}`;
      if (!grouped.has(gk)) grouped.set(gk, []);
      grouped.get(gk).push(r);
    }

    const out = ["----库存查询结果------", `#${scopeLabel}`, SEP];

    for (const [gk, items] of grouped.entries()) {
      const [bId, cCode] = gk.split("|");
      const cMeta = getCountryMeta(cCode, latest);
      const bPrefix = bId !== this.defaultBrand ? `[${getBrandMeta(bId).name}] ` : "";
      out.push(`${bPrefix}${cMeta.code} (${cMeta.name}):`);
      for (const it of items) {
        const costInfo =
          it.avgCostCny !== null && it.avgCostCny !== undefined
            ? ` | 均价 ¥${money(it.avgCostCny)}`
            : "";
        out.push(`  ${formatFaceValue(it.faceValue)} ${it.currency} × ${it.count}张${costInfo}`);
      }
    }

    out.push(SEP, `当前库存: ${totalCards}张`);
    if (costedCards > 0) {
      out.push(`已知货值: ¥${money(totalCostCny)}`);
    }
    out.push(`记录客服: ${actor}`);
    return out.join("\n");
  }

  handleExtract({ tokens, actor, chatId }) {
    const { brand, rest } = extractOptionalBrand(tokens, this.defaultBrand);

    if (rest.length < 2) {
      return [
        "----出库格式错误------",
        "#默认 Apple 系列，无需写系列名",
        SEP,
        "格式: 出库 <国家缩写> <面值> [数量] [备注]",
        "示例: 出库 AT 10 / 出库 GB 20 2张",
        SEP,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    const country = resolveCountry(rest[0]);
    const faceValue = parseFaceValueToken(rest[1]);
    if (!country) {
      return `----出库失败------\n无法识别国家缩写「${rest[0]}」(示例: AT / IE / GB)`;
    }
    if (!faceValue) {
      return `----出库失败------\n无法识别面值规格「${rest[1]}」(示例: 10 / 20)`;
    }

    let quantity = 1;
    const noteParts = [];
    for (const tk of rest.slice(2)) {
      if (quantity === 1 && noteParts.length === 0) {
        const q = parseQtyToken(tk);
        if (q) {
          quantity = q;
          continue;
        }
      }
      noteParts.push(tk.replace(/^(?:备注|单号)[:=：]?/u, ""));
    }
    const note = noteParts.join(" ").trim();

    // 联动监控站获取当前参考售价（记录台账与利润统计）
    const latest = this.monitorStore.getSafe();
    const rule = this.db.getPricingRule(brand, country);
    const marginFactor = rule?.margin_factor || this.config.defaultMarginFactor;
    const baseSite = rule?.base_site || "auto";
    let quote = null;
    if (latest) {
      quote = queryQuote(latest, {
        brand,
        country,
        faceValue,
        marginFactor,
        baseSite,
        platformFeeRate: this.config.platformFeeRate,
        includeSplits: false,
      });
    }
    const refPriceCny = quote?.ok ? Number(quote.pricing.refPriceCny.toFixed(2)) : null;

    const res = this.db.extractCards({
      brand,
      country,
      faceValue,
      quantity,
      actor,
      chatId,
      note,
      refPriceCny,
      platformFeeRate: this.config.platformFeeRate,
    });

    const cMeta = getCountryMeta(country, latest);
    const fvStr = `${formatFaceValue(faceValue)} ${cMeta.currency}`;

    if (!res.ok) {
      return [
        "----库存不足------",
        `#${cMeta.code} ${fvStr} (请求 ${res.requested}张)`,
        SEP,
        `当前库存: ${res.availableCount}张`,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    const out = [
      "----出库成功------",
      `#${cMeta.code} ${formatFaceValue(faceValue)} ${res.cards[0].currency} × ${res.cards.length}张`,
      SEP,
    ];

    res.cards.forEach((c, idx) => {
      out.push(`${idx + 1}. ${c.code}`);
    });

    const costed = res.cards.filter((c) => c.cost_cny !== null && c.cost_cny !== undefined);
    if (costed.length === res.cards.length && refPriceCny !== null) {
      const totalCost = costed.reduce((s, c) => s + Number(c.cost_cny), 0);
      const totalRev = refPriceCny * res.cards.length;
      const net = totalRev - totalCost - totalRev * this.config.platformFeeRate;
      out.push(`利润参考: 成本¥${money(totalCost)} | 净赚¥${money(net)}`);
    }
    if (note) out.push(`出库备注: ${note}`);

    out.push(
      SEP,
      `当前库存: ${res.remaining}张`,
      `记录客服: ${actor}`,
      `订单编号: ${res.orderNo}`
    );
    return out.join("\n");
  }

  handleStats({ tokens, actor }) {
    const sh = getShanghaiTimeParts();
    let dateFrom = null;
    let dateTo = null;
    let month = sh.month;
    let rangeTitle = `本月 (${sh.month})`;
    let brand = this.defaultBrand;
    let country = null;
    let faceValue = null;

    for (const tk of tokens) {
      const low = tk.toLowerCase();
      if (["今日", "今天", "today"].includes(low)) {
        month = null;
        dateFrom = sh.date;
        dateTo = sh.date;
        rangeTitle = `今日 (${sh.date})`;
        continue;
      }
      if (["昨日", "昨天", "yesterday"].includes(low)) {
        const yest = shiftDays(sh.date, -1);
        month = null;
        dateFrom = yest;
        dateTo = yest;
        rangeTitle = `昨日 (${yest})`;
        continue;
      }
      if (["本周", "近7天", "7天", "week"].includes(low)) {
        const from = shiftDays(sh.date, -6);
        month = null;
        dateFrom = from;
        dateTo = sh.date;
        rangeTitle = `近7天 (${from} ~ ${sh.date})`;
        continue;
      }
      if (["本月", "当月", "month"].includes(low)) {
        month = sh.month;
        dateFrom = null;
        dateTo = null;
        rangeTitle = `本月 (${sh.month})`;
        continue;
      }
      if (["全部", "累计", "所有", "all"].includes(low)) {
        month = null;
        dateFrom = null;
        dateTo = null;
        rangeTitle = "历史累计";
        continue;
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(tk)) {
        month = null;
        dateFrom = tk;
        dateTo = tk;
        rangeTitle = `日期 ${tk}`;
        continue;
      }
      if (/^\d{4}-\d{2}$/.test(tk)) {
        month = tk;
        dateFrom = null;
        dateTo = null;
        rangeTitle = `月份 ${tk}`;
        continue;
      }
      const b = resolveBrand(tk);
      if (b) {
        brand = b;
        continue;
      }
      if (!country) {
        const c = resolveCountry(tk);
        if (c) {
          country = c;
          continue;
        }
      }
      if (faceValue === null) {
        const fv = parseFaceValueToken(tk);
        if (fv) {
          faceValue = fv;
          continue;
        }
      }
    }

    const stats = this.db.getStockStats({
      dateFrom,
      dateTo,
      month,
      brand,
      country,
      faceValue,
    });
    const filterTag = [country, faceValue !== null ? formatFaceValue(faceValue) : ""]
      .filter(Boolean)
      .join(" ");
    const titleTag = filterTag ? `${rangeTitle} · ${filterTag}` : rangeTitle;

    const out = ["----进出库统计------", `#${titleTag}`, SEP];
    if (!stats.items.length) {
      out.push("该时间段暂无进出库记录");
    } else {
      for (const it of stats.items.slice(0, 20)) {
        const retVoid =
          it.returnCount || it.voidCount
            ? ` (退${it.returnCount}/废${it.voidCount})`
            : "";
        out.push(
          `${it.country} ${formatFaceValue(it.faceValue)} ${it.currency}: 入${it.inCount} / 出${it.outCount} / 余${it.currentStock}${retVoid}`
        );
      }
      if (stats.items.length > 20) {
        out.push(`...共 ${stats.items.length} 个规格，完整明细见 NAS CSV 台账`);
      }
    }

    out.push(
      SEP,
      `汇总: 入${stats.totals.inCount}张 / 出${stats.totals.outCount}张 / 当前在库${stats.totals.currentStock}张`
    );
    if (stats.totals.inCostCny > 0) {
      out.push(`入库总成本: ¥${money(stats.totals.inCostCny)}`);
    }
    out.push(`记录客服: ${actor}`);
    return out.join("\n");
  }

  handleOrderQuery({ tokens, actor }) {
    const actionZh = { in: "入库", out: "出库", return: "退回", void: "作废" };
    if (!tokens.length) {
      const orders = this.db.listOrders({ limit: 8 });
      const out = ["----最近订单号簿------", `#最近 ${orders.length} 笔`, SEP];
      if (!orders.length) {
        out.push("暂无订单记录");
      } else {
        for (const o of orders) {
          out.push(
            `${o.order_no} | ${actionZh[o.action] || o.action} ${o.country} ${formatFaceValue(o.face_value)}${o.currency}×${o.quantity} (${o.actor || "-"})`
          );
        }
      }
      out.push(SEP, `记录客服: ${actor}`);
      return out.join("\n");
    }

    const order = this.db.getOrderByNo(tokens[0]);
    if (!order) {
      return `----订单未找到------\n未查询到订单编号: ${tokens[0]}`;
    }

    const out = [
      "----订单详情------",
      `#${actionZh[order.action] || order.action} · ${order.country} ${formatFaceValue(order.face_value)} ${order.currency} × ${order.quantity}张`,
      SEP,
      `时间: ${formatTimeCN(order.created_at)}`,
      `卡密: ${order.codes_summary || "-"}`,
    ];
    if (order.total_cost_cny !== null && order.total_cost_cny !== undefined) {
      out.push(`成本: ¥${money(order.total_cost_cny)}`);
    }
    if (order.ref_price_cny !== null && order.ref_price_cny !== undefined) {
      out.push(`参考价: ¥${money(order.ref_price_cny)}/张`);
    }
    if (order.note) out.push(`备注: ${order.note}`);
    out.push(
      SEP,
      `记录客服: ${order.actor || actor}`,
      `订单编号: ${order.order_no}`
    );
    return out.join("\n");
  }

  handleReturn({ tokens, actor, chatId }) {
    if (!tokens.length) {
      return "----退回格式错误------\n示例: 退回 LK128915374679 或 退回 #12";
    }
    const id = tokens[0];
    const res = this.db.returnCards({ identifier: id, actor, chatId });
    if (!res.ok) {
      if (res.reason === "ambiguous") {
        const list = res.matches
          .map(
            (c) =>
              `  #${c.id} | ${c.country} ${formatFaceValue(c.face_value)} | 尾号 ${c.code.slice(-6)}`
          )
          .join("\n");
        return `----匹配多张卡片------\n请改用明确卡片 ID 退回:\n${list}`;
      }
      return `----退回失败------\n未找到标识为「${id}」的已出库记录。`;
    }
    const first = res.cards[0];
    return [
      "----退回库存成功------",
      `#${first.country} ${formatFaceValue(first.face_value)} ${first.currency} × ${res.cards.length}张`,
      SEP,
      `退回原单: ${id}`,
      SEP,
      `当前库存: ${res.remaining}张`,
      `记录客服: ${actor}`,
      `订单编号: ${res.orderNo}`,
    ].join("\n");
  }

  handleVoid({ tokens, actor, chatId }) {
    if (!tokens.length) {
      return "----作废格式错误------\n示例: 作废 #12 卡密损坏";
    }
    const id = tokens[0];
    const note = tokens.slice(1).join(" ").trim();
    const res = this.db.voidCard({ identifier: id, actor, chatId, note });
    if (!res.ok) {
      return `----作废失败------\n未找到可作废的卡片「${id}」。`;
    }
    const c = res.card;
    const out = [
      "----卡片已作废------",
      `#${c.country} ${formatFaceValue(c.face_value)} ${c.currency} (#${c.id})`,
      SEP,
    ];
    if (note) out.push(`作废原因: ${note}`);
    out.push(
      `当前库存: ${res.remaining}张`,
      `记录客服: ${actor}`,
      `订单编号: ${res.orderNo}`
    );
    return out.join("\n");
  }

  handleLogs({ tokens, actor }) {
    const lim = Math.min(30, Math.max(1, Number(tokens[0]) || 10));
    const logs = this.db.getRecentLogs(lim);
    const out = ["----最近操作流水------", `#最近 ${logs.length} 条`, SEP];
    if (!logs.length) {
      out.push("暂无操作流水记录");
    } else {
      for (const l of logs) {
        out.push(`[${formatShortTimeCN(l.created_at)}] ${l.summary}${l.actor ? ` (${l.actor})` : ""}`);
      }
    }
    out.push(SEP, `记录客服: ${actor}`);
    return out.join("\n");
  }

  handlePriceQuery({ tokens, actor }) {
    const { brand, rest } = extractOptionalBrand(tokens, this.defaultBrand);

    if (rest.length < 1) {
      return [
        "----查价格式错误------",
        "#默认 Apple 系列，无需写系列名",
        SEP,
        "单规格: 查价 AT 10 [临时系数]",
        "整国速览: 查价 GB",
        SEP,
        `记录客服: ${actor}`,
      ].join("\n");
    }

    const country = resolveCountry(rest[0]);
    if (!country) {
      return `----查价失败------\n无法识别国家「${rest[0]}」(示例: AT / IE / GB / NL / US)`;
    }

    let latest;
    try {
      latest = this.monitorStore.load();
    } catch (err) {
      return `----查价失败------\n${err.message}`;
    }

    const rule = this.db.getPricingRule(brand, country);
    const savedMargin = rule?.margin_factor || this.config.defaultMarginFactor;
    const baseSite = rule?.base_site || "auto";

    // 未指定面值 -> 返回该国常见面值速览
    if (rest.length === 1) {
      const ov = queryCountryOverview(latest, {
        brand,
        country,
        marginFactor: savedMargin,
        baseSite,
        platformFeeRate: this.config.platformFeeRate,
      });
      if (!ov.ok) {
        return `----查价无数据------\n监控站暂无 ${ov.brandMeta.name} ${ov.countryMeta.code} 报价数据。`;
      }
      const out = [
        "----报价速览------",
        `#${ov.countryMeta.code} ${ov.countryMeta.name} (${ov.brandMeta.name})`,
        SEP,
      ];
      for (const it of ov.items) {
        const sku = this.db.getSkuStats(brand, country, it.faceValue);
        const invStr = sku.count > 0 ? ` | 库${sku.count}` : "";
        const oosTag = it.refOffer.inStock ? "" : " [缺货]";
        out.push(
          `${formatFaceValue(it.faceValue)} ${it.currency}: 本¥${money(it.pricing.costCny)} → 售¥${money(it.pricing.refPriceCny)} (净利${it.pricing.realNetMarginPct.toFixed(1)}%)${invStr}${oosTag}`
        );
      }
      if (ov.extraFaces?.length) {
        out.push(`其余在售面值: ${ov.extraFaces.map(formatFaceValue).join(" / ")}`);
      }
      out.push(
        SEP,
        `系数: ${ov.marginFactor} | 更新: ${formatShortTimeCN(ov.generatedAt)}`,
        `记录客服: ${actor}`
      );
      return out.join("\n");
    }

    const faceValue = parseFaceValueToken(rest[1]);
    if (!faceValue) {
      return `----查价失败------\n无法识别面值「${rest[1]}」(示例: 10 / 20 / 50 / 100)`;
    }

    let marginFactor = savedMargin;
    if (rest[2]) {
      const tempM = Number(rest[2]);
      if (Number.isFinite(tempM) && tempM > 0.5 && tempM < 5) {
        marginFactor = tempM;
      } else {
        return `----查价失败------\n临时利润系数「${rest[2]}」不合理，请输入 0.5 ~ 5 之间数字`;
      }
    }

    const q = queryQuote(latest, {
      brand,
      country,
      faceValue,
      marginFactor,
      baseSite,
      platformFeeRate: this.config.platformFeeRate,
      includeSplits: true,
    });
    const skuStats = this.db.getSkuStats(brand, country, faceValue);
    return formatQuoteReply(q, skuStats, actor);
  }

  handleSetMargin({ tokens, actor, chatId }) {
    const { brand, rest } = extractOptionalBrand(tokens, this.defaultBrand);
    if (rest.length < 2) {
      return "----设置失败------\n格式: 设系数 <国家> <系数|默认>\n示例: 设系数 AT 1.15";
    }
    const country = resolveCountry(rest[0]);
    if (!country) return `----设置失败------\n无法识别国家「${rest[0]}」`;

    const raw = rest[1].toLowerCase();
    let val = null;
    if (!["默认", "重置", "reset", "default"].includes(raw)) {
      val = Number(raw);
      if (!Number.isFinite(val) || val <= 0.5 || val >= 5) {
        return `----设置失败------\n利润系数「${rest[1]}」无效，请输入 0.5 ~ 5 之间的数值`;
      }
    }

    this.db.setPricingRule({ brand, country, marginFactor: val, actor, chatId });
    const cMeta = getCountryMeta(country, this.monitorStore.getSafe());
    return [
      "----规则更新成功------",
      `#${cMeta.code} ${cMeta.name} 利润系数`,
      SEP,
      `当前系数: ${val === null ? `全局默认 (${this.config.defaultMarginFactor})` : val}`,
      SEP,
      `记录客服: ${actor}`,
    ].join("\n");
  }

  handleSetBaseSite({ tokens, actor, chatId }) {
    const { brand, rest } = extractOptionalBrand(tokens, this.defaultBrand);
    if (rest.length < 2) {
      return "----设置失败------\n格式: 锁站 <国家> <站点名|自动>\n示例: 锁站 AT statero";
    }
    const country = resolveCountry(rest[0]);
    if (!country) return `----设置失败------\n无法识别国家「${rest[0]}」`;

    const latest = this.monitorStore.getSafe();
    const siteId = resolveSiteId(rest[1], latest?.sites);
    if (!siteId) {
      return `----设置失败------\n未识别站点「${rest[1]}」(示例: statero / bitrefill / kryptomate / 自动)`;
    }

    this.db.setPricingRule({
      brand,
      country,
      baseSite: siteId === "auto" ? null : siteId,
      actor,
      chatId,
    });
    const cMeta = getCountryMeta(country, latest);
    const siteLabel =
      siteId === "auto" ? "自动(全网最便宜)" : latest?.sites?.[siteId]?.name || siteId;
    return [
      "----规则更新成功------",
      `#${cMeta.code} ${cMeta.name} 基准站`,
      SEP,
      `当前基准站: ${siteLabel}`,
      SEP,
      `记录客服: ${actor}`,
    ].join("\n");
  }

  handleListRules(actor) {
    const rules = this.db.listPricingRules();
    const latest = this.monitorStore.getSafe();
    const out = [
      "----定价规则列表------",
      `#全局默认系数 ${this.config.defaultMarginFactor} | 平台费 ${(this.config.platformFeeRate * 100).toFixed(1)}%`,
      SEP,
    ];
    if (!rules.length) {
      out.push("暂无单国覆盖规则");
    } else {
      for (const r of rules) {
        const mStr = r.margin_factor ? `系数${r.margin_factor}` : `默认`;
        const sStr = r.base_site ? `锁站:${latest?.sites?.[r.base_site]?.name || r.base_site}` : "自动最低";
        out.push(`${r.country} (${r.brand}): ${mStr} | ${sStr}`);
      }
    }
    out.push(SEP, `记录客服: ${actor}`);
    return out.join("\n");
  }

  // ==================== 待办事项提醒指令处理 ====================

  handleTodoAdd({ content, actor, chatId }) {
    const todo = this.db.addTodo({ content, actor, chatId });
    return [
      "----已添加待办------",
      `#${todo.id} ${todo.content}`,
      SEP,
      `消除方式: @机器人 完成代办 ${todo.id}`,
      `记录客服: ${actor}`,
    ].join("\n");
  }

  handleTodoList({ actor }) {
    const open = this.db.listTodos({ status: "open", limit: 30 });
    return [
      "----待办清单------",
      `#当前未完成 ${open.length} 条`,
      SEP,
      open.length
        ? "消除方式: @机器人 完成代办 <编号>  |  清代办"
        : "添加方式: @机器人 代办 <事情内容>",
      `记录客服: ${actor}`,
    ].join("\n");
  }

  handleTodoComplete({ tokens, actor, chatId }) {
    if (!tokens.length) {
      return "----格式错误------\n请提供待办编号，示例: 完成代办 1（支持一次填多个编号如 完成代办 1 2）";
    }
    const doneList = [];
    const failedList = [];
    for (const tk of tokens) {
      const res = this.db.completeTodo(tk, { actor, chatId });
      if (res.ok) {
        doneList.push(`#${res.todo.id} ${res.todo.content}`);
      } else {
        failedList.push(tk);
      }
    }
    if (!doneList.length) {
      return `----未找到未完成待办------\n请检查编号是否正确: ${failedList.join("、")}`;
    }
    const lines = [
      "----待办已完成------",
      ...doneList.map((s) => `✓ ${s}`),
    ];
    if (failedList.length) {
      lines.push(`未匹配编号: ${failedList.join("、")}`);
    }
    lines.push(SEP, `记录客服: ${actor}`);
    return lines.join("\n");
  }

  handleTodoClear({ actor, chatId }) {
    const res = this.db.clearTodos({ actor, chatId });
    return [
      "----待办已清空------",
      `#本次消除 ${res.cleared} 条未完成待办`,
      SEP,
      `记录客服: ${actor}`,
    ].join("\n");
  }

  // ==================== Bitrefill 采购权限校验与处理 ====================

  _checkBuyPermission({ chatId, senderId, senderName, isGroup, mentioned, isDirectCommand }) {
    if (isDirectCommand) return { ok: true };

    const bf = this.config.bitrefill || {};
    const buyGroupOnly = bf.buyGroupOnly !== false;

    // 1. 仅限指定工作群内触发（开启 buyGroupOnly 时禁止私聊采购）
    if (buyGroupOnly && !isGroup) {
      return {
        ok: false,
        reply: [
          "----采购入口限制------",
          "#当前配置仅允许在指定工作群内 @机器人 触发采购",
          SEP,
          "请前往授权工作群内 @机器人 发送指令。",
        ].join("\n"),
      };
    }

    if (isGroup) {
      // 采购专用群白名单优先，否则沿用全局群白名单（忽略空格与大小写差异）
      const groupList =
        Array.isArray(bf.buyAllowedGroups) && bf.buyAllowedGroups.length > 0
          ? bf.buyAllowedGroups
          : this.config.allowedGroups || [];
      if (groupList.length > 0 && !groupListIncludes(groupList, chatId)) {
        return { ok: false, reply: null };
      }

      // 2. 无论全局 requireAtInGroup 如何设置，高危采购指令在群内一律强制必须 @机器人
      if (!mentioned) {
        return { ok: false, reply: null };
      }
    }

    // 3. 发信人白名单：仅限店主本人账号（未配置时默认拒绝并回显标识，防止群成员误扣款）
    const admins = Array.isArray(bf.buyAdmins) ? bf.buyAdmins : [];
    const sName = String(senderName || "").trim();
    const sId = String(senderId || "").trim();

    if (admins.length === 0) {
      const hintVal = sName || sId || "你的微信昵称";
      return {
        ok: false,
        reply: [
          "----采购权限未绑定------",
          "#为防止群成员误扣款，必须先配置店主本人白名单",
          SEP,
          `当前发信人: ${sName || "(空)"}`,
          sId && sId !== sName ? `发信人ID: ${sId}` : null,
          "请在 .env 中添加并重启机器人:",
          `BITREFILL_BUY_ADMINS=${hintVal}`,
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }

    const adminSet = new Set(admins.map((x) => x.trim().toLowerCase()).filter(Boolean));
    const matched =
      (sName && adminSet.has(sName.toLowerCase())) || (sId && adminSet.has(sId.toLowerCase()));
    if (!matched) {
      return {
        ok: false,
        reply: [
          "----无采购权限------",
          "#该指令仅限店主本人账号触发",
          SEP,
          `当前发信人: ${sName || sId || "未知"}`,
        ].join("\n"),
      };
    }

    return { ok: true };
  }

  _estimateUsdAndCny({ payPrice, payCurrency, faceValue, faceCurrency }) {
    const latest = this.monitorStore.getSafe();
    const rates = latest?.rates || {};
    const cnyRate = this.monitorStore.getCnyRate();
    const pNum = Number(payPrice);
    const pCur = String(payCurrency || "").toUpperCase();

    let estUsd = null;
    if (Number.isFinite(pNum) && pNum > 0) {
      if (pCur === "USD" || pCur === "USDC" || pCur === "USDT") {
        estUsd = pNum;
      } else if (rates[pCur] && Number(rates[pCur]) > 0) {
        estUsd = pNum / Number(rates[pCur]);
      }
    }

    // 若实付币种为 BTC 等非监控法币，则退回按商品面值法币估算折合美元（用于限额兜底校验）
    if (estUsd === null && Number(faceValue) > 0) {
      const fCur = String(faceCurrency || "").toUpperCase();
      if (fCur === "USD") {
        estUsd = Number(faceValue);
      } else if (rates[fCur] && Number(rates[fCur]) > 0) {
        estUsd = Number(faceValue) / Number(rates[fCur]);
      }
    }

    const estCny = estUsd !== null && cnyRate > 0 ? Number((estUsd * cnyRate).toFixed(2)) : null;
    return { estUsd, estCny, cnyRate };
  }

  async handleBitrefillDeposit({ account = 1, amount }) {
    const accNo = Number(account) === 2 ? 2 : 1;
    const client = this._getBitrefillClient(accNo);
    if (!client || typeof client.isConfigured !== "function" || !client.isConfigured()) {
      return accNo === 2
        ? "----Bitrefill 账号2 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存账号2 API Key（或在 .env 中配置 BITREFILL_API_KEY_2）。"
        : "----Bitrefill 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存 API Key（或在 .env 中配置 BITREFILL_API_KEY）。";
    }
    if (typeof client.createDepositInvoice !== "function") {
      return "当前 Bitrefill 客户端不支持官方充值接口。";
    }

    if (this._depositBusy) {
      return "已有充值请求处理中，请稍候片刻再试。";
    }
    const now = Date.now();
    const lastAt = this._lastDepositAt.get(accNo) || 0;
    if (now - lastAt < 60_000) {
      const waitSec = Math.max(1, Math.ceil((60_000 - (now - lastAt)) / 1000));
      return `账号${accNo} 刚刚已创建过充值单，请先核对上一笔账单（${waitSec} 秒后可再次创建）。`;
    }

    if (this._hasSecondBitrefillAccount()) {
      try {
        await this.checkExits(this.config.bitrefill?.proxy, this.config.bitrefill?.proxy2);
      } catch (err) {
        return `----充值前双代理检测未通过------\n${err.message}\n为防账号关联，已暂停创建充值单。`;
      }
    }

    this._depositBusy = true;
    try {
      const dep = await client.createDepositInvoice({
        currency: "USD",
        paymentMethod: "usdt_bsc",
        amount,
      });

      const addrKey = dep.address.toLowerCase();
      if (this._issuedDepositAddresses.has(addrKey)) {
        return "该充值收款地址已下发过，为防重复转账已拦截，请稍后重试。";
      }
      this._issuedDepositAddresses.add(addrKey);
      if (this._issuedDepositAddresses.size > 500) {
        const first = this._issuedDepositAddresses.values().next().value;
        if (first) this._issuedDepositAddresses.delete(first);
      }
      this._lastDepositAt.set(accNo, Date.now());

      const expMs = dep.expiresAt ? Date.parse(dep.expiresAt) : NaN;
      const expStr = Number.isFinite(expMs) ? formatTimeCN(expMs).slice(5, 16) : "";
      const expDesc = dep.expirationMinutes
        ? `${dep.expirationMinutes} 分钟${expStr ? ` (截止 ${expStr})` : ""}`
        : expStr || "以官网为准";

      const lines = [
        `----Bitrefill 充值账单 (账号${accNo})------`,
        "#USD 余额充值 · 仅 BNB Smart Chain (BSC)",
        SEP,
        `应付金额: ${dep.usdtAmount} USDT`,
        `收款网络: BNB Smart Chain (BEP-20)`,
        `收款地址: ${dep.address}`,
        dep.email ? `绑定邮箱: ${dep.email}` : null,
        `账单尾号: ${dep.invoiceId.slice(-12)}`,
        `有效时间: ${expDesc}`,
        SEP,
        `二维码只含收款地址，Binance Wallet 扫码后请核对网络(BSC)并输入 ${dep.usdtAmount} USDT，仅限支付一次。`,
      ].filter(Boolean);
      const text = lines.join("\n");

      return {
        deposit: {
          account: accNo,
          currency: "USD",
          method: "usdt_bsc",
          amount: dep.usdtAmount,
          address: dep.address,
          invoiceId: dep.invoiceId,
          email: dep.email,
          expiresAt: dep.expiresAt,
          text,
        },
      };
    } catch (err) {
      return `----Bitrefill 充值单创建失败 (账号${accNo})------\n原因: ${err.message || err}`;
    } finally {
      this._depositBusy = false;
    }
  }

  async handleBitrefillBalance({ actor, account = null }) {
    const accNo = account ? (Number(account) === 2 ? 2 : 1) : 1;
    const client = this._getBitrefillClient(accNo);
    if (!client || !client.isConfigured()) {
      return accNo === 2
        ? "----Bitrefill 账号2 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存账号2 API Key（或在 .env 中配置 BITREFILL_API_KEY_2）。"
        : "----Bitrefill 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存 API Key（或在 .env 中配置 BITREFILL_API_KEY）。";
    }
    try {
      const dailyLimit = this._getAccountDailyLimit(accNo);
      const ukLimit = this._getUkDailyLimit();
      const showAcc2Summary = account === null && this._hasSecondBitrefillAccount();
      const client2 = showAcc2Summary ? this._getBitrefillClient(2) : null;

      const [bal, quota, bal2, quota2] = await Promise.all([
        client.getBalance({ preferredCurrency: "USD" }),
        typeof client.getDailyPurchaseQuota === "function"
          ? client
              .getDailyPurchaseQuota({
                dailyLimit,
                productId: "apple-united-kingdom",
                productDailyLimit: ukLimit,
                quotaObservation: this._quotaObservation(accNo),
              })
              .catch(() => null)
          : Promise.resolve(null),
        client2 ? client2.getBalance({ preferredCurrency: "USD" }).catch(() => null) : Promise.resolve(null),
        client2 && typeof client2.getDailyPurchaseQuota === "function"
          ? client2
              .getDailyPurchaseQuota({
                dailyLimit: this._getAccountDailyLimit(2),
                productId: "apple-united-kingdom",
                productDailyLimit: ukLimit,
                quotaObservation: this._quotaObservation(2),
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      const buildAccountBlock = (no, balObj, quotaObj) => {
        if (!balObj) {
          return [`【账号${no}】`, "当前余额: (获取失败)", balanceQuota(quotaObj, "今日剩余限额")];
        }
        const { estCny } = this._estimateUsdAndCny({
          payPrice: balObj.balance,
          payCurrency: balObj.currency,
        });
        const otherText =
          Array.isArray(balObj.otherBalances) && balObj.otherBalances.length
            ? balObj.otherBalances.map((b) => formatPayAmount(b.balance, b.currency)).join(" / ")
            : "";
        const primaryHint =
          balObj.primaryCurrency &&
          balObj.primaryCurrency !== "USD" &&
          Number(balObj.primaryBalance || 0) === 0
            ? `提示: Bitrefill 账号${no}当前主币种为 ${balObj.primaryCurrency}，如扣款报余额不足请在官网 Account→Balance 切为 USD`
            : null;
        return [
          `【账号${no}】`,
          `当前余额: ${formatPayAmount(balObj.balance, balObj.currency)}${estCny !== null ? ` (约 ¥${money(estCny)})` : ""}`,
          balanceQuota(quotaObj, "今日剩余限额"),
          otherText ? `其他子账户: ${otherText}` : null,
          primaryHint,
        ].filter(Boolean);
      };

      const title =
        account === 2
          ? "----Bitrefill 账户余额 (账号2)------"
          : account === 1
            ? "----Bitrefill 账户余额 (账号1)------"
            : "----Bitrefill 账户余额------";
      const proxyLine = showAcc2Summary
        ? `独立代理: ${client.proxy && client2?.proxy ? "已启用" : client.proxy || client2?.proxy ? "部分启用" : "直连"}`
        : `独立代理: ${client.proxy ? "已启用" : "直连"}`;

      const lines = [
        title,
        ...buildAccountBlock(accNo, bal, quota),
        ...(showAcc2Summary ? [SEP, ...buildAccountBlock(2, bal2, quota2)] : []),
        SEP,
        proxyLine,
        `操作人: ${actor}`,
      ].filter(Boolean);
      return lines.join("\n");
    } catch (err) {
      return `----余额查询失败------\n${err.message}`;
    }
  }

  _parseOrderItems(orderRec) {
    if (!orderRec) return [];
    if (Array.isArray(orderRec.items)) return orderRec.items;
    try {
      const parsed = JSON.parse(orderRec.items_json || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _formatBitrefillSpec({
    productName = "",
    productId = "",
    faceValue = 0,
    currency = "",
    quantity = 1,
    items = [],
    autoSplit = false,
    isTest = false,
  }) {
    const label = `${isTest ? "[测试] " : ""}${productName || productId}`;
    const itemList = Array.isArray(items) ? items : [];
    const totalQty = Math.max(1, Number(quantity || 1));
    if (itemList.length > 1) {
      const comboText = itemList
        .map((it) => `${formatFaceValue(it.value)}×${Math.max(1, Number(it.quantity || 1))}`)
        .join("+");
      const totalFv = itemList.reduce(
        (s, it) => s + Number(it.value || 0) * Math.max(1, Number(it.quantity || 1)),
        0
      );
      const tag = autoSplit ? `自动拆单 ${comboText}` : comboText;
      return `${label} ${formatFaceValue(totalFv)} ${currency} [${tag}] × 共${totalQty}张`;
    }
    return `${label} ${formatFaceValue(faceValue)} ${currency} × ${totalQty}张`;
  }

  _buildBitrefillInvoicePayload(product, combo) {
    if (combo.items.length === 1) {
      const d = combo.items[0];
      return {
        productId: product.id,
        packageId: d.packageId,
        value: d.packageId ? null : d.value,
        quantity: d.quantity,
        balanceCurrency: "USD",
      };
    }
    return {
      productId: product.id,
      products: combo.items.map((it) => ({
        productId: product.id,
        packageId: it.packageId || null,
        value: it.packageId ? null : it.value,
        quantity: it.quantity,
      })),
      balanceCurrency: "USD",
    };
  }

  _matchBitrefillCombo(client, product, faceValues, { repeat = 1, maxQty = 5, allowAutoSplit = true } = {}) {
    if (typeof client.matchDenominationCombo === "function") {
      return client.matchDenominationCombo(product, faceValues, {
        repeat,
        maxQty,
        allowAutoSplit,
      });
    }
    if (faceValues.length > 1) {
      throw new Error("当前 Bitrefill 客户端暂不支持多面值组合下单");
    }
    const denom = client.matchDenomination(product, faceValues[0]);
    return {
      items: [{ ...denom, quantity: repeat }],
      totalFaceValue: Number((faceValues[0] * repeat).toFixed(2)),
      totalQty: repeat,
      autoSplit: false,
    };
  }

  _splitDeliveredCardsIntoStock(orderRec, delivered, { actor, chatId }) {
    const payCny =
      orderRec.pay_price_cny !== null && orderRec.pay_price_cny !== undefined
        ? Number(orderRec.pay_price_cny)
        : null;
    const totalFaceAll = delivered.reduce((s, c) => {
      const fv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(orderRec.face_value);
      return s + (fv > 0 ? fv : 0);
    }, 0);

    // 按卡面值分组分别入库，避免组合面值串库
    const groups = new Map();
    for (const c of delivered) {
      const codeVal = c.code || c.link;
      if (!codeVal) continue;
      const fv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(orderRec.face_value);
      const key = String(fv);
      if (!groups.has(key)) groups.set(key, { fv, codes: [] });
      groups.get(key).codes.push(codeVal);
    }

    const orderNos = [];
    const sortedGroups = [...groups.values()].sort((a, b) => b.fv - a.fv);
    for (const g of sortedGroups) {
      let unitCost = null;
      if (payCny !== null && g.codes.length > 0) {
        if (sortedGroups.length === 1) {
          unitCost = Number((payCny / Math.max(1, orderRec.quantity)).toFixed(2));
        } else if (totalFaceAll > 0) {
          const groupShareCny = payCny * ((g.fv * g.codes.length) / totalFaceAll);
          unitCost = Number((groupShareCny / g.codes.length).toFixed(2));
        }
      }
      const addRes = this.db.addCards({
        brand: orderRec.brand,
        country: orderRec.country,
        faceValue: g.fv,
        currency: orderRec.currency,
        codes: g.codes,
        costCny: unitCost,
        source: "Bitrefill-API",
        note: `BF:${orderRec.invoice_id.slice(0, 8)}${orderRec.note ? ` ${orderRec.note}` : ""}`,
        actor: actor || orderRec.actor,
        chatId: chatId || orderRec.chat_id,
      });
      if (addRes.orderNo) orderNos.push(addRes.orderNo);
    }
    return orderNos.join(" / ");
  }

  async handleBitrefillPrepare({ tokens, actor, chatId, account = 1 }) {
    const accNo = Number(account) === 2 ? 2 : 1;
    const client = this._getBitrefillClient(accNo);
    const accTag = accNo === 2 ? " (账号2)" : "";

    if (!client || !client.isConfigured()) {
      return accNo === 2
        ? "----Bitrefill 账号2 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存账号2 API Key（或在 .env 中配置 BITREFILL_API_KEY_2）。"
        : "----Bitrefill 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存 API Key（或在 .env 中配置 BITREFILL_API_KEY）。";
    }

    if (!tokens.length) {
      return [
        "----采购格式说明------",
        "#默认 Apple 系列 · 默认直发(不入库)",
        SEP,
        "格式: 采购-1 / 采购-2 [品牌] <国家> <面值或组合> [数量/套数] [入库]",
        "示例: 采购-1 AT 10  (账号1，可简写「采购 AT 10」)",
        "示例: 采购 GB 5+20  (多面值合单一键采购)",
        "示例: 采购 GB 25  (无单档位自动拆成 20+5)",
        "示例: 采购-2 GB 5+20 2套  (账号2，整套买2组)",
        "示例: 买 GB 20 2张",
        "示例: 采购 ps US 50",
        "示例: 采购 AT 10 入库 (买完顺便入库存)",
        "演练: 采购 测试 10 (免费测试卡,不扣余额)",
        SEP,
        `操作人: ${actor}`,
      ].join("\n");
    }

    // 检测是否包含可选标志「入库」（默认直发不入库）
    let autoStockIn = false;
    const cleanedTokens = [];
    for (const tk of tokens) {
      if (["入库", "自动入库", "进库", "进库存", "存库"].includes(tk.toLowerCase())) {
        autoStockIn = true;
      } else {
        cleanedTokens.push(tk);
      }
    }

    // 检测是否为免费测试卡模式
    let isTest = false;
    let brand = this.defaultBrand;
    let country = null;
    let rest = cleanedTokens;

    if (rest.length > 0 && ["测试", "测试卡", "test", "demo"].includes(rest[0].toLowerCase())) {
      isTest = true;
      brand = "test";
      country = "TEST";
      rest = rest.slice(1);
    } else {
      const ext = extractOptionalBrand(rest, this.defaultBrand);
      brand = ext.brand;
      rest = ext.rest;
      if (rest.length < 2) {
        return "----采购格式错误------\n请至少提供国家缩写与面值，示例: 采购 AT 10、采购 GB 5+20 或 采购 测试 10";
      }
      country = resolveCountry(rest[0]);
      if (!country) {
        return `----采购失败------\n无法识别国家「${rest[0]}」(示例: AT / IE / GB / DE / NL / JP)`;
      }
      rest = rest.slice(1);
    }

    const rawFaceToken = rest.length > 0 ? rest[0] : "";
    const parsedFace =
      rest.length > 0
        ? parseComboFaceValuesToken(rawFaceToken)
        : isTest
          ? { faceValues: [10], hasExplicitCombo: false }
          : null;
    if (!parsedFace) {
      return `----采购失败------\n无法识别面值「${rawFaceToken}」(示例: 10 / 20 / 5+20 / 5*2+20)`;
    }

    let repeat = 1;
    const noteParts = [];
    for (const tk of rest.slice(1)) {
      if (repeat === 1 && noteParts.length === 0) {
        const q = parseQtyToken(tk);
        if (q) {
          repeat = q;
          continue;
        }
      }
      noteParts.push(tk.replace(/^(?:备注|单号)[:=：]?/u, ""));
    }
    const note = noteParts.join(" ").trim();

    const maxQty = this.config.bitrefill?.maxQty || 5;
    if (parsedFace.faceValues.length * repeat > maxQty) {
      const totalReq = parsedFace.faceValues.length * repeat;
      return `----超过单笔张数上限------\n单次最多采购 ${maxQty} 张（当前组合共 ${totalReq} 张），如需调高请改 BITREFILL_MAX_QTY。`;
    }

    try {
      if (this._hasSecondBitrefillAccount()) {
        validateProxies(this.bitrefillClients[1]?.proxy, this.bitrefillClients[2].proxy, true);
      }
      const product = await client.resolveProduct({ brand, country, isTest });
      if (!product.inStock) {
        return `----Bitrefill 当前缺货${accTag}------\n${product.name} 目前无库存，请稍后再试。`;
      }

      const combo = this._matchBitrefillCombo(client, product, parsedFace.faceValues, {
        repeat,
        maxQty,
        allowAutoSplit: !isTest,
      });
      const quantity = combo.totalQty;
      const isMultiItems = combo.items.length > 1;
      const storedFaceValue = isMultiItems ? combo.totalFaceValue : combo.items[0].value;
      const specLine = `#${this._formatBitrefillSpec({
        productName: product.name,
        productId: product.id,
        faceValue: storedFaceValue,
        currency: product.currency,
        quantity,
        items: combo.items,
        autoSplit: combo.autoSplit,
      })}`;

      if (quantity > maxQty) {
        return `----超过单笔张数上限------\n单次最多采购 ${maxQty} 张（当前${combo.autoSplit ? "自动拆单后" : "组合"}共需 ${quantity} 张），如需调高请改 BITREFILL_MAX_QTY。`;
      }

      const dailyLimit = this._getAccountDailyLimit(accNo);
      const ukDailyLimit = this._getUkDailyLimit();
      const isUkApple = this._isUkAppleItem(brand, product.country, isTest);

      const otherAcc = accNo === 1 ? 2 : 1;
      const otherClient = this._getBitrefillClient(otherAcc);
      const faceCmdPart = rawFaceToken || formatFaceValue(storedFaceValue);
      const canSwitchHint =
        otherClient && typeof otherClient.isConfigured === "function" && otherClient.isConfigured()
          ? `提示: 可改用「采购-${otherAcc} ${product.country} ${faceCmdPart}${repeat > 1 ? ` ${repeat}` : ""}」切换账号${otherAcc}`
          : null;

      let invoice = null;
      let balanceInfo = null;
      let quotaInfo = null;

      const fetchQuota = () =>
        typeof client.getDailyPurchaseQuota === "function"
          ? client
              .getDailyPurchaseQuota({
                dailyLimit,
                quotaObservation: this._quotaObservation(accNo),
                productId: isUkApple ? product.id : "",
                productDailyLimit: isUkApple ? ukDailyLimit : 0,
              })
              .catch(() => null)
          : Promise.resolve(null);

      const invoicePayload = this._buildBitrefillInvoicePayload(product, combo);

      // 英国区 Apple 先查 24h 专项限额(5张)与总限额(25/15张)：按组合总张数检查，超限时直接拦截并给出恢复时间
      if (isUkApple) {
        [balanceInfo, quotaInfo] = await Promise.all([
          client.getBalance({ maxAgeMs: 15000, preferredCurrency: "USD" }).catch(() => null),
          fetchQuota(),
        ]);

        const ukQuota = quotaInfo?.productQuota || null;
        if (ukQuota && ukQuota.remaining < quantity) {
          return [
            `----英国区今日限额不足${accTag}------`,
            specLine,
            SEP,
            `英国区今日剩余: ${ukQuota.remaining}/${ukQuota.limit} 张 (本单需 ${quantity} 张)`,
            ukQuota.nextRestoreAt
              ? `英国区下次恢复: ${formatShortTimeCN(ukQuota.nextRestoreAt)} (+${ukQuota.nextRestoreCount || 1}张)`
              : "英国区下次恢复: 已满额",
            `今日剩余限额: ${quotaInfo.remaining}/${quotaInfo.limit} 笔${quotaSource(quotaInfo)}`,
            quotaUpdate(quotaInfo),
            canSwitchHint,
            SEP,
            `操作人: ${actor}`,
          ]
            .filter(Boolean)
            .join("\n");
        }

        if (quotaInfo && quotaInfo.remaining < quantity) {
          return [
            `----今日总限额不足${accTag}------`,
            specLine,
            SEP,
            `今日剩余限额: ${quotaInfo.remaining}/${quotaInfo.limit} 笔${quotaSource(quotaInfo)} (本单需 ${quantity} 笔)`,
            quotaUpdate(quotaInfo),
            ukQuota ? `英国区今日剩余: ${ukQuota.remaining}/${ukQuota.limit} 张` : null,
            canSwitchHint,
            SEP,
            `操作人: ${actor}`,
          ]
            .filter(Boolean)
            .join("\n");
        }

        invoice = await client.createInvoice(invoicePayload);
      } else {
        // 非英国区：预下单（auto_pay: false，不扣钱）、USD 余额查询与 24h 滚动总限额三路并发，零额外耗时
        [invoice, balanceInfo, quotaInfo] = await Promise.all([
          client.createInvoice(invoicePayload),
          client.getBalance({ maxAgeMs: 15000, preferredCurrency: "USD" }).catch(() => null),
          fetchQuota(),
        ]);
      }

      const parsedPay = extractInvoicePayment(invoice);
      const payPrice = parsedPay.price;
      const payCurrency = parsedPay.currency;
      const { estUsd, estCny } = this._estimateUsdAndCny({
        payPrice,
        payCurrency,
        faceValue: combo.totalFaceValue,
        faceCurrency: product.currency,
      });

      // 单笔金额风控上限（测试卡豁免）
      const maxAmountUsd = this.config.bitrefill?.maxAmountUsd || 200;
      if (!isTest && estUsd !== null && estUsd > maxAmountUsd) {
        return [
          "----超过单笔金额上限------",
          specLine,
          SEP,
          `预估实付: ${formatPayAmount(payPrice, payCurrency)} (约 $${money(estUsd)})`,
          `当前上限: $${money(maxAmountUsd)} (已拦截，未扣款)`,
          "如需放宽请在后台「🛒 Bitrefill 采购」或 .env 调整上限。",
        ].join("\n");
      }

      const balanceLow =
        !isTest &&
        balanceInfo &&
        balanceInfo.currency === payCurrency &&
        Number.isFinite(payPrice) &&
        balanceInfo.balance < payPrice;

      const ukQuota = isUkApple ? quotaInfo?.productQuota || null : null;
      const ukQuotaLines = isUkApple
        ? [
            ukQuota
              ? `英国区今日剩余: ${ukQuota.remaining}/${ukQuota.limit} 张`
              : "英国区今日剩余: (获取失败)",
            ukQuota
              ? ukQuota.nextRestoreAt
                ? `英国区下次恢复: ${formatShortTimeCN(ukQuota.nextRestoreAt)} (+${ukQuota.nextRestoreCount || 1}张)`
                : "英国区下次恢复: 已满额"
              : "英国区下次恢复: (获取失败)",
          ]
        : [];

      const quotaLow = Boolean(quotaInfo && quotaInfo.remaining < quantity);
      const quotaRemainLine = quotaInfo
        ? `今日剩余限额: ${quotaInfo.remaining}/${quotaInfo.limit} 笔${quotaSource(quotaInfo)}${quotaLow ? " ⚠️限额不足" : ""}`
        : "今日剩余限额: (获取失败)";
      const quotaRestoreLine = quotaInfo
        ? quotaUpdate(quotaInfo)
        : "下次恢复时间: (获取失败)";

      const ttlSec = this.config.bitrefill?.confirmTtlSec || 180;
      const orderIds = Array.isArray(invoice.orders) ? invoice.orders.map((o) => o.id) : [];

      const record = this.db.createBitrefillOrder({
        invoiceId: invoice.id,
        account: accNo,
        isTest,
        brand,
        country: product.country,
        productId: product.id,
        productName: product.name,
        faceValue: storedFaceValue,
        currency: product.currency,
        quantity,
        items: combo.items,
        payPrice,
        payCurrency,
        payPriceCny: estCny,
        autoStockIn: isTest ? false : autoStockIn,
        orderIds,
        note,
        actor,
        chatId,
        ttlSec,
      });

      const showAccLine = accNo === 2 || this._hasSecondBitrefillAccount();
      const ttlMin = Math.max(1, Math.round(ttlSec / 60));
      const lines = [
        isTest
          ? `----Bitrefill 测试预下单${accTag}------`
          : `----Bitrefill 采购确认单${accTag}------`,
        specLine,
        SEP,
        combo.autoSplit ? "拆单说明: 目标面值无单档位，已自动匹配最少张数组合" : null,
        showAccLine ? `采购账号: 账号${accNo} (24h限额${dailyLimit}笔)` : null,
        `实付金额: ${isTest ? "0 (免费测试卡)" : `${formatPayAmount(payPrice, payCurrency)}${estCny !== null ? ` (约 ¥${money(estCny)})` : ""}`}`,
        balanceInfo
          ? `当前余额: ${formatPayAmount(balanceInfo.balance, balanceInfo.currency)}${balanceLow ? " ⚠️余额不足" : ""}`
          : "当前余额: (获取失败)",
        ...ukQuotaLines,
        quotaRemainLine,
        quotaRestoreLine,
        `交付模式: ${record.auto_stock_in ? "买后自动入库" : "默认直发(不入库)"}`,
        note ? `采购备注: ${note}` : null,
        `账单ID: ${invoice.id}`,
        SEP,
        balanceLow
          ? "⚠️ 余额不足，请先到 Bitrefill 充值后再重新发起采购。"
          : `请在 ${ttlMin} 分钟内 @机器人 回复「确认 ${record.confirm_code}」立即扣款出卡`,
        `如需放弃请回复「取消 ${record.confirm_code}」(当前尚未扣款)`,
        `操作人: ${actor}`,
      ].filter(Boolean);

      const mainText = lines.join("\n");
      if (balanceLow) {
        return mainText;
      }
      return {
        text: mainText,
        extras: [`确认 ${record.confirm_code}`],
      };
    } catch (err) {
      return `----Bitrefill 预下单失败${accTag}------\n${err.message}`;
    }
  }

  _formatBitrefillCardsReply(
    record,
    cards,
    {
      stockOrderNo = "",
      header = "----Bitrefill 采购成功------",
      balanceInfo = null,
      quotaInfo = null,
      showPostStats = false,
    } = {}
  ) {
    const delivered = cards.filter((c) => c.status === "delivered");
    const failed = cards.filter((c) => c.status !== "delivered");
    const items = this._parseOrderItems(record);
    const distinctFaces = new Set([
      ...items.map((it) => Number(it?.value)).filter((n) => n > 0),
      ...cards.map((c) => Number(c?.faceValue)).filter((n) => n > 0),
    ]);
    const isMultiDenom = items.length > 1 || distinctFaces.size > 1;

    const lines = [
      header,
      `#${this._formatBitrefillSpec({
        productName: record.product_name,
        productId: record.product_id,
        faceValue: record.face_value,
        currency: record.currency,
        quantity: record.quantity,
        items,
        isTest: Boolean(record.is_test),
      })}`,
      SEP,
    ];

    if (delivered.length > 0) {
      delivered.forEach((c, idx) => {
        const prefix = delivered.length > 1 ? `${idx + 1}. ` : "";
        const cardFv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(record.face_value);
        const fvBadge = isMultiDenom && cardFv > 0 ? `[${formatFaceValue(cardFv)} ${record.currency}] ` : "";
        if (c.code) lines.push(`${prefix}${fvBadge}卡密: ${c.code}`);
        if (c.pin) lines.push(`${prefix}${fvBadge}PIN: ${c.pin}`);
        if (c.link) lines.push(`${prefix}${fvBadge}链接: ${c.link}`);
        if (!c.code && !c.link) lines.push(`${prefix}${fvBadge}状态: 已发货(订单 ${c.orderId})`);
      });
    }

    if (failed.length > 0) {
      lines.push(SEP);
      for (const f of failed) {
        const reason = f.error ? ` (${f.error})` : "";
        const fFv = Number(f.faceValue) > 0 ? `[${formatFaceValue(f.faceValue)} ${record.currency}] ` : "";
        lines.push(`异常子单 ${fFv}${f.orderId}: ${f.status}${reason}`);
      }
    }

    lines.push(
      SEP,
      `实付金额: ${record.is_test ? "0 (免费测试卡)" : `${formatPayAmount(record.pay_price, record.pay_currency)}${record.pay_price_cny !== null && record.pay_price_cny !== undefined ? ` (约 ¥${money(record.pay_price_cny)})` : ""}`}`
    );

    if (showPostStats) {
      if (balanceInfo) {
        const { estCny: balCny } = this._estimateUsdAndCny({
          payPrice: balanceInfo.balance,
          payCurrency: balanceInfo.currency,
        });
        lines.push(
          `剩余余额: ${formatPayAmount(balanceInfo.balance, balanceInfo.currency)}${balCny !== null ? ` (约 ¥${money(balCny)})` : ""}`
        );
      } else {
        lines.push("剩余余额: (获取失败)");
      }
      const isUkApple = this._isUkAppleItem(record.brand, record.country, record.is_test);
      if (isUkApple) {
        const ukQ = quotaInfo?.productQuota || null;
        lines.push(
          ukQ
            ? `英国区今日剩余: ${ukQ.remaining}/${ukQ.limit} 张`
            : "英国区今日剩余: (获取失败)"
        );
      }
      lines.push(
        quotaInfo
          ? `今日剩余限额: ${quotaInfo.remaining}/${quotaInfo.limit} 笔${quotaSource(quotaInfo)}`
          : "今日剩余限额: (获取失败)"
      );
    }

    const accNo = Number(record.account || 1);
    if (accNo === 2 || this._hasSecondBitrefillAccount()) {
      lines.push(`采购账号: 账号${accNo}`);
    }
    lines.push(
      `交付模式: ${record.auto_stock_in ? (stockOrderNo ? `已自动入库 (${stockOrderNo})` : "自动入库") : "直发(未入库,已记采购台账)"}`,
      `账单ID: ${record.invoice_id}`,
      `操作人: ${record.actor || "-"}`
    );

    return lines.join("\n");
  }

  async handleBitrefillConfirm({ tokens, actor, chatId }) {
    const idToken = String(tokens[0] || "").trim();
    if (!idToken) {
      return "----确认格式错误------\n请附带 4 位确认码，示例: 确认 4821";
    }

    // 先检查对应预下单记录所属账号的客户端是否就绪（不抢锁）
    const previewOrder = this.db.getBitrefillOrder(idToken);
    const previewAcc = Number(previewOrder?.account || 1);
    const previewClient = this._getBitrefillClient(previewAcc);
    if (!previewClient || !previewClient.isConfigured()) {
      return previewAcc === 2
        ? "----Bitrefill 账号2 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存账号2 API Key（或在 .env 中配置 BITREFILL_API_KEY_2）。"
        : "----Bitrefill 未配置------\n请在后台「🛒 Bitrefill 采购」粘贴保存 API Key（或在 .env 中配置 BITREFILL_API_KEY）。";
    }

    // 在抢锁前探测两条线路。故障时保留待确认状态，检测期间取消、过期仍由数据库拦截。
    const expired = Date.now() > Date.parse(previewOrder?.expires_at);
    if (previewOrder?.status === "pending_confirm" && !expired && this._hasSecondBitrefillAccount()) {
      const { 1: first, 2: second } = this.bitrefillClients;
      const p1 = first?.proxy;
      const p2 = second.proxy;
      try {
        await this.checkExits(p1, p2);
        if (first?.proxy !== p1 || second.proxy !== p2) throw new Error("检测期间代理已变更，请重新确认");
      } catch (err) {
        return `----Bitrefill 已暂停付款------\n${err.message}。本次未提交扣款，修复后可在有效期内重新确认。`;
      }
    }

    // 始终使用检测前的账单 ID，避免等待期间确认码被复用。
    const claim = this.db.claimBitrefillOrderForPay(previewOrder?.invoice_id || idToken);
    if (!claim.ok) {
      if (claim.reason === "not_found") {
        return `----未找到待确认单------\n确认码/账单号「${idToken}」不存在。`;
      }
      if (claim.reason === "expired") {
        return `----确认码已过期------\n确认码「${idToken}」已超过有效期，未扣款。如需购买请重新发「采购」指令。`;
      }
      const st = BITREFILL_STATUS_ZH[claim.order?.status] || claim.order?.status || "已处理";
      return `----不可重复确认------\n该笔采购单当前状态为「${st}」(账单 ${claim.order?.invoice_id || idToken})。\n如需查看卡密请发: 查买 ${claim.order?.confirm_code || idToken}`;
    }

    const orderRec = claim.order;
    const accNo = Number(orderRec.account || 1);
    const client = this._getBitrefillClient(accNo);
    const accTag = accNo === 2 ? " (账号2)" : "";
    let paidInvoice = null;

    try {
      paidInvoice = await client.payInvoice(orderRec.invoice_id);
    } catch (err) {
      this.db.updateBitrefillOrderResult(orderRec.invoice_id, {
        status: "failed",
        errorMsg: err.message,
      });
      return [
        `----Bitrefill 扣款失败${accTag}------`,
        `#${this._formatBitrefillSpec({
          productName: orderRec.product_name,
          productId: orderRec.product_id,
          faceValue: orderRec.face_value,
          currency: orderRec.currency,
          quantity: orderRec.quantity,
          items: this._parseOrderItems(orderRec),
        })}`,
        SEP,
        `失败原因: ${err.message}`,
        `账单ID: ${orderRec.invoice_id}`,
        `操作人: ${actor}`,
      ].join("\n");
    }

    return this._syncAndFinalizeBitrefillOrder(orderRec, { actor, chatId, initialInvoice: paidInvoice });
  }

  async _syncAndFinalizeBitrefillOrder(orderRec, { actor, chatId, initialInvoice = null }) {
    const accNo = Number(orderRec.account || 1);
    const client = this._getBitrefillClient(accNo);
    const accTag = accNo === 2 ? " (账号2)" : "";
    try {
      const { invoice, cards } = await client.waitAndFetchOrders(orderRec.invoice_id, {
        initialInvoice,
        maxAttempts: this.config.bitrefill?.pollAttempts || 15,
        intervalMs: this.config.bitrefill?.pollIntervalMs || 1200,
      });

      const invStatus = String(invoice?.status || "").toLowerCase();
      const delivered = cards.filter((c) => c.status === "delivered");
      const failed = cards.filter((c) => c.status === "failed" || c.status === "refunded");
      const orderIds = cards.map((c) => c.orderId).filter(Boolean);

      // 仍在处理中（极端延迟场景）：保留 paying 状态，提示用 查买 补拉，不丢单
      if (
        !["complete", "denied", "payment_error", "blocked"].includes(invStatus) &&
        delivered.length + failed.length < cards.length
      ) {
        this.db.updateBitrefillOrderResult(orderRec.invoice_id, {
          status: "paying",
          orderIds,
          cards,
          errorMsg: `Bitrefill 仍在发货中 (${invStatus || "pending"})`,
          completedAt: null,
        });
        return [
          `----Bitrefill 发货处理中${accTag}------`,
          `#${orderRec.product_name || orderRec.product_id} × ${orderRec.quantity}张`,
          SEP,
          "已完成扣款，Bitrefill 正在生成卡密。",
          `请 10 秒后 @机器人 发送「查买 ${orderRec.confirm_code}」自动拉取卡密。`,
          `账单ID: ${orderRec.invoice_id}`,
        ].join("\n");
      }

      let finalStatus = "failed";
      if (delivered.length > 0 && delivered.length === orderRec.quantity) {
        finalStatus = "complete";
      } else if (delivered.length > 0) {
        finalStatus = "partial";
      }

      // 如显式指定「入库」，按每张卡实际面值分别入库（并按面值比例分摊成本，幂等防重）
      let stockOrderNo = orderRec.stock_order_no || "";
      if (orderRec.auto_stock_in && !orderRec.is_test && !stockOrderNo && delivered.length > 0) {
        stockOrderNo = this._splitDeliveredCardsIntoStock(orderRec, delivered, { actor, chatId });
      }

      const errSummary =
        finalStatus === "complete"
          ? ""
          : failed.map((f) => `${f.status}${f.error ? `:${f.error}` : ""}`).join("; ") || invStatus;

      const updated = this.db.updateBitrefillOrderResult(orderRec.invoice_id, {
        status: finalStatus,
        orderIds,
        cards,
        stockOrderNo,
        errorMsg: errSummary,
      });

      const header =
        finalStatus === "complete"
          ? orderRec.is_test
            ? `----Bitrefill 测试出卡成功${accTag}------`
            : `----Bitrefill 采购成功${accTag}------`
          : finalStatus === "partial"
            ? `----Bitrefill 部分出卡${accTag}------`
            : `----Bitrefill 发货失败${accTag}------`;

      // 采购成功/部分出卡后并发刷新最新实时余额（跳过缓存）与最新 24h 剩余限额（自动并入刚出卡子单防延迟）
      const showPostStats = finalStatus === "complete" || finalStatus === "partial";
      let postBalanceInfo = null;
      let postQuotaInfo = null;
      if (showPostStats && client) {
        const dailyLimit = this._getAccountDailyLimit(accNo);
        const isUkApple = this._isUkAppleItem(orderRec.brand, orderRec.country, orderRec.is_test);
        const extraDelivered = delivered.map((c) => ({
          ...c,
          productId: c.productId || orderRec.product_id || "",
        }));
        [postBalanceInfo, postQuotaInfo] = await Promise.all([
          typeof client.getBalance === "function"
            ? client.getBalance({ maxAgeMs: 0, preferredCurrency: "USD" }).catch(() => null)
            : Promise.resolve(null),
          typeof client.getDailyPurchaseQuota === "function"
            ? client
                .getDailyPurchaseQuota({
                  dailyLimit,
                  quotaObservation: this._quotaObservation(accNo),
                  productId: isUkApple ? orderRec.product_id : "",
                  productDailyLimit: isUkApple ? this._getUkDailyLimit() : 0,
                  extraDeliveredOrders: extraDelivered,
                })
                .catch(() => null)
            : Promise.resolve(null),
        ]);
      }

      const mainText = this._formatBitrefillCardsReply(updated || orderRec, cards, {
        stockOrderNo,
        header,
        balanceInfo: postBalanceInfo,
        quotaInfo: postQuotaInfo,
        showPostStats,
      });
      const orderItems = this._parseOrderItems(updated || orderRec);
      const distinctFaces = new Set([
        ...orderItems.map((it) => Number(it?.value)).filter((n) => n > 0),
        ...delivered.map((c) => Number(c?.faceValue)).filter((n) => n > 0),
      ]);
      const isMultiDenom = orderItems.length > 1 || distinctFaces.size > 1;
      const pureCodes = delivered
        .map((c) => {
          const val = c.code || c.link;
          if (!val) return "";
          if (!isMultiDenom) return val;
          const fv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(orderRec.face_value);
          return fv > 0 ? `[${formatFaceValue(fv)} ${orderRec.currency}] ${val}` : val;
        })
        .filter(Boolean);
      if (pureCodes.length > 0) {
        return {
          text: mainText,
          extras: [pureCodes.join("\n")],
        };
      }
      return mainText;
    } catch (err) {
      this.db.updateBitrefillOrderResult(orderRec.invoice_id, {
        status: "paying",
        errorMsg: `已扣款但取卡网络异常: ${err.message}`,
        completedAt: null,
      });
      return [
        "----已扣款·取卡网络超时------",
        `#${orderRec.product_name || orderRec.product_id}`,
        SEP,
        `异常信息: ${err.message}`,
        `请勿重复下单！请稍后发送「查买 ${orderRec.confirm_code}」重新拉取卡密。`,
        `账单ID: ${orderRec.invoice_id}`,
      ].join("\n");
    }
  }

  handleBitrefillCancel({ tokens, actor, chatId }) {
    const idToken = String(tokens[0] || "").trim();
    if (!idToken) {
      return "----取消格式错误------\n请附带 4 位确认码，示例: 取消 4821";
    }
    const res = this.db.cancelBitrefillOrder(idToken, { actor, chatId });
    if (!res.ok) {
      if (res.reason === "not_found") {
        return `----未找到预下单------\n确认码「${idToken}」不存在。`;
      }
      return `----无法取消------\n该笔采购单当前状态为「${BITREFILL_STATUS_ZH[res.order?.status] || res.order?.status}」。`;
    }
    return [
      "----已取消采购预下单------",
      `#${this._formatBitrefillSpec({
        productName: res.order.product_name,
        productId: res.order.product_id,
        faceValue: res.order.face_value,
        currency: res.order.currency,
        quantity: res.order.quantity,
        items: this._parseOrderItems(res.order),
      })}`,
      SEP,
      `确认码: ${res.order.confirm_code} (未扣款)`,
      `操作人: ${actor}`,
    ].join("\n");
  }

  async handleBitrefillQuery({ tokens, actor }) {
    if (!tokens.length) {
      const list = this.db.listBitrefillOrders({ limit: 8 });
      const lines = ["----最近 Bitrefill 采购记录------", `#最近 ${list.length} 笔`, SEP];
      if (!list.length) {
        lines.push("暂无 Bitrefill 采购记录");
      } else {
        for (const r of list) {
          const st = BITREFILL_STATUS_ZH[r.status] || r.status;
          const accPrefix = Number(r.account) === 2 ? "[账2]" : "";
          const testTag = r.is_test ? "[测]" : "";
          const payStr = r.is_test ? "免费" : formatPayAmount(r.pay_price, r.pay_currency);
          const items = this._parseOrderItems(r);
          const fvText =
            items.length > 1
              ? `[${items.map((it) => `${formatFaceValue(it.value)}×${it.quantity}`).join("+")}]`
              : `${formatFaceValue(r.face_value)}${r.currency}×${r.quantity}`;
          lines.push(
            `码${r.confirm_code} | ${st} | ${accPrefix}${testTag}${r.country} ${fvText} | ${payStr}`
          );
        }
      }
      lines.push(SEP, "查详情/补取卡密: 查买 <4位确认码或账单ID>", `操作人: ${actor}`);
      return lines.join("\n");
    }

    const rec = this.db.getBitrefillOrder(tokens[0]);
    if (!rec) {
      return `----未找到采购记录------\n未匹配到「${tokens[0]}」。`;
    }

    // 若记录仍停留在 paying，自动向对应账号的 Bitrefill 补拉最新发货结果和卡密
    const recClient = this._getBitrefillClient(rec.account || 1);
    if (rec.status === "paying" && recClient && recClient.isConfigured()) {
      return this._syncAndFinalizeBitrefillOrder(rec, { actor, chatId: rec.chat_id });
    }

    let cards = [];
    try {
      cards = JSON.parse(rec.cards_json || "[]");
    } catch {
      cards = [];
    }

    if (cards.length > 0) {
      return this._formatBitrefillCardsReply(rec, cards, {
        stockOrderNo: rec.stock_order_no,
        header: `----Bitrefill 采购详情 (${BITREFILL_STATUS_ZH[rec.status] || rec.status})------`,
      });
    }

    const lines = [
      "----Bitrefill 采购详情------",
      `#${this._formatBitrefillSpec({
        productName: rec.product_name,
        productId: rec.product_id,
        faceValue: rec.face_value,
        currency: rec.currency,
        quantity: rec.quantity,
        items: this._parseOrderItems(rec),
        isTest: Boolean(rec.is_test),
      })}`,
      SEP,
      `状态: ${BITREFILL_STATUS_ZH[rec.status] || rec.status}`,
      `确认码: ${rec.confirm_code}`,
      `实付: ${rec.is_test ? "0 (免费测试卡)" : formatPayAmount(rec.pay_price, rec.pay_currency)}`,
      `账单ID: ${rec.invoice_id}`,
      `创建时间: ${formatTimeCN(rec.created_at)}`,
      rec.error_msg ? `备注/异常: ${rec.error_msg}` : null,
      SEP,
      `操作人: ${rec.actor || actor}`,
    ].filter(Boolean);
    return lines.join("\n");
  }
}
