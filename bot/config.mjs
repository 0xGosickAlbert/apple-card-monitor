import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../scripts/utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const s = String(val).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function parseNumber(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function parseList(val) {
  if (!val) return [];
  return String(val)
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCommaList(val) {
  if (!val) return [];
  return String(val)
    .split(/[,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveDefaultDbPath() {
  if (fs.existsSync("/data") && fs.statSync("/data").isDirectory()) {
    return "/data/inventory.db";
  }
  return path.join(REPO_ROOT, "bot-data", "inventory.db");
}

function buildDefaultWsUrl(httpBase, key) {
  if (!httpBase) return "";
  const clean = httpBase.replace(/\/+$/, "");
  const wsBase = clean.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  const suffix = key ? `?key=${encodeURIComponent(key)}` : "";
  return `${wsBase}/ws/GetSyncMsg${suffix}`;
}

export async function loadBotConfig(overrides = {}) {
  await loadEnv();

  const env = { ...process.env, ...overrides };
  const wechatPadUrl = (env.WECHAT_PAD_URL || "").trim().replace(/\/+$/, "");
  const wechatPadKey = (env.WECHAT_PAD_KEY || "").trim();
  const rawMode = (env.WECHAT_MODE || (wechatPadUrl && wechatPadKey ? "ws" : "off"))
    .trim()
    .toLowerCase();

  return {
    port: parseNumber(env.BOT_PORT, 3457),
    host: (env.BOT_HOST || "0.0.0.0").trim(),
    dbPath: (env.BOT_DB_PATH || resolveDefaultDbPath()).trim(),
    monitorDataPath: (
      env.MONITOR_DATA_PATH || path.join(REPO_ROOT, "docs", "data", "latest.json")
    ).trim(),
    defaultMarginFactor: parseNumber(env.BOT_DEFAULT_MARGIN, 1.17),
    platformFeeRate: parseNumber(env.BOT_PLATFORM_FEE_RATE, 0.016),
    allowedGroups: parseCommaList(env.BOT_ALLOWED_GROUPS),
    allowPrivate: parseBool(env.BOT_ALLOW_PRIVATE, true),
    requireAtInGroup: parseBool(env.BOT_REQUIRE_AT_IN_GROUP, true),
    defaultBrand: (env.BOT_DEFAULT_BRAND || "apple").trim().toLowerCase(),
    consoleToken: (env.BOT_CONSOLE_TOKEN || "").trim(),
    minSendIntervalMs: Math.max(300, parseNumber(env.BOT_MIN_SEND_INTERVAL_MS, 1200)),
    ignoreOlderThanSec: Math.max(10, parseNumber(env.BOT_IGNORE_OLDER_SEC, 90)),
    bitrefill: {
      apiKey: (env.BITREFILL_API_KEY || "").trim(),
      apiId: (env.BITREFILL_API_ID || "").trim(),
      apiSecret: (env.BITREFILL_API_SECRET || "").trim(),
      apiKey2: (env.BITREFILL_API_KEY_2 || "").trim(),
      apiId2: (env.BITREFILL_API_ID_2 || "").trim(),
      apiSecret2: (env.BITREFILL_API_SECRET_2 || "").trim(),
      apiBase: (env.BITREFILL_API_BASE || "https://api.bitrefill.com/v2").trim(),
      proxy: (env.BITREFILL_PROXY || "").trim(),
      proxy2: (env.BITREFILL_PROXY_2 || "").trim(),
      buyAdmins:
        env.BITREFILL_BUY_ADMINS !== undefined
          ? parseCommaList(env.BITREFILL_BUY_ADMINS)
          : ["Guldan-Warlock"],
      buyAllowedGroups:
        env.BITREFILL_BUY_ALLOWED_GROUPS !== undefined
          ? parseCommaList(env.BITREFILL_BUY_ALLOWED_GROUPS)
          : ["Card库存管理"],
      buyGroupOnly: parseBool(env.BITREFILL_BUY_GROUP_ONLY, true),
      maxQty: Math.max(1, Math.min(20, Math.floor(parseNumber(env.BITREFILL_MAX_QTY, 5)))),
      maxAmountUsd: Math.max(1, parseNumber(env.BITREFILL_MAX_AMOUNT_USD, 200)),
      dailyLimit: Math.max(1, Math.min(500, Math.floor(parseNumber(env.BITREFILL_DAILY_LIMIT, 25)))),
      dailyLimit2: Math.max(1, Math.min(500, Math.floor(parseNumber(env.BITREFILL_DAILY_LIMIT_2, 15)))),
      ukDailyLimit: Math.max(1, Math.min(100, Math.floor(parseNumber(env.BITREFILL_UK_DAILY_LIMIT, 5)))),
      confirmTtlSec: Math.max(30, Math.min(600, Math.floor(parseNumber(env.BITREFILL_CONFIRM_TTL_SEC, 180)))),
      pollAttempts: Math.max(3, Math.min(30, Math.floor(parseNumber(env.BITREFILL_POLL_ATTEMPTS, 15)))),
      pollIntervalMs: Math.max(500, Math.min(5000, Math.floor(parseNumber(env.BITREFILL_POLL_INTERVAL_MS, 1800)))),
    },
    monitor: {
      enabled: parseBool(env.BARK_ENABLED, true),
      barkUrl: (env.BARK_URL || env.BARK_KEY || "").trim(),
      heartbeatTimeoutSec: Math.max(30, Math.min(600, parseNumber(env.MONITOR_HEARTBEAT_TIMEOUT_SEC, 75))),
      cooldownSec: Math.max(60, Math.min(86400, parseNumber(env.MONITOR_COOLDOWN_SEC, 900))),
      memoryWarnMb: Math.max(100, Math.min(4096, parseNumber(env.MONITOR_MEMORY_WARN_MB, 350))),
      group: (env.BARK_GROUP || "微信机器人").trim(),
      notifyManualRestart: parseBool(env.MONITOR_NOTIFY_MANUAL_RESTART, true),
      preventSleep: parseBool(env.MONITOR_PREVENT_SLEEP, true),
    },
    wechat: {
      mode: ["ws", "webhook", "both", "off"].includes(rawMode) ? rawMode : "off",
      padUrl: wechatPadUrl,
      wsUrl: (env.WECHAT_PAD_WS_URL || buildDefaultWsUrl(wechatPadUrl, wechatPadKey)).trim(),
      key: wechatPadKey,
      adminKey: (env.WECHAT_ADMIN_KEY || "").trim(),
      sendPath: (env.WECHAT_SEND_PATH || "/message/SendTextMessage").trim(),
      sendFormat: (env.WECHAT_SEND_FORMAT || "msg_item").trim().toLowerCase(),
      botWxid: (env.WECHAT_BOT_WXID || "").trim(),
      botName: (env.WECHAT_BOT_NAME || "").trim(),
      heartbeatMs: Math.max(10000, parseNumber(env.WECHAT_HEARTBEAT_MS, 30000)),
    },
  };
}
