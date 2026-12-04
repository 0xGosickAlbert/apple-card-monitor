import fs from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { BRAND_SERIES, COUNTRY_META, DATA_DIR, loadEnv } from "./utils.mjs";

export const ALERTS_CONFIG_PATH = path.join(DATA_DIR, "alerts.json");
export const ALERTS_STATE_PATH = path.join(DATA_DIR, "alert-state.json");

const DASHBOARD_URL = "https://0xGosickAlbert.github.io/apple-card-monitor/";
const BRAND_MAP = new Map(BRAND_SERIES.map((b) => [b.id, b]));
const RELIABLE_SITE_STATUSES = new Set(["ok", "api_ok", "browser_cache"]);

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function parseFaceValue(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function offerMatchesFaceValue(offer, faceValue) {
  if (faceValue === null || faceValue === undefined) return true;
  if (offer.type === "fixed") {
    return Math.abs(Number(offer.faceValue) - faceValue) < 1e-6;
  }
  if (offer.type === "range") {
    const inBounds = faceValue >= Number(offer.minFaceValue) && faceValue <= Number(offer.maxFaceValue);
    if (!inBounds) return false;
    const step = Number(offer.step) || 1;
    if (step > 1) {
      const steps = (faceValue - Number(offer.minFaceValue)) / step;
      return Math.abs(steps - Math.round(steps)) < 1e-4;
    }
    return true;
  }
  return false;
}

export function normalizeRule(rule) {
  if (!rule || typeof rule !== "object") return null;
  const brand = String(rule.brand || "apple").trim().toLowerCase();
  const country = String(rule.country || "").trim().toUpperCase();
  const siteId = String(rule.siteId || "*").trim().toLowerCase() || "*";
  const faceValue = parseFaceValue(rule.faceValue);
  if (!BRAND_MAP.has(brand) || !country) return null;
  const id = faceValue !== null
    ? `${brand}|${country}|${siteId}|fv:${faceValue}`
    : `${brand}|${country}|${siteId}`;
  return {
    id,
    brand,
    country,
    siteId,
    faceValue,
    enabled: rule.enabled !== false,
    note: typeof rule.note === "string" ? rule.note.trim() : "",
    createdAt: rule.createdAt || null,
  };
}

function formatBeijingTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function summarizeOffers(offers, cnyRate, targetFaceValue = null) {
  const calcUsd = (o) => {
    if (o.type === "range") {
      const fv = targetFaceValue !== null ? targetFaceValue : o.minFaceValue;
      return fv * o.unitPayUsd;
    }
    return o.payUsd;
  };
  const sorted = [...offers].sort((a, b) => calcUsd(a) - calcUsd(b));
  const best = sorted[0];
  const fixedVals = [...new Set(offers.filter((o) => o.type === "fixed").map((o) => o.faceValue))].sort((a, b) => a - b);
  const ranges = offers.filter((o) => o.type === "range");
  const currency = best?.currency || "";

  const faceParts = [];
  if (targetFaceValue !== null) {
    faceParts.push(`指定规格 ${targetFaceValue} ${currency}`.trim());
    if (ranges.length && !fixedVals.length) {
      faceParts.push(`由自定义区间提供`);
    }
  } else {
    if (fixedVals.length) {
      const preview = fixedVals.length > 8 ? `${fixedVals.slice(0, 8).join(" / ")} 等 ${fixedVals.length} 档` : fixedVals.join(" / ");
      faceParts.push(`${preview} ${currency}`);
    }
    if (ranges.length) {
      const minV = Math.min(...ranges.map((r) => r.minFaceValue));
      const maxV = Math.max(...ranges.map((r) => r.maxFaceValue));
      faceParts.push(`自定义区间 ${minV}~${maxV} ${currency}`);
    }
  }

  let bestPriceText = "-";
  if (best) {
    const usd = calcUsd(best);
    const cny = cnyRate > 0 ? usd * cnyRate : null;
    const faceLabel =
      targetFaceValue !== null
        ? `${targetFaceValue} ${best.currency}`
        : best.type === "range"
          ? `${best.minFaceValue} ${best.currency} 起`
          : `${best.faceValue} ${best.currency}`;
    bestPriceText = `${faceLabel}：$${usd.toFixed(2)}${cny ? `（≈ ¥${cny.toFixed(2)}）` : ""}`;
  }

  const bestFx = offers
    .map((o) => Number(o.fxRatio))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b)[0];

  return {
    count: offers.length,
    currency,
    faceSummary: faceParts.join("；") || "-",
    bestPriceText,
    bestFxText: bestFx ? `${bestFx.toFixed(2)}%` : "-",
    url: best?.url || DASHBOARD_URL,
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function encodeMimeWord(text) {
  return `=?UTF-8?B?${Buffer.from(String(text), "utf8").toString("base64")}?=`;
}

function wrapBase64(buf) {
  return buf.toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/**
 * 零依赖原生 TLS SMTP 发信（默认适配 Gmail smtp.gmail.com:465）
 */
async function sendSmtpMail({ host, port, user, pass, from, toList, subject, text, html }) {
  const cleanPass = String(pass).replace(/\s+/g, "");
  const boundary = `----=_GiftCardMonitor_${Date.now().toString(36)}`;
  const fromHeader = from && from.includes("<")
    ? from.replace(/^([^<]+)</, (_, name) => `${encodeMimeWord(name.trim())} <`)
    : `${encodeMimeWord("礼品卡补货监控")} <${from || user}>`;

  const rawHeaders = [
    `From: ${fromHeader}`,
    `To: ${toList.join(", ")}`,
    `Subject: ${encodeMimeWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  const mimeBody = [
    ...rawHeaders,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(text, "utf8")),
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(html, "utf8")),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port: Number(port) || 465,
      servername: host,
      timeout: 20000,
    });

    let buffer = "";
    let waitResolve = null;
    let waitReject = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (waitReject) {
        const rj = waitReject;
        waitResolve = null;
        waitReject = null;
        rj(err);
      }
      reject(err);
    };

    const tryFlushResponse = () => {
      if (!waitResolve) return;
      const lines = buffer.split("\r\n");
      // 保留最后未完整的一行
      const completeLines = lines.slice(0, -1);
      if (!completeLines.length) return;
      for (let i = 0; i < completeLines.length; i++) {
        const line = completeLines[i];
        // SMTP 最终行格式为 "XYZ ..."（第 4 个字符为空格或行尾）
        if (/^\d{3}( |$)/.test(line)) {
          const consumed = completeLines.slice(0, i + 1);
          buffer = [...completeLines.slice(i + 1), lines[lines.length - 1]].join("\r\n");
          const code = Number(line.slice(0, 3));
          const res = waitResolve;
          waitResolve = null;
          waitReject = null;
          res({ code, message: consumed.join("\n") });
          return;
        }
      }
    };

    const readResp = (expectedCodes) =>
      new Promise((res, rej) => {
        waitResolve = (reply) => {
          if (!expectedCodes.includes(reply.code)) {
            rej(new Error(`SMTP 返回异常 (${reply.code}): ${reply.message}`));
          } else {
            res(reply);
          }
        };
        waitReject = rej;
        tryFlushResponse();
      });

    const sendCmd = async (cmd, expectedCodes) => {
      socket.write(`${cmd}\r\n`);
      return readResp(expectedCodes);
    };

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      tryFlushResponse();
    });
    socket.on("timeout", () => fail(new Error(`SMTP 连接超时 (${host}:${port})`)));
    socket.on("error", (err) => fail(err));

    socket.once("secureConnect", async () => {
      try {
        await readResp([220]);
        await sendCmd("EHLO giftcard-monitor.local", [250]);
        await sendCmd("AUTH LOGIN", [334]);
        await sendCmd(Buffer.from(user, "utf8").toString("base64"), [334]);
        await sendCmd(Buffer.from(cleanPass, "utf8").toString("base64"), [235]);
        await sendCmd(`MAIL FROM:<${user}>`, [250]);
        for (const rcpt of toList) {
          await sendCmd(`RCPT TO:<${rcpt}>`, [250, 251]);
        }
        await sendCmd("DATA", [354]);
        // 按 RFC 5321 对行首 "." 做 dot-stuffing
        const stuffed = mimeBody.replace(/^\./gm, "..");
        socket.write(`${stuffed}\r\n.\r\n`);
        await readResp([250]);
        try {
          await sendCmd("QUIT", [221, 250]);
        } catch {
          // 忽略 QUIT 阶段对端提前关闭
        }
        if (!settled) {
          settled = true;
          socket.end();
          resolve();
        }
      } catch (err) {
        fail(err);
      }
    });
  });
}

export async function sendAlertEmail({ subject, text, html }) {
  const toRaw = (process.env.ALERT_EMAIL_TO || "").trim();
  const toList = toRaw
    .split(/[,\s;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!toList.length) {
    console.log("   [提醒] 未配置 ALERT_EMAIL_TO，跳过发信");
    return { sent: false, reason: "no_recipient" };
  }

  const smtpUser = (process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.SMTP_PASS || "").trim();
  const smtpHost = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const smtpPort = Number(process.env.SMTP_PORT || 465);
  const smtpFrom = (process.env.SMTP_FROM || "").trim();

  if (smtpUser && smtpPass) {
    await sendSmtpMail({
      host: smtpHost,
      port: smtpPort,
      user: smtpUser,
      pass: smtpPass,
      from: smtpFrom || smtpUser,
      toList,
      subject,
      text,
      html,
    });
    return { sent: true, via: `smtp:${smtpHost}`, to: toList };
  }

  const resendKey = (process.env.RESEND_API_KEY || "").trim();
  if (resendKey) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: smtpFrom || "GiftCard Monitor <onboarding@resend.dev>",
        to: toList,
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Resend API 错误 (${res.status}): ${body.slice(0, 200)}`);
    }
    return { sent: true, via: "resend", to: toList };
  }

  console.log("   [提醒] 未配置 SMTP_USER/SMTP_PASS（或 RESEND_API_KEY），跳过发信");
  return { sent: false, reason: "no_credentials" };
}

function buildRestockEmail(events, generatedAt, cnyRate) {
  const first = events[0];
  const firstFaceTag = first.faceValue !== null
    ? ` · ${first.faceValue}${first.summary.currency ? " " + first.summary.currency : ""}`
    : "";
  const subject =
    events.length === 1
      ? `[补货提醒] ${first.brandName} · ${first.countryName} (${first.country})${firstFaceTag} · ${first.siteName} 已恢复供货`
      : `[补货提醒] ${first.brandName} · ${first.countryName}${firstFaceTag} 等 ${events.length} 项已恢复供货`;

  const bjTime = formatBeijingTime(generatedAt);

  const textLines = [
    `礼品卡监控检测到以下目标已恢复供货（检测时间：${bjTime}）：`,
    "",
  ];
  for (const e of events) {
    const faceTag = e.faceValue !== null
      ? ` | 规格：${e.faceValue}${e.summary.currency ? " " + e.summary.currency : ""}`
      : "";
    textLines.push(
      `• ${e.brandName} | ${e.countryFlag} ${e.countryName} (${e.country})${faceTag} | 网站：${e.siteName}`,
      `  有货规格（${e.summary.count}条）：${e.summary.faceSummary}`,
      `  参考最低价：${e.summary.bestPriceText} | 真实汇率比：${e.summary.bestFxText}`,
      `  购买链接：${e.summary.url}`,
      ""
    );
  }
  textLines.push(`查看实时比价看板：${DASHBOARD_URL}`);

  const rowsHtml = events
    .map(
      (e) => {
        const faceBadge = e.faceValue !== null
          ? `<span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:#eff6ff;color:#0071e3;font-size:12px;font-weight:600;">${escapeHtml(e.faceValue)}${e.summary.currency ? " " + escapeHtml(e.summary.currency) : ""}</span>`
          : "";
        return `
      <div style="border:1px solid #e5e7eb;border-radius:12px;padding:14px 16px;margin-bottom:12px;background:#ffffff;">
        <div style="font-size:15px;font-weight:700;color:#111827;margin-bottom:6px;">
          ${escapeHtml(e.brandIcon)} ${escapeHtml(e.brandName)} · ${escapeHtml(e.countryFlag)} ${escapeHtml(e.countryName)} (${escapeHtml(e.country)})${faceBadge}
          <span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:#ecfdf5;color:#059669;font-size:12px;font-weight:600;">${escapeHtml(e.siteName)} 已补货</span>
        </div>
        <div style="font-size:13px;color:#374151;line-height:1.7;">
          <div><strong>有货规格（${e.summary.count} 条）：</strong>${escapeHtml(e.summary.faceSummary)}</div>
          <div><strong>最低价参考：</strong>${escapeHtml(e.summary.bestPriceText)}</div>
          <div><strong>最低真实汇率比：</strong>${escapeHtml(e.summary.bestFxText)}</div>
        </div>
        <div style="margin-top:10px;">
          <a href="${escapeHtml(e.summary.url)}" style="display:inline-block;background:#0071e3;color:#ffffff;text-decoration:none;padding:7px 14px;border-radius:8px;font-size:13px;font-weight:600;">前往 ${escapeHtml(e.siteName)} 购买 ↗</a>
        </div>
      </div>`;
      }
    )
    .join("");

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<body style="margin:0;padding:16px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;color:#111827;">
  <div style="max-width:620px;margin:0 auto;">
    <div style="background:#0071e3;color:#ffffff;padding:16px 20px;border-radius:14px 14px 0 0;">
      <div style="font-size:17px;font-weight:700;">🔔 礼品卡上游恢复供货提醒</div>
      <div style="font-size:12px;opacity:0.9;margin-top:4px;">检测时间：${escapeHtml(bjTime)} · 参考汇率 1 USD ≈ ¥${cnyRate ? cnyRate.toFixed(3) : "-"}</div>
    </div>
    <div style="background:#f9fafb;padding:16px;border:1px solid #e5e7eb;border-top:0;border-radius:0 0 14px 14px;">
      ${rowsHtml}
      <div style="text-align:center;margin-top:16px;font-size:12px;color:#6b7280;">
        <a href="${DASHBOARD_URL}" style="color:#0071e3;text-decoration:none;">打开全球实时比价看板 ↗</a>
      </div>
    </div>
  </div>
</body>
</html>`;

  return { subject, text: textLines.join("\n"), html };
}

/**
 * 采集完成后检查补货提醒规则并发送邮件（缺货 -> 恢复有货时触发）
 */
export async function checkAndNotifyRestock(latestData) {
  const cfg = await readJsonSafe(ALERTS_CONFIG_PATH, { rules: [] });
  const rules = (Array.isArray(cfg?.rules) ? cfg.rules : [])
    .map(normalizeRule)
    .filter((r) => r && r.enabled);

  const prevState = await readJsonSafe(ALERTS_STATE_PATH, { items: {}, ruleStates: {} });
  const prevItems = prevState?.items && typeof prevState.items === "object" ? prevState.items : {};
  const prevRuleStates = prevState?.ruleStates && typeof prevState.ruleStates === "object" ? prevState.ruleStates : {};

  if (!rules.length) {
    return { checked: 0, triggered: 0, sent: false };
  }

  const nowIso = latestData?.generatedAt || new Date().toISOString();
  const nowMs = Date.now();
  const cooldownMs = Math.max(0, Number(process.env.ALERT_COOLDOWN_MINUTES ?? 30)) * 60 * 1000;
  const sitesMeta = latestData?.sites || {};
  const offers = Array.isArray(latestData?.offers) ? latestData.offers : [];
  const cnyRate = Number(latestData?.rateInfo?.rates?.CNY || 0);

  const nextItems = {};
  const nextRuleStates = {};
  const triggeredEvents = [];
  const seenEventKey = new Set();

  for (const rule of rules) {
    const ruleKey = rule.id;
    const prevRule = prevRuleStates[ruleKey] || null;
    const fvSuffix = rule.faceValue !== null ? `|fv:${rule.faceValue}` : "";
    const bcOffers = offers.filter(
      (o) =>
        (o.brand || "apple") === rule.brand &&
        o.country === rule.country &&
        offerMatchesFaceValue(o, rule.faceValue)
    );

    // 收集该规则需要追踪的站点集合
    const targetSites = new Set();
    if (rule.siteId !== "*") {
      targetSites.add(rule.siteId);
    } else {
      for (const o of bcOffers) targetSites.add(o.siteId);
      // 保留历史上曾出现过、本次可能因上游缺货下架的站点（按规格严格隔离）
      const prefix = `${rule.brand}|${rule.country}|`;
      for (const k of Object.keys(prevItems)) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (fvSuffix === "") {
          if (!rest.includes("|")) targetSites.add(rest);
        } else if (rest.endsWith(fvSuffix)) {
          const sId = rest.slice(0, -fvSuffix.length);
          if (sId && !sId.includes("|")) targetSites.add(sId);
        }
      }
    }

    let anyInStockNow = false;
    for (const siteId of targetSites) {
      const itemKey = `${rule.brand}|${rule.country}|${siteId}${fvSuffix}`;
      const prev = prevItems[itemKey] || null;
      const siteInfo = sitesMeta[siteId];
      const isReliable = !siteInfo || RELIABLE_SITE_STATUSES.has(siteInfo.status);

      const siteOffers = bcOffers.filter((o) => o.siteId === siteId);
      const inStockOffers = siteOffers.filter((o) => o.inStock);
      const curInStock = inStockOffers.length > 0;
      if (curInStock) anyInStockNow = true;

      // 若该站点本次采集失败或使用旧缓存兜底，保持原状态不变，防止误报
      if (!isReliable) {
        if (prev) nextItems[itemKey] = prev;
        continue;
      }

      const wasOutOfStock = prev ? prev.inStock === false : false;
      const wholeTargetWasOut = Boolean(prevRule?.initialized && prevRule.hadAnyStock === false);
      const inCooldown =
        prev?.lastNotifiedAt && nowMs - new Date(prev.lastNotifiedAt).getTime() < cooldownMs;

      let notifiedAt = prev?.lastNotifiedAt || null;

      if (curInStock && (wasOutOfStock || (!prev && wholeTargetWasOut)) && !inCooldown) {
        if (!seenEventKey.has(itemKey)) {
          seenEventKey.add(itemKey);
          const bMeta = BRAND_MAP.get(rule.brand) || { name: rule.brand, icon: "🎁" };
          const cMeta = latestData?.countries?.[rule.country] || COUNTRY_META[rule.country] || {
            name: rule.country,
            flag: "🏳️",
          };
          triggeredEvents.push({
            itemKey,
            brand: rule.brand,
            brandName: bMeta.name,
            brandIcon: bMeta.icon,
            country: rule.country,
            countryName: cMeta.name || rule.country,
            countryFlag: cMeta.flag || "🏳️",
            faceValue: rule.faceValue,
            siteId,
            siteName: siteInfo?.name || inStockOffers[0]?.siteName || siteId,
            summary: summarizeOffers(inStockOffers, cnyRate, rule.faceValue),
          });
        }
        notifiedAt = nowIso;
      }

      nextItems[itemKey] = {
        inStock: curInStock,
        inStockCount: inStockOffers.length,
        lastCheckedAt: nowIso,
        lastOutOfStockAt: curInStock ? prev?.lastOutOfStockAt || null : nowIso,
        lastNotifiedAt: notifiedAt,
      };
    }

    nextRuleStates[ruleKey] = {
      initialized: true,
      hadAnyStock: anyInStockNow,
      lastCheckedAt: nowIso,
    };
  }

  let sendResult = { sent: false };
  if (triggeredEvents.length > 0) {
    console.log(`\n🔔 检测到 ${triggeredEvents.length} 项恢复供货，正在发送提醒邮件...`);
    try {
      const email = buildRestockEmail(triggeredEvents, nowIso, cnyRate);
      sendResult = await sendAlertEmail(email);
      if (sendResult.sent) {
        console.log(`   ✅ 补货提醒邮件发送成功 (${sendResult.via}) -> ${sendResult.to.join(", ")}`);
      } else {
        for (const e of triggeredEvents) {
          if (nextItems[e.itemKey]) {
            nextItems[e.itemKey].lastNotifiedAt = prevItems[e.itemKey]?.lastNotifiedAt || null;
          }
        }
      }
    } catch (err) {
      // 发信失败不中断主采集流程，同时清除本次 lastNotifiedAt 以便下轮重试
      console.warn(`   ❌ 补货提醒邮件发送失败: ${err.message}`);
      for (const e of triggeredEvents) {
        if (nextItems[e.itemKey]) {
          nextItems[e.itemKey].lastNotifiedAt = prevItems[e.itemKey]?.lastNotifiedAt || null;
          nextItems[e.itemKey].inStock = false;
        }
      }
    }
  } else {
    console.log(`🔔 补货提醒检查完成：共监控 ${rules.length} 条规则，暂无新恢复供货项。`);
  }

  await fs.writeFile(
    ALERTS_STATE_PATH,
    JSON.stringify({ updatedAt: nowIso, items: nextItems, ruleStates: nextRuleStates }, null, 2) + "\n",
    "utf8"
  );

  return {
    checked: rules.length,
    triggered: triggeredEvents.length,
    sent: Boolean(sendResult.sent),
  };
}

// 命令行支持：node scripts/alerts.mjs --test 发送测试邮件；无参数时按当前 latest.json 执行一次检测
async function main() {
  await loadEnv();
  const args = process.argv.slice(2);
  if (args.includes("--test")) {
    const bjTime = formatBeijingTime();
    const res = await sendAlertEmail({
      subject: "[测试邮件] 礼品卡缺货补货邮件提醒已连通",
      text: `这是一封来自「礼品卡全球实时比价监控」的测试邮件。\n发送时间：${bjTime}\n当您订阅的系列/国家上游缺货后恢复供货时，系统将第一时间向此邮箱发送通知。\n看板地址：${DASHBOARD_URL}`,
      html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;padding:16px;color:#111827;">
        <h3 style="margin:0 0 8px;color:#0071e3;">🔔 礼品卡补货提醒测试邮件</h3>
        <p style="margin:6px 0;font-size:14px;">恭喜！邮件通道已成功连通。</p>
        <p style="margin:6px 0;font-size:13px;color:#6b7280;">发送时间：${escapeHtml(bjTime)}</p>
        <p style="margin:12px 0 0;"><a href="${DASHBOARD_URL}" style="color:#0071e3;">打开实时比价看板 ↗</a></p>
      </div>`,
    });
    if (res.sent) {
      console.log(`✅ 测试邮件发送成功 (${res.via}) -> ${res.to.join(", ")}`);
    } else {
      console.error(`❌ 未能发送测试邮件（原因：${res.reason}），请检查 .env 中的 ALERT_EMAIL_TO、SMTP_USER、SMTP_PASS 配置。`);
      process.exit(1);
    }
    return;
  }

  const latest = await readJsonSafe(path.join(DATA_DIR, "latest.json"), null);
  if (!latest) {
    console.error("未找到 docs/data/latest.json，请先运行 npm run collect");
    process.exit(1);
  }
  await checkAndNotifyRestock(latest);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("补货提醒运行出错:", err);
    process.exit(1);
  });
}
