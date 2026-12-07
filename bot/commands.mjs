import {
  formatFaceValue,
  getBrandMeta,
  getCountryMeta,
  parseFaceValueToken,
  resolveBrand,
  resolveCountry,
  resolveSiteId,
} from "./catalog.mjs";
import { queryCountryOverview, queryQuote } from "./pricing.mjs";

function formatTimeCN(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function money(n) {
  return Number(n || 0).toFixed(2);
}

/**
 * 去除微信群 @机器人昵称 前缀（兼容微信 U+2005 特殊空格）
 */
export function stripAtPrefix(rawText, botName = "") {
  let text = String(rawText || "").replace(/\r\n/g, "\n").trim();
  let mentioned = false;

  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^@${escaped}[\\s\\u2005]+`, "i");
    if (re.test(text)) {
      text = text.replace(re, "").trim();
      mentioned = true;
    }
  }
  // 通用处理：@任意昵称 + 空格或 U+2005
  if (!mentioned && /^@[^\s\u2005\n]+[\s\u2005]+/.test(text)) {
    text = text.replace(/^@[^\s\u2005\n]+[\s\u2005]+/, "").trim();
    mentioned = true;
  }

  return { text, mentioned };
}

/**
 * 解析成本标记，如：成本680 / 成本¥680 / 成本$95 / 进价680 / cost=95usd
 */
function parseCostToken(token, cnyRate) {
  const s = String(token || "").trim();
  const m = s.match(/^(?:成本|进价|单价|cost)[:=：]?\s*(¥|￥|\$|usd|cny|rmb)?\s*(\d+(?:\.\d+)?)\s*(¥|￥|\$|usd|u|美元|美金|刀|元|cny|rmb)?$/i);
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

function buildHelpText(defaultMargin, feePct) {
  return [
    "🤖 礼品卡库存 & 比价利润助手",
    "━━━━━━━━━━━━━━",
    "📦【自持库存】",
    "• 入库（单张）：",
    "  入库 苹果 美区 100 卡密XXX 成本680 渠道Statero",
    "• 入库（批量换行）：",
    "  入库 苹果 荷兰 50 成本405 备注批次1",
    "  CODE-1111",
    "  CODE-2222",
    "• 查库存：库存 / 库存 苹果 / 库存 苹果 美区 [100]",
    "• 提取出库：提取 苹果 美区 100 [2张] [备注订单号]",
    "• 退回库存：退回 <卡片ID / 批次号 / 卡密尾号>",
    "• 作废坏卡：作废 <卡片ID / 完整卡密> [原因]",
    "• 出入库流水：流水 [10]",
    "",
    "💹【监控站查价 & 利润率】",
    "• 查价：查价 苹果 荷兰 100 [临时系数]",
    "  （简写直接发：苹果 荷兰 100）",
    "• 查整国面值：查价 苹果 荷兰",
    `• 改利润系数：设系数 苹果 荷兰 1.15（默认 ${defaultMargin}，平台费 ${feePct}%）`,
    "• 锁定基准站：锁站 苹果 荷兰 statero（或 自动）",
    "• 查看当前规则：规则",
    "",
    "⚙️【辅助】",
    "• 群ID：查看当前群号用于白名单配置",
  ].join("\n");
}

function formatQuoteReply(q, skuStats) {
  const bName = q.brandMeta.name;
  const cLabel = `${q.countryMeta.flag} ${q.countryMeta.name}(${q.countryMeta.code})`;
  const fvLabel = `${formatFaceValue(q.faceValue)} ${q.currency}`;

  if (!q.ok) {
    const lines = [`❌ 监控站暂无 ${q.brandMeta.icon} ${bName} · ${cLabel} · ${fvLabel} 的单卡报价`];
    if (q.availableFaces?.length) {
      lines.push(`当前有货面值：${q.availableFaces.map(formatFaceValue).join(" / ")} ${q.currency}`);
    }
    if (q.splitPlans?.length) {
      const p = q.splitPlans[0];
      const legDesc = p.legs
        .map((l) => `${formatFaceValue(l.fv)}${l.qty > 1 ? `×${l.qty}` : ""}(${l.siteName})`)
        .join(" + ");
      lines.push(
        `🧩 拆分凑单方案：${legDesc} = $${money(p.totalUsd)}（≈ ¥${money(p.totalUsd * q.cnyRate)}）`
      );
    }
    if (skuStats?.count > 0) {
      lines.push(`📦 自持库存：现有 ${skuStats.count} 张${skuStats.avgCostCny ? `（均价 ¥${money(skuStats.avgCostCny)}）` : ""}`);
    }
    return lines.join("\n");
  }

  const p = q.pricing;
  const ref = q.refOffer;
  const stockTag = ref.inStock ? "有货" : "⚠️暂缺货";
  const baseMode =
    q.baseSite === "auto"
      ? "自动最低"
      : q.matchedBaseOffer
        ? "已锁定"
        : `锁定站无货，暂按最低`;
  const feePctStr = (q.platformFeeRate * 100).toFixed(1);

  const lines = [
    `${q.brandMeta.icon} ${bName} · ${cLabel} · ${fvLabel}`,
    `⏱ 数据更新：${formatTimeCN(q.generatedAt)}｜汇率 1 USD = ¥${q.cnyRate.toFixed(3)}`,
    "━━━━━━━━━━━━━━",
    `💰 成本价：$${money(p.costUsd)} ≈ ¥${money(p.costCny)}`,
    `   基准站：${ref.siteName}（${baseMode} · ${stockTag} · 汇率比 ${ref.calcFxRatio.toFixed(2)}%）`,
    `🏷️ 参考售价：¥${money(p.refPriceCny)}（系数 ${q.marginFactor}）`,
    `📈 利润测算：净利润 ¥${money(p.netProfitCny)}｜净利率 ${p.realNetMarginPct.toFixed(2)}%`,
    `   （毛利率 ${p.grossMarginPct.toFixed(2)}% - ${feePctStr}%平台费 ¥${money(p.platformFeeCny)}）`,
  ];

  if (q.inStockTop.length > 0) {
    lines.push("━━━━━━━━━━━━━━", "🛒 全网在售低价 Top3：");
    q.inStockTop.forEach((o, i) => {
      const cny = o.calcPayUsd * q.cnyRate;
      const stockStr = typeof o.stockCount === "number" && o.stockCount > 0 ? ` 余${o.stockCount}` : "";
      lines.push(
        `  ${i + 1}. ${o.siteName}：$${money(o.calcPayUsd)} (¥${money(cny)})｜${o.calcFxRatio.toFixed(2)}%${stockStr}`
      );
    });
  } else {
    lines.push("⚠️ 当前 16 站该规格均显示缺货");
  }

  if (q.splitPlans?.length) {
    const sp = q.splitPlans[0];
    const saveUsd = q.inStockTop[0] ? q.inStockTop[0].calcPayUsd - sp.totalUsd : 0;
    const legDesc = sp.legs
      .map((l) => `${formatFaceValue(l.fv)}${l.qty > 1 ? `×${l.qty}` : ""}(${l.siteName})`)
      .join(" + ");
    lines.push(
      `🧩 拆分更省：${legDesc} = $${money(sp.totalUsd)}（¥${money(sp.totalUsd * q.cnyRate)}${saveUsd > 0 ? `，省 ¥${money(saveUsd * q.cnyRate)}` : ""}）`
    );
  }

  if (skuStats && skuStats.count > 0) {
    let invLine = `📦 自持库存：在库 ${skuStats.count} 张`;
    if (skuStats.avgCostCny !== null) {
      const ownNet = p.refPriceCny - skuStats.avgCostCny - p.platformFeeCny;
      const ownRate = p.refPriceCny > 0 ? (ownNet / p.refPriceCny) * 100 : 0;
      invLine += `｜均价 ¥${money(skuStats.avgCostCny)}`;
      lines.push(invLine);
      lines.push(`   按现售价出自持卡：预计净赚 ¥${money(ownNet)}/张（净利率 ${ownRate.toFixed(2)}%）`);
    } else {
      lines.push(invLine + "（未录入进货成本）");
    }
  } else {
    lines.push("📦 自持库存：0 张");
  }

  return lines.join("\n");
}

export class CommandEngine {
  constructor({ db, monitorStore, config }) {
    this.db = db;
    this.monitorStore = monitorStore;
    this.config = config;
  }

  /**
   * 统一消息入口，返回回复文本；返回 null 表示不触发（忽略普通群聊）
   */
  handleMessage({ text, chatId = "", senderId = "", senderName = "", isGroup = false, isDirectCommand = false }) {
    const { text: cleanText, mentioned } = stripAtPrefix(text, this.config.wechat.botName);
    if (!cleanText) return null;

    const actor = senderName || senderId || "unknown";
    const lines = cleanText.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;

    const firstLine = lines[0];
    const tokens = firstLine.split(/\s+/).filter(Boolean);
    const cmdRaw = tokens[0];
    const cmd = cmdRaw.toLowerCase();

    // 「群ID」指令不受白名单限制，方便刚拉进群时直接查出 xxx@chatroom
    if (["群id", "chatid", "查看群id", "本群id"].includes(cmd)) {
      const inWhite = this.config.allowedGroups.includes(chatId);
      return [
        `📌 当前会话 ID：${chatId || "(空)"}`,
        `类型：${isGroup ? "群聊" : "私聊"}｜白名单状态：${
          !isGroup
            ? this.config.allowPrivate
              ? "私聊已开放"
              : "私聊未开放"
            : this.config.allowedGroups.length === 0
              ? "未设白名单（仅允许群ID/本地调试，请配置 BOT_ALLOWED_GROUPS）"
              : inWhite
                ? "✅ 已在白名单"
                : "❌ 未在白名单"
        }`,
      ].join("\n");
    }

    // 权限/白名单门禁（Web 调试台传 isDirectCommand=true 跳过微信白名单）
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
      return this.handleStockIn({ tokens: tokens.slice(1), extraLines: lines.slice(1), actor, chatId });
    }

    if (["库存", "查库存", "余量"].includes(cmd)) {
      return this.handleInventoryQuery({ tokens: tokens.slice(1) });
    }

    if (["提取", "出库", "取卡", "发卡", "提卡"].includes(cmd)) {
      return this.handleExtract({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["退回", "回库", "撤回出库", "撤销提取"].includes(cmd)) {
      return this.handleReturn({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["作废", "坏卡"].includes(cmd)) {
      return this.handleVoid({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["流水", "日志", "记录", "明细"].includes(cmd)) {
      return this.handleLogs({ tokens: tokens.slice(1) });
    }

    if (["查价", "价格", "报价", "利润", "测算", "比价"].includes(cmd)) {
      return this.handlePriceQuery({ tokens: tokens.slice(1) });
    }

    if (["设系数", "改系数", "利润系数", "系数"].includes(cmd)) {
      return this.handleSetMargin({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["锁站", "基准站", "设基准站"].includes(cmd)) {
      return this.handleSetBaseSite({ tokens: tokens.slice(1), actor, chatId });
    }

    if (["规则", "系数列表", "定价规则"].includes(cmd)) {
      return this.handleListRules();
    }

    // 快捷查价免前缀：如 "苹果 荷兰 100" 或 "ps 美区 50 1.2"
    if (lines.length === 1 && tokens.length >= 3 && tokens.length <= 4) {
      const b = resolveBrand(tokens[0]);
      const c = resolveCountry(tokens[1]);
      const fv = parseFaceValueToken(tokens[2]);
      const maybeMargin = tokens[3] ? Number(tokens[3]) : null;
      const validExtra = !tokens[3] || (Number.isFinite(maybeMargin) && maybeMargin > 0.5 && maybeMargin < 5);
      if (b && c && fv && validExtra) {
        return this.handlePriceQuery({ tokens });
      }
    }

    // 被 @ 但无法识别指令时给出简短提示；普通闲聊直接忽略
    if (mentioned || isDirectCommand) {
      return "未识别的指令。发送「帮助」查看库存入库、提取及查价指令格式。";
    }
    return null;
  }

  handleStockIn({ tokens, extraLines, actor, chatId }) {
    if (tokens.length < 3) {
      return [
        "❌ 入库格式不足，示例：",
        "单张：入库 苹果 美区 100 XXXX-XXXX 成本680 渠道Statero",
        "批量：首行写「入库 苹果 荷兰 50 成本405」，换行每行一条卡密",
      ].join("\n");
    }

    const brand = resolveBrand(tokens[0]);
    const country = resolveCountry(tokens[1]);
    const faceValue = parseFaceValueToken(tokens[2]);

    if (!brand) return `❌ 无法识别系列「${tokens[0]}」，支持：苹果/PS/Xbox/Steam/任天堂/Uber/Roblox/暴雪`;
    if (!country) return `❌ 无法识别国家「${tokens[1]}」，示例：美国/美区/US、荷兰/NL、日本/JP、土耳其/TR`;
    if (!faceValue) return `❌ 无法识别规格面值「${tokens[2]}」，请输入正数面值如 50、100、5000`;

    const latest = this.monitorStore.getSafe();
    const cnyRate = this.monitorStore.getCnyRate();
    const cMeta = getCountryMeta(country, latest);
    const bMeta = getBrandMeta(brand);

    let costCny = null;
    let costUsd = null;
    let source = "";
    const noteParts = [];
    const inlineCodes = [];

    for (const tk of tokens.slice(3)) {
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
      // 如果没有后续换行卡密，其余 token 当作卡密（逗号可拆分多条）
      if (extraLines.length === 0) {
        for (const piece of tk.split(/[,，]/).map((s) => s.trim()).filter(Boolean)) {
          inlineCodes.push(piece);
        }
      } else {
        noteParts.push(tk);
      }
    }

    const codes = extraLines.length > 0 ? extraLines : inlineCodes;
    if (!codes.length) {
      return "❌ 未检测到卡密，请在命令末尾粘贴卡密或换行粘贴多条卡密。";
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

    const lines = [
      `✅ 入库完成｜${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code}) · ${formatFaceValue(faceValue)} ${cMeta.currency}`,
      `成功入库：${res.inserted.length} 张${res.duplicates.length ? `｜跳过重复：${res.duplicates.length} 张` : ""}`,
    ];
    if (costCny !== null) {
      lines.push(`单张成本：¥${money(costCny)}${costUsd ? `（≈ $${money(costUsd)}）` : ""}`);
    }
    if (source) lines.push(`采购渠道：${source}`);
    if (noteParts.length) lines.push(`备注：${noteParts.join(" ")}`);
    if (res.inserted.length > 0 && res.inserted.length <= 5) {
      lines.push(`卡片编号：${res.inserted.map((x) => `#${x.id}`).join(" ")}`);
    }
    lines.push(
      `📦 该规格当前在库：${res.skuStats.count} 张${
        res.skuStats.avgCostCny !== null ? `（在库均价 ¥${money(res.skuStats.avgCostCny)}）` : ""
      }`
    );
    return lines.join("\n");
  }

  handleInventoryQuery({ tokens }) {
    let brand = null;
    let country = null;
    let faceValue = null;

    for (const tk of tokens) {
      if (!brand) {
        const b = resolveBrand(tk);
        if (b) {
          brand = b;
          continue;
        }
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
      return `❌ 无法识别筛选条件「${tk}」。示例：库存 / 库存 苹果 / 库存 苹果 美区 100`;
    }

    const rows = this.db.getInventorySummary({ brand, country, faceValue });
    const latest = this.monitorStore.getSafe();

    if (!rows.length) {
      const scope = [
        brand ? getBrandMeta(brand).name : "全部系列",
        country ? getCountryMeta(country, latest).name : "",
        faceValue !== null ? formatFaceValue(faceValue) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `📦 当前【${scope}】暂无在库礼品卡。`;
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

    const headerScope = [
      brand ? getBrandMeta(brand).name : "全部",
      country ? getCountryMeta(country, latest).name : "",
      faceValue !== null ? formatFaceValue(faceValue) : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const lines = [
      `📦 自持库存清单（${headerScope}）`,
      `总余量：${totalCards} 张${costedCards > 0 ? `｜已知成本货值：¥${money(totalCostCny)}` : ""}`,
      "━━━━━━━━━━━━━━",
    ];

    for (const [gk, items] of grouped.entries()) {
      const [bId, cCode] = gk.split("|");
      const bMeta = getBrandMeta(bId);
      const cMeta = getCountryMeta(cCode, latest);
      lines.push(`${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code})`);
      for (const it of items) {
        const costInfo =
          it.avgCostCny !== null && it.avgCostCny !== undefined
            ? `｜均价 ¥${money(it.avgCostCny)}`
            : "";
        lines.push(`  • ${formatFaceValue(it.faceValue)} ${it.currency}：${it.count} 张${costInfo}`);
      }
    }

    return lines.join("\n");
  }

  handleExtract({ tokens, actor, chatId }) {
    if (tokens.length < 3) {
      return "❌ 提取格式：提取 <系列> <国家> <规格> [数量] [备注]\n示例：提取 苹果 美区 100 2张 闲鱼单123";
    }

    const brand = resolveBrand(tokens[0]);
    const country = resolveCountry(tokens[1]);
    const faceValue = parseFaceValueToken(tokens[2]);
    if (!brand) return `❌ 无法识别系列「${tokens[0]}」`;
    if (!country) return `❌ 无法识别国家「${tokens[1]}」`;
    if (!faceValue) return `❌ 无法识别规格面值「${tokens[2]}」`;

    let quantity = 1;
    const noteParts = [];
    for (const tk of tokens.slice(3)) {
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

    // 联动监控站获取当前参考售价（用于记录并测算本次出库利润）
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
    });

    const bMeta = getBrandMeta(brand);
    const cMeta = getCountryMeta(country, latest);

    if (!res.ok) {
      return `❌ 库存不足！${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name} · ${formatFaceValue(faceValue)} ${cMeta.currency}\n请求提取 ${res.requested} 张，当前仅剩 ${res.availableCount} 张。`;
    }

    const lines = [
      `📤 提取成功（批次 ${res.batchId}）`,
      `${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code}) · ${formatFaceValue(faceValue)} ${res.cards[0].currency} × ${res.cards.length}`,
      "━━━━━━━━━━━━━━",
    ];

    res.cards.forEach((c, idx) => {
      const costTag = c.cost_cny !== null ? ` (成本 ¥${money(c.cost_cny)})` : "";
      lines.push(`${idx + 1}. [#${c.id}] ${c.code}${costTag}`);
    });

    lines.push("━━━━━━━━━━━━━━");
    const costed = res.cards.filter((c) => c.cost_cny !== null);
    if (costed.length === res.cards.length && refPriceCny !== null) {
      const totalCost = costed.reduce((s, c) => s + Number(c.cost_cny), 0);
      const totalRev = refPriceCny * res.cards.length;
      const fee = totalRev * this.config.platformFeeRate;
      const net = totalRev - totalCost - fee;
      const rate = totalRev > 0 ? (net / totalRev) * 100 : 0;
      lines.push(
        `💹 利润参考：实持成本 ¥${money(totalCost)}｜现售价 ¥${money(totalRev)}｜预计净赚 ¥${money(net)} (${rate.toFixed(2)}%)`
      );
    } else if (refPriceCny !== null) {
      lines.push(`🏷️ 当前监控参考售价：¥${money(refPriceCny)}/张`);
    }
    if (note) lines.push(`📝 备注：${note}`);
    lines.push(`📦 该规格剩余库存：${res.remaining} 张（如需撤销请发：退回 ${res.batchId}）`);
    return lines.join("\n");
  }

  handleReturn({ tokens, actor, chatId }) {
    if (!tokens.length) {
      return "❌ 请提供要退回的卡片编号、批次号或卡密尾号。\n示例：退回 #12 或 退回 EX-20261207-xxxx";
    }
    const id = tokens[0];
    const res = this.db.returnCards({ identifier: id, actor, chatId });
    if (!res.ok) {
      if (res.reason === "ambiguous") {
        const list = res.matches
          .map((c) => `  • #${c.id} | ${c.brand}/${c.country} ${formatFaceValue(c.face_value)} | 尾号 ${c.code.slice(-6)}`)
          .join("\n");
        return `⚠️ 匹配到多张已出库卡片，请改用明确卡片 ID 退回：\n${list}`;
      }
      return `❌ 未找到标识为「${id}」的已出库卡片。`;
    }
    const summary = res.cards
      .map((c) => `#${c.id} (${c.brand}/${c.country} ${formatFaceValue(c.face_value)} ${c.currency})`)
      .join("、");
    return `↩️ 已将 ${res.cards.length} 张卡退回可售库存：${summary}`;
  }

  handleVoid({ tokens, actor, chatId }) {
    if (!tokens.length) {
      return "❌ 请提供要作废的卡片 ID 或完整卡密。\n示例：作废 #12 已失效";
    }
    const id = tokens[0];
    const note = tokens.slice(1).join(" ").trim();
    const res = this.db.voidCard({ identifier: id, actor, chatId, note });
    if (!res.ok) {
      return `❌ 未找到可作废的卡片「${id}」。`;
    }
    const c = res.card;
    return `🗑️ 已作废卡片 #${c.id}（${c.brand}/${c.country} ${formatFaceValue(c.face_value)} ${c.currency}）${note ? `，原因：${note}` : ""}`;
  }

  handleLogs({ tokens }) {
    const lim = Math.min(30, Math.max(1, Number(tokens[0]) || 10));
    const logs = this.db.getRecentLogs(lim);
    if (!logs.length) return "📋 暂无操作流水记录。";
    const lines = [`📋 最近 ${logs.length} 条操作流水：`];
    for (const l of logs) {
      lines.push(`• [${formatTimeCN(l.created_at)}] ${l.summary}${l.actor ? `（${l.actor}）` : ""}`);
    }
    return lines.join("\n");
  }

  handlePriceQuery({ tokens }) {
    if (tokens.length < 2) {
      return "❌ 查价格式：查价 <系列> <国家> [规格] [临时系数]\n示例：查价 苹果 荷兰 100 或 查价 ps 土区";
    }

    const brand = resolveBrand(tokens[0]);
    const country = resolveCountry(tokens[1]);
    if (!brand) return `❌ 无法识别系列「${tokens[0]}」，支持：苹果/PS/Xbox/Steam/任天堂/Uber/Roblox/暴雪`;
    if (!country) return `❌ 无法识别国家「${tokens[1]}」，示例：美国/US、荷兰/NL、日本/JP、土耳其/TR`;

    let latest;
    try {
      latest = this.monitorStore.load();
    } catch (err) {
      return `❌ ${err.message}`;
    }

    const rule = this.db.getPricingRule(brand, country);
    const savedMargin = rule?.margin_factor || this.config.defaultMarginFactor;
    const baseSite = rule?.base_site || "auto";

    // 未指定面值 -> 返回该国常见面值速览
    if (tokens.length === 2) {
      const ov = queryCountryOverview(latest, {
        brand,
        country,
        marginFactor: savedMargin,
        baseSite,
        platformFeeRate: this.config.platformFeeRate,
      });
      if (!ov.ok) {
        return `❌ 监控站暂无 ${ov.brandMeta.icon} ${ov.brandMeta.name} · ${ov.countryMeta.flag} ${ov.countryMeta.name}(${ov.countryMeta.code}) 的报价数据。`;
      }
      const lines = [
        `${ov.brandMeta.icon} ${ov.brandMeta.name} · ${ov.countryMeta.flag} ${ov.countryMeta.name}(${ov.countryMeta.code}) 报价速览`,
        `⏱ ${formatTimeCN(ov.generatedAt)}｜系数 ${ov.marginFactor}｜基准：${ov.baseSite === "auto" ? "自动最低" : ov.baseSite}`,
        "━━━━━━━━━━━━━━",
      ];
      for (const it of ov.items) {
        const sku = this.db.getSkuStats(brand, country, it.faceValue);
        const invStr = sku.count > 0 ? `｜库${sku.count}` : "";
        const oosTag = it.refOffer.inStock ? "" : "⚠️缺货";
        lines.push(
          `• ${formatFaceValue(it.faceValue)} ${it.currency}：本¥${money(it.pricing.costCny)} → 售¥${money(it.pricing.refPriceCny)}｜净利¥${money(it.pricing.netProfitCny)}(${it.pricing.realNetMarginPct.toFixed(1)}%)${invStr}${oosTag}`
        );
      }
      if (ov.extraFaces?.length) {
        lines.push(`➕ 其余有货面值：${ov.extraFaces.map(formatFaceValue).join(" / ")}`);
      }
      if (ov.rangeNotes.length) {
        lines.push(`🎚️ 支持区间自定义面值：${ov.rangeNotes.join("、")}`);
      }
      lines.push(`💡 查单规格明细请发：查价 ${tokens[0]} ${tokens[1]} <面值>`);
      return lines.join("\n");
    }

    const faceValue = parseFaceValueToken(tokens[2]);
    if (!faceValue) {
      return `❌ 无法识别规格面值「${tokens[2]}」，请输入数字面值如 50 / 100 / 5000`;
    }

    let marginFactor = savedMargin;
    if (tokens[3]) {
      const tempM = Number(tokens[3]);
      if (Number.isFinite(tempM) && tempM > 0.5 && tempM < 5) {
        marginFactor = tempM;
      } else {
        return `❌ 临时利润系数「${tokens[3]}」不合理，请输入 0.5 ~ 5 之间的数字（如 1.15）`;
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
    return formatQuoteReply(q, skuStats);
  }

  handleSetMargin({ tokens, actor, chatId }) {
    if (tokens.length < 3) {
      return "❌ 格式：设系数 <系列> <国家> <系数|默认>\n示例：设系数 苹果 荷兰 1.15";
    }
    const brand = resolveBrand(tokens[0]);
    const country = resolveCountry(tokens[1]);
    if (!brand) return `❌ 无法识别系列「${tokens[0]}」`;
    if (!country) return `❌ 无法识别国家「${tokens[1]}」`;

    const raw = tokens[2].toLowerCase();
    let val = null;
    if (!["默认", "重置", "reset", "default"].includes(raw)) {
      val = Number(raw);
      if (!Number.isFinite(val) || val <= 0.5 || val >= 5) {
        return `❌ 利润系数「${tokens[2]}」无效，请输入 0.5 ~ 5 之间的数值（例如 1.15、1.20）`;
      }
    }

    this.db.setPricingRule({ brand, country, marginFactor: val, actor, chatId });
    const bMeta = getBrandMeta(brand);
    const cMeta = getCountryMeta(country, this.monitorStore.getSafe());
    return `✅ 已更新 ${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code}) 利润系数为：${
      val === null ? `全局默认 (${this.config.defaultMarginFactor})` : val
    }`;
  }

  handleSetBaseSite({ tokens, actor, chatId }) {
    if (tokens.length < 3) {
      return "❌ 格式：锁站 <系列> <国家> <站点名|自动>\n示例：锁站 苹果 荷兰 statero 或 锁站 苹果 荷兰 自动";
    }
    const brand = resolveBrand(tokens[0]);
    const country = resolveCountry(tokens[1]);
    if (!brand) return `❌ 无法识别系列「${tokens[0]}」`;
    if (!country) return `❌ 无法识别国家「${tokens[1]}」`;

    const latest = this.monitorStore.getSafe();
    const siteId = resolveSiteId(tokens[2], latest?.sites);
    if (!siteId) {
      return `❌ 未识别站点「${tokens[2]}」，常见站点：statero / bitrefill / kryptomate / tokenstore / coinsbee / driffle / 自动`;
    }

    this.db.setPricingRule({
      brand,
      country,
      baseSite: siteId === "auto" ? null : siteId,
      actor,
      chatId,
    });
    const bMeta = getBrandMeta(brand);
    const cMeta = getCountryMeta(country, latest);
    const siteLabel = siteId === "auto" ? "自动（全网最便宜）" : latest?.sites?.[siteId]?.name || siteId;
    return `✅ 已更新 ${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code}) 基准参考站为：${siteLabel}`;
  }

  handleListRules() {
    const rules = this.db.listPricingRules();
    const latest = this.monitorStore.getSafe();
    const lines = [
      `⚙️ 定价规则（全局默认系数 ${this.config.defaultMarginFactor}｜平台费 ${(this.config.platformFeeRate * 100).toFixed(1)}%）`,
    ];
    if (!rules.length) {
      lines.push("当前未设置任何国家自定义覆盖规则。");
      return lines.join("\n");
    }
    for (const r of rules) {
      const bMeta = getBrandMeta(r.brand);
      const cMeta = getCountryMeta(r.country, latest);
      const mStr = r.margin_factor ? `系数 ${r.margin_factor}` : `系数 默认(${this.config.defaultMarginFactor})`;
      const sStr = r.base_site ? `锁站 ${latest?.sites?.[r.base_site]?.name || r.base_site}` : "自动最低";
      lines.push(`• ${bMeta.icon} ${bMeta.name} · ${cMeta.flag} ${cMeta.name}(${cMeta.code})：${mStr}｜${sStr}`);
    }
    return lines.join("\n");
  }
}
