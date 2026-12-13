import { getShanghaiTimeParts } from "./db.mjs";

const DEFAULT_BARK_ORIGIN = "https://api.day.app";

/**
 * 解析并规范化 Bark 推送地址：
 * - 支持完整 URL: https://api.day.app/YourKey 或自建 https://bark.xxx.com/YourKey
 * - 支持直接填写 Device Key: YourKey（自动补全官方 https://api.day.app）
 */
export function parseBarkUrl(rawInput) {
  const raw = String(rawInput || "").trim().replace(/\/+$/, "");
  if (!raw) return null;

  if (!/^https?:\/\//i.test(raw)) {
    const key = raw.replace(/^\/+/, "");
    if (!key) return null;
    return {
      normalizedUrl: `${DEFAULT_BARK_ORIGIN}/${key}`,
      pushEndpoint: `${DEFAULT_BARK_ORIGIN}/push`,
      fallbackEndpoint: `${DEFAULT_BARK_ORIGIN}/${encodeURIComponent(key)}`,
      deviceKey: key,
    };
  }

  try {
    const u = new URL(raw);
    const segs = u.pathname.split("/").filter(Boolean);
    if (!segs.length) return null;
    const deviceKey = decodeURIComponent(segs[segs.length - 1]);
    const prefix = segs.length > 1 ? `/${segs.slice(0, -1).join("/")}` : "";
    return {
      normalizedUrl: `${u.origin}${prefix}/${encodeURIComponent(deviceKey)}`,
      pushEndpoint: `${u.origin}${prefix}/push`,
      fallbackEndpoint: `${u.origin}${prefix}/${encodeURIComponent(deviceKey)}`,
      deviceKey,
    };
  } catch {
    return null;
  }
}

export function maskBarkUrl(rawInput) {
  const parsed = parseBarkUrl(rawInput);
  if (!parsed) return "";
  const k = parsed.deviceKey;
  const maskedKey = k.length <= 6 ? "***" : `${k.slice(0, 3)}****${k.slice(-3)}`;
  return parsed.normalizedUrl.replace(encodeURIComponent(k), maskedKey).replace(k, maskedKey);
}

