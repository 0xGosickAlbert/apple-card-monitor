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

function money(n) {
  return Number(n || 0).toFixed(2);
}

function shiftDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const pad = (v) => String(v).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/**
 * 去除微信群 @机器人昵称 前缀（兼容微信 U+2005 特殊空格与换行 @）
 */
export function stripAtPrefix(rawText, botName = "") {
  let text = String(rawText || "").replace(/\r\n/g, "\n").trim();
  let mentioned = false;

  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^@${escaped}[\\s\\u2005\\u00a0]*`, "i");
    if (re.test(text)) {
      text = text.replace(re, "").trim();
      mentioned = true;
    }
  }
  // 通用处理：@任意昵称 + 空格/U+2005/换行
  if (!mentioned && /^@[^\s\u2005\u00a0\n]+[\s\u2005\u00a0]+/.test(text)) {
    text = text.replace(/^@[^\s\u2005\u00a0\n]+[\s\u2005\u00a0]+/, "").trim();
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

  // 兼容用户输入 "+" 作为分隔符，例如 "入库+AT+10+XXXX" 或 "出库+GB+20"
  const rawParts = line
    .split(/[\s+＋]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const out = [];
  for (let i = 0; i < rawParts.length; i++) {
    const tk = rawParts[i];

    // 首 token 连写指令+国家，例如 "入库AT" / "出库GB" / "查询AT" / "查价IE"
    if (i === 0) {
      const cmdGlue = tk.match(
        /^(入库|加卡|录卡|进货|出库|提取|取卡|发卡|提卡|查询|库存|查库存|查价|报价|统计|查单|退回|作废)([A-Za-z]{2,}(?:\d+(?:\.\d+)?)?)$/u
      );
      if (cmdGlue) {
        out.push(cmdGlue[1]);
        const rest = cmdGlue[2];
        const countryNum = rest.match(/^([A-Za-z]{2,3})(\d+(?:\.\d+)?)$/);
        if (countryNum && resolveCountry(countryNum[1])) {
          out.push(countryNum[1], countryNum[2]);
        } else {
          out.push(rest);
        }
        continue;
      }
    }

    // 前置参数位兼容国家+面值连写，如 "AT10"、"GB20"、"IE50"（排除 LK12位订单号、长卡密以及查单/退回/作废指令）
    const cmd0 = out[0] || "";
    const allowCountryFaceSplit =
      !["查单", "订单", "查订单", "单号", "退回", "回库", "撤回出库", "撤销提取", "作废", "坏卡"].includes(
        cmd0
      );
    if (allowCountryFaceSplit && out.length >= 1 && out.length <= 2 && !/^LK\d{12}$/i.test(tk)) {
      const cn = tk.match(/^([A-Za-z]{2,3})(\d{1,6}(?:\.\d{1,2})?)$/);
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
 * 解析数量标记，如：2 / 2张 / x2 / *2
 */
function parseQtyToken(token) {
  const s = String(token || "").trim();
  const m = s.match(/^(?:[xX*×])?(\d+)(?:张|个|件)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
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
    lines.push("全网状态: 当前 16 站该规格均缺货");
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
  constructor({ db, monitorStore, config }) {
    this.db = db;
    this.monitorStore = monitorStore;
    this.config = config;
    this.defaultBrand = config.defaultBrand || "apple";
  }

  /**
   * 统一消息入口，返回回复文本；返回 null 表示不触发（忽略普通群聊）
   */
  handleMessage({
    text,
    chatId = "",
    senderId = "",
    senderName = "",
    isGroup = false,
    isDirectCommand = false,
    botNameOverride = "",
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
      const inWhite = this.config.allowedGroups.includes(chatId);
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
        if (this.config.allowedGroups.length > 0 && !this.config.allowedGroups.includes(chatId)) {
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
}