function formatDurationZh(ms) {
  const sec = Math.max(1, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min} 分 ${remSec} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`;
}

export class BarkMonitor {
  constructor({ db, config, fetchImpl = null, nowFn = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this._fetch = fetchImpl || ((url, opts) => fetch(url, opts));
    this._now = nowFn;

    this._timer = null;
    this._startedAtMs = this._now();
    this._cleanShutdown = false;

    // 各故障独立状态：key -> { sinceMs, lastSentMs, title, summary, count }
    this.activeAlerts = new Map();
    // 最近推送记录（供后台展示，最多保留 20 条）
    this.recentNotifications = [];
    // 最新收到的 Win10 健康快照
    this.lastBridgeHealth = {
      everOnline: false,
      lastHeartbeatMs: 0,
      screenLocked: false,
      wechatAlive: true,
      wechatWindowOk: true,
      sendFailStreak: 0,
      lastSendError: "",
      preventSleep: true,
      hostName: "",
      botName: "",
    };

    // 如果数据库中记录过曾经连上 Win10 桥接，则容器重启后即使 Win10 已经挂了也能检测出掉线
    if (this.db) {
      const prevSeen = Number(this.db.getSetting("monitor_last_bridge_seen_ms", "0") || 0);
      if (prevSeen > 0) {
        this.lastBridgeHealth.everOnline = true;
      }
    }
  }

  getSettings() {
    const m = this.config.monitor || {};
    return {
      enabled: m.enabled !== false,
      barkUrl: String(m.barkUrl || "").trim(),
      heartbeatTimeoutSec: Math.max(30, Math.min(600, Number(m.heartbeatTimeoutSec) || 75)),
      cooldownSec: Math.max(60, Math.min(86400, Number(m.cooldownSec) || 900)),
      memoryWarnMb: Math.max(100, Math.min(4096, Number(m.memoryWarnMb) || 350)),
      group: String(m.group || "微信机器人").trim() || "微信机器人",
      notifyManualRestart: m.notifyManualRestart !== false,
      preventSleep: m.preventSleep !== false,
    };
  }

  isConfigured() {
    const s = this.getSettings();
    return Boolean(s.enabled && parseBarkUrl(s.barkUrl));
  }

  async sendBark({ title, body, level = "timeSensitive", sound = "", group = "" }) {
    const s = this.getSettings();
    const parsed = parseBarkUrl(s.barkUrl);
    if (!parsed) {
      return { ok: false, error: "未配置有效的 Bark 推送地址" };
    }

    const payload = {
      device_key: parsed.deviceKey,
      title: String(title || "微信机器人通知"),
      body: String(body || ""),
      group: group || s.group,
      level: level || "active",
      isArchive: 1,
    };
    if (sound) payload.sound = sound;

    const recordPush = (ok, errMsg = "") => {
      this.recentNotifications.unshift({
        time: getShanghaiTimeParts(new Date(this._now())).dateTime,
        title: payload.title,
        body: payload.body,
        level: payload.level,
        ok,
        error: errMsg,
      });
      if (this.recentNotifications.length > 20) {
        this.recentNotifications.length = 20;
      }
    };

    try {
      let resp = await this._fetch(parsed.pushEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });

      // 兼容不支持 /push 的旧版或自定义 Bark 网关，回退 POST /<key>
      if (resp.status === 404 && parsed.fallbackEndpoint !== parsed.pushEndpoint) {
        const fbPayload = { ...payload };
        delete fbPayload.device_key;
        resp = await this._fetch(parsed.fallbackEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(fbPayload),
          signal: AbortSignal.timeout(10000),
        });
      }

      const text = await resp.text().catch(() => "");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      const ok = resp.ok && (!json || json.code === undefined || Number(json.code) === 200);
      if (!ok) {
        const errMsg = json?.message || `HTTP ${resp.status}`;
        recordPush(false, errMsg);
        return { ok: false, error: errMsg };
      }
      recordPush(true);
      return { ok: true };
    } catch (err) {
      recordPush(false, err.message);
      return { ok: false, error: err.message };
    }
  }

  /**
   * 容器启动时检查上次退出标志：
   * - 上次状态仍为 running -> 判定为意外崩溃 / OOM 强杀重启 -> 发紧急通知 (timeSensitive)
   * - 上次状态为 stopped -> 判定为手动优雅重启 -> 发普通静默通知 (passive)
   */
  async handleStartup() {
    this._startedAtMs = this._now();
    this._cleanShutdown = false;

    let prev = null;
    if (this.db) {
      try {
        const raw = this.db.getSetting("bot_lifecycle", "");
        if (raw) prev = JSON.parse(raw);
      } catch {
        prev = null;
      }
      this.db.setSetting(
        "bot_lifecycle",
        JSON.stringify({
          status: "running",
          startedAt: new Date(this._startedAtMs).toISOString(),
          pid: process.pid,
        })
      );
    }

    if (!prev || !this.isConfigured()) {
      return { notified: false, reason: !prev ? "first_boot" : "not_configured" };
    }

    const nowText = getShanghaiTimeParts(new Date(this._startedAtMs)).dateTime;
    const rssMb = Math.round((process.memoryUsage().rss || 0) / 1024 / 1024);

    if (prev.status === "running") {
      const prevStart = prev.startedAt
        ? getShanghaiTimeParts(new Date(prev.startedAt)).dateTime
        : "未知";
      const res = await this.sendBark({
        title: "🚨 微信机器人容器异常重启",
        body: [
          "检测到容器未正常退出即重新启动（疑似 OOM 内存溢出或崩溃重启）。",
          `当前时间: ${nowText}`,
          `上次启动: ${prevStart}`,
          `当前内存: ${rssMb} MB`,
          "请检查 Win10 桥接是否已自动恢复在线。",
        ].join("\n"),
        level: "timeSensitive",
        sound: "alarm",
      });
      return { notified: res.ok, type: "unexpected_restart", ...res };
    }

    const s = this.getSettings();
    if (prev.status === "stopped" && s.notifyManualRestart) {
      const res = await this.sendBark({
        title: "ℹ️ 微信机器人已重启上线",
        body: `容器已于 ${nowText} 完成手动重启并恢复运行（当前内存 ${rssMb} MB）。`,
        level: "passive",
      });
      return { notified: res.ok, type: "manual_restart", ...res };
    }

    return { notified: false, reason: "skipped" };
  }

  /**
   * 收到 SIGINT / SIGTERM 优雅停机时写入正常退出标志
   */
  markCleanShutdown() {
    this._cleanShutdown = true;
    if (this.db) {
      try {
        this.db.setSetting(
          "bot_lifecycle",
          JSON.stringify({
            status: "stopped",
            startedAt: new Date(this._startedAtMs).toISOString(),
            stoppedAt: new Date(this._now()).toISOString(),
            pid: process.pid,
          })
        );
      } catch {
        // ignore if db already closed
      }
    }
  }

  async _triggerAlert(key, { title, body, summary, level = "timeSensitive", sound = "alarm" }) {
    const now = this._now();
    const s = this.getSettings();
    const existing = this.activeAlerts.get(key);
    const cooldownMs = s.cooldownSec * 1000;

    if (!existing) {
      this.activeAlerts.set(key, {
        key,
        sinceMs: now,
        lastSentMs: 0,
        title,
        summary: summary || title,
        count: 0,
      });
    }

    const state = this.activeAlerts.get(key);
    state.title = title;
    state.summary = summary || title;

    if (!this.isConfigured()) {
      return { sent: false, reason: "not_configured" };
    }
    if (state.lastSentMs > 0 && now - state.lastSentMs < cooldownMs) {
      return { sent: false, reason: "cooldown" };
    }

    const suffix =
      state.count > 0 ? `\n持续时长: ${formatDurationZh(now - state.sinceMs)}（仍未恢复）` : "";
    const res = await this.sendBark({
      title,
      body: `${body}${suffix}`,
      level,
      sound,
    });
    if (res.ok) {
      state.lastSentMs = now;
      state.count += 1;
    }
    return { sent: res.ok, ...res };
  }

  async _resolveAlert(key, { title, body }) {
    const existing = this.activeAlerts.get(key);
    if (!existing) return { resolved: false };
    this.activeAlerts.delete(key);

    if (!this.isConfigured() || existing.count === 0) {
      return { resolved: true, notified: false };
    }

    const dur = formatDurationZh(this._now() - existing.sinceMs);
    const res = await this.sendBark({
      title,
      body: `${body}\n中断时长: ${dur}`,
      level: "active",
    });
    return { resolved: true, notified: res.ok, ...res };
  }

  /**
   * 每次收到 Win10 心跳时调用：刷新健康状态并立即检测锁屏 / 微信存活 / 发信失败
   */
  async recordBridgeHeartbeat(payload = {}) {
    const now = this._now();
    const nowText = getShanghaiTimeParts(new Date(now)).dateTime;
    const h = this.lastBridgeHealth;

    h.everOnline = true;
    h.lastHeartbeatMs = now;
    if (payload.hostName) h.hostName = String(payload.hostName).trim();
    if (payload.botName) h.botName = String(payload.botName).trim();

    const health = payload.health && typeof payload.health === "object" ? payload.health : {};
    if (health.screenLocked !== undefined) h.screenLocked = Boolean(health.screenLocked);
    if (health.wechatAlive !== undefined) h.wechatAlive = Boolean(health.wechatAlive);
    if (health.wechatWindowOk !== undefined) h.wechatWindowOk = Boolean(health.wechatWindowOk);
    if (health.sendFailStreak !== undefined) h.sendFailStreak = Math.max(0, Number(health.sendFailStreak) || 0);
    if (health.lastSendError !== undefined) h.lastSendError = String(health.lastSendError || "").trim();
    if (health.preventSleep !== undefined) h.preventSleep = Boolean(health.preventSleep);

    if (this.db) {
      try {
        this.db.setSetting("monitor_last_bridge_seen_ms", String(now));
      } catch {
        // ignore
      }
    }

    // 1. 心跳恢复
    if (this.activeAlerts.has("bridge_offline")) {
      await this._resolveAlert("bridge_offline", {
        title: "✅ Win10 微信桥接已恢复在线",
        body: `小号: ${h.botName || "已连接"}\n主机: ${h.hostName || "Win10"}\n恢复时间: ${nowText}`,
      });
    }

    // 2. Win10 锁屏 / 桌面不可交互检测
    if (h.screenLocked) {
      await this._triggerAlert("screen_locked", {
        title: "🔒 Win10 虚拟机已锁屏/黑屏",
        summary: "Win10 锁屏导致无法自动发消息",
        body: [
          "检测到 Win10 桌面已锁屏或会话断开，PC 微信将无法自动发送群回复！",
          `主机: ${h.hostName || "Win10"} | 小号: ${h.botName || "-"}`,
          `检测时间: ${nowText}`,
          "请打开飞牛 VNC 解锁 Win10 桌面。",
        ].join("\n"),
      });
    } else if (this.activeAlerts.has("screen_locked")) {
      await this._resolveAlert("screen_locked", {
        title: "✅ Win10 桌面已解锁恢复",
        body: `主机 ${h.hostName || "Win10"} 桌面已恢复可交互状态（${nowText}）。`,
      });
    }

    // 3. PC 微信进程 / 窗口存活检测
    const wechatBad = !h.wechatAlive || !h.wechatWindowOk;
    if (wechatBad) {
      const reason = !h.wechatAlive
        ? "未检测到 PC 微信进程（Weixin.exe），微信可能已闪退或关闭"
        : "PC 微信主窗口不可见或已退回登录页，无法收发消息";
      await this._triggerAlert("wechat_down", {
        title: "🚨 Win10 PC 微信异常离线",
        summary: reason,
        body: [
          reason,
          `主机: ${h.hostName || "Win10"} | 小号: ${h.botName || "-"}`,
          `检测时间: ${nowText}`,
          "请登录飞牛 VNC 检查 PC 微信登录状态。",
        ].join("\n"),
      });
    } else if (this.activeAlerts.has("wechat_down")) {
      await this._resolveAlert("wechat_down", {
        title: "✅ Win10 PC 微信已恢复运行",
        body: `小号 ${h.botName || "-"} 微信进程与窗口均已恢复正常（${nowText}）。`,
      });
    }

    // 4. 连续发信失败检测
    if (h.sendFailStreak >= 2) {
      await this._triggerAlert("send_failed", {
        title: "⚠️ 微信机器人连续发信失败",
        summary: `连续 ${h.sendFailStreak} 次发信失败`,
        body: [
          `Win10 桥接已连续 ${h.sendFailStreak} 次回复失败，群消息可能无法正常发出。`,
          h.lastSendError ? `失败原因: ${h.lastSendError}` : null,
          `检测时间: ${nowText}`,
          "请通过飞牛 VNC 检查微信窗口是否被弹窗遮挡或掉线。",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } else if (this.activeAlerts.has("send_failed")) {
      await this._resolveAlert("send_failed", {
        title: "✅ 微信机器人发信已恢复正常",
        body: `群回复发送已恢复畅通（${nowText}）。`,
      });
    }
  }

  /**
   * 定时巡检（每 15 秒）：检测心跳超时与容器高内存预警
   */
  async checkTick({ rssBytes = null } = {}) {
    const now = this._now();
    const s = this.getSettings();
    const h = this.lastBridgeHealth;
    const nowText = getShanghaiTimeParts(new Date(now)).dateTime;

    // 1. 心跳超时判定
    if (h.everOnline) {
      const refMs = h.lastHeartbeatMs > 0 ? h.lastHeartbeatMs : this._startedAtMs;
      const elapsedSec = (now - refMs) / 1000;
      if (elapsedSec >= s.heartbeatTimeoutSec) {
        const lastText =
          h.lastHeartbeatMs > 0
            ? getShanghaiTimeParts(new Date(h.lastHeartbeatMs)).dateTime
            : "本次容器重启后尚未收到心跳";
        await this._triggerAlert("bridge_offline", {
          title: "🚨 Win10 微信机器人已掉线",
          summary: `心跳超时 ${Math.round(elapsedSec)} 秒`,
          body: [
            `已超过 ${Math.round(elapsedSec)} 秒未收到 Win10 桥接心跳（阈值 ${s.heartbeatTimeoutSec} 秒）。`,
            `可能原因: Win10 虚拟机断网/关机、桥接黑框闪退或 CMD 被暂停选中。`,
            `小号: ${h.botName || "-"} | 主机: ${h.hostName || "Win10"}`,
            `上次心跳: ${lastText}`,
            `告警时间: ${nowText}`,
          ].join("\n"),
        });
      }
    }

    // 2. 容器内存高占用预警（提前预警 OOM）
    const curRssMb = Math.round(((rssBytes !== null ? rssBytes : process.memoryUsage().rss) || 0) / 1024 / 1024);
    if (curRssMb >= s.memoryWarnMb) {
      await this._triggerAlert("high_memory", {
        title: "⚠️ 机器人容器内存偏高预警",
        summary: `内存 ${curRssMb} MB (阈值 ${s.memoryWarnMb} MB)`,
        body: [
          `card-monitor-bot 当前内存占用 ${curRssMb} MB，已超过预警线 ${s.memoryWarnMb} MB。`,
          `告警时间: ${nowText}`,
          "建议关注容器内存，防止触发 OOM 重启。",
        ].join("\n"),
        level: "timeSensitive",
      });
    } else if (this.activeAlerts.has("high_memory") && curRssMb < s.memoryWarnMb * 0.85) {
      await this._resolveAlert("high_memory", {
        title: "✅ 机器人容器内存已回落正常",
        body: `当前内存占用 ${curRssMb} MB（${nowText}）。`,
      });
    }
  }

  start(intervalMs = 15000) {
    this.stop();
    const ms = Math.max(5000, Number(intervalMs) || 15000);
    this._timer = setInterval(() => {
      this.checkTick().catch((err) => {
        console.warn("⚠️ Bark 监控巡检异常:", err.message);
      });
    }, ms);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  getStatusSnapshot() {
    const s = this.getSettings();
    const now = this._now();
    const h = this.lastBridgeHealth;
    const rssMb = Math.round((process.memoryUsage().rss || 0) / 1024 / 1024);
    const bridgeOnline = Boolean(
      h.lastHeartbeatMs > 0 && now - h.lastHeartbeatMs < s.heartbeatTimeoutSec * 1000
    );
    return {
      enabled: s.enabled,
      configured: this.isConfigured(),
      barkUrlMasked: maskBarkUrl(s.barkUrl),
      heartbeatTimeoutSec: s.heartbeatTimeoutSec,
      cooldownSec: s.cooldownSec,
      memoryWarnMb: s.memoryWarnMb,
      group: s.group,
      notifyManualRestart: s.notifyManualRestart,
      preventSleep: s.preventSleep,
      rssMb,
      uptimeSec: Math.max(0, Math.round((now - this._startedAtMs) / 1000)),
      bridgeHealth: {
        online: bridgeOnline,
        everOnline: h.everOnline,
        screenLocked: h.screenLocked,
        wechatAlive: h.wechatAlive,
        wechatWindowOk: h.wechatWindowOk,
        sendFailStreak: h.sendFailStreak,
        lastSendError: h.lastSendError,
        preventSleep: h.preventSleep,
        hostName: h.hostName,
        botName: h.botName,
      },
      activeAlerts: [...this.activeAlerts.values()].map((a) => ({
        key: a.key,
        title: a.title,
        summary: a.summary,
        since: new Date(a.sinceMs).toISOString(),
        durationText: formatDurationZh(now - a.sinceMs),
        count: a.count,
      })),
      recentNotifications: this.recentNotifications.slice(0, 10),
    };
  }
}
