function unwrapStr(v) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    if (typeof v.str === "string") return v.str;
    if (typeof v.string === "string") return v.string;
    if (typeof v.String === "string") return v.String;
  }
  return "";
}

function splitLongText(text, maxLen = 3500) {
  const s = String(text || "");
  if (s.length <= maxLen) return [s];
  const chunks = [];
  let cur = "";
  for (const line of s.split("\n")) {
    if ((cur + "\n" + line).length > maxLen && cur) {
      chunks.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/**
 * 兼容 WeChatPadPro 各发行版的消息报文解包（同时支持 PascalCase 与 snake_case）
 */
export function parseWeChatPayload(payload, knownBotWxid = "") {
  if (!payload || typeof payload !== "object") return [];

  const topWxid = String(payload.Wxid || payload.wxid || knownBotWxid || "").trim();
  const rawItems = [];

  if (Array.isArray(payload)) {
    rawItems.push(...payload);
  } else if (Array.isArray(payload.Data?.AddMsgs)) {
    rawItems.push(...payload.Data.AddMsgs);
  } else if (Array.isArray(payload.data?.add_msgs)) {
    rawItems.push(...payload.data.add_msgs);
  } else if (payload.Data && typeof payload.Data === "object") {
    // 若存在 TypeName 且不是 AddMsg，则忽略系统心跳/状态类通知
    if (payload.TypeName && payload.TypeName !== "AddMsg") return [];
    rawItems.push(payload.Data);
  } else if (payload.data && typeof payload.data === "object") {
    rawItems.push(payload.data);
  } else {
    rawItems.push(payload);
  }

  const parsed = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const msgType = Number(item.MsgType ?? item.msg_type ?? 0);
    if (msgType !== 1) continue; // 仅处理纯文本消息

    const msgId = String(
      item.NewMsgId ?? item.new_msg_id ?? item.MsgId ?? item.msg_id ?? ""
    ).trim();
    const createTime = Number(item.CreateTime ?? item.create_time ?? 0);
    const fromUser = unwrapStr(item.FromUserName ?? item.from_user_name).trim();
    const toUser = unwrapStr(item.ToUserName ?? item.to_user_name).trim();
    const rawContent = unwrapStr(item.Content ?? item.content);

    if (!fromUser || !rawContent) continue;

    // 过滤公众号、微信团队、系统通知等非正常会话
    if (fromUser.startsWith("gh_") || ["weixin", "newsapp", "fmessage", "qmessage"].includes(fromUser)) {
      continue;
    }

    const isGroup = fromUser.endsWith("@chatroom") || toUser.endsWith("@chatroom");
    const chatId = isGroup
      ? fromUser.endsWith("@chatroom")
        ? fromUser
        : toUser
      : fromUser === topWxid
        ? toUser
        : fromUser;

    let senderId = fromUser;
    let text = rawContent;

    if (isGroup) {
      // 群聊文本消息格式通常为 "wxid_sender:\n正文内容"
      const idx = rawContent.indexOf(":\n");
      if (idx > 0 && idx < 64 && !rawContent.slice(0, idx).includes(" ")) {
        senderId = rawContent.slice(0, idx).trim();
        text = rawContent.slice(idx + 2);
      }
    }

    const isSelf = Boolean(topWxid && (senderId === topWxid || (!isGroup && fromUser === topWxid)));
    if (isSelf) continue;

    parsed.push({
      msgId,
      createTime,
      botWxid: topWxid,
      isGroup,
      chatId,
      senderId,
      text: text.trim(),
    });
  }

  return parsed;
}

export class WeChatPadAdapter {
  constructor({ config, onMessage }) {
    this.config = config;
    this.onMessage = onMessage;
    this.botWxid = config.wechat.botWxid || "";
    this.startedAtSec = Math.floor(Date.now() / 1000);

    this.ws = null;
    this.wsState = "idle"; // idle | connecting | connected | reconnecting | stopped
    this.lastError = "";
    this.lastConnectedAt = null;
    this.lastMessageAt = null;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._reconnectDelayMs = 2000;
    this._stopped = false;

    // 防重复处理 LRU 集合
    this._seenMsgIds = new Set();
    // 记录最近活跃会话（方便用户在内网控制台复制群 ID）
    this.recentChats = new Map();

    // 串行限频发送队列
    this._sendChain = Promise.resolve();
    this._lastSentAt = 0;
  }

  getStatus() {
    return {
      mode: this.config.wechat.mode,
      wsState: this.wsState,
      wsUrlMasked: this.config.wechat.wsUrl
        ? this.config.wechat.wsUrl.replace(/([?&]key=)[^&]+/i, "$1***")
        : "",
      padUrl: this.config.wechat.padUrl,
      botWxid: this.botWxid || "(待自动识别)",
      allowedGroups: this.config.allowedGroups,
      allowPrivate: this.config.allowPrivate,
      requireAtInGroup: this.config.requireAtInGroup,
      lastConnectedAt: this.lastConnectedAt,
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
      recentChats: [...this.recentChats.values()].slice(0, 15),
    };
  }

  start() {
    this._stopped = false;
    const mode = this.config.wechat.mode;
    if (mode === "off") {
      this.wsState = "off";
      console.log("ℹ️ [WeChat] 当前为纯控制台模式 (WECHAT_MODE=off)，不连接 WeChatPadPro。");
      return;
    }
    if (mode === "ws" || mode === "both") {
      if (!this.config.wechat.wsUrl || !this.config.wechat.key) {
        this.wsState = "unconfigured";
        this.lastError = "未配置 WECHAT_PAD_URL 或 WECHAT_PAD_KEY";
        console.warn("⚠️ [WeChat] 缺少 WECHAT_PAD_URL / WECHAT_PAD_KEY，请配置后再重启。");
        return;
      }
      this._connectWs();
    } else {
      this.wsState = "webhook_only";
      console.log("ℹ️ [WeChat] 已启用 Webhook 接收模式，等待 POST /webhook/wechat 推送。");
    }
  }

  stop() {
    this._stopped = true;
    this.wsState = "stopped";
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  _connectWs() {
    if (this._stopped) return;
    if (typeof WebSocket === "undefined") {
      this.wsState = "error";
      this.lastError = "当前 Node 版本不支持原生 WebSocket，请使用 Node 22+";
      console.error("❌ [WeChat]", this.lastError);
      return;
    }

    this.wsState = "connecting";
    const url = this.config.wechat.wsUrl;
    const safeUrl = url.replace(/([?&]key=)[^&]+/i, "$1***");
    console.log(`🔌 [WeChat] 正在连接 WeChatPadPro WebSocket: ${safeUrl}`);

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener("open", () => {
        this.wsState = "connected";
        this.lastError = "";
        this.lastConnectedAt = new Date().toISOString();
        this._reconnectDelayMs = 2000;
        console.log("✅ [WeChat] WeChatPadPro WebSocket 已连接");

        if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send("ping");
            } catch {
              // ignore
            }
          }
        }, this.config.wechat.heartbeatMs);
      });

      ws.addEventListener("message", async (event) => {
        const raw = typeof event.data === "string" ? event.data : String(event.data || "");
        if (!raw || raw === "pong" || raw === "ping") return;
        try {
          const payload = JSON.parse(raw);
          await this.handleIncomingPayload(payload);
        } catch (err) {
          console.warn("⚠️ [WeChat] 解析 WS 消息异常:", err.message);
        }
      });

      ws.addEventListener("error", (err) => {
        this.lastError = err?.message || "WebSocket 连接错误";
        console.warn("⚠️ [WeChat] WebSocket 错误:", this.lastError);
      });

      ws.addEventListener("close", (ev) => {
        if (this._heartbeatTimer) {
          clearInterval(this._heartbeatTimer);
          this._heartbeatTimer = null;
        }
        if (this._stopped) return;
        this.wsState = "reconnecting";
        this.lastError = `连接断开 (code=${ev.code || 0})`;
        console.warn(
          `🔄 [WeChat] WebSocket 已断开 (code=${ev.code})，${Math.round(this._reconnectDelayMs / 1000)}s 后重连...`
        );
        this._reconnectTimer = setTimeout(() => this._connectWs(), this._reconnectDelayMs);
        this._reconnectDelayMs = Math.min(30000, Math.round(this._reconnectDelayMs * 1.8));
      });
    } catch (err) {
      this.wsState = "reconnecting";
      this.lastError = err.message;
      this._reconnectTimer = setTimeout(() => this._connectWs(), this._reconnectDelayMs);
      this._reconnectDelayMs = Math.min(30000, Math.round(this._reconnectDelayMs * 1.8));
    }
  }

  /**
   * 统一处理来自 WebSocket 或 Webhook 的原始报文
   */
  async handleIncomingPayload(payload) {
    const messages = parseWeChatPayload(payload, this.botWxid);
    if (!messages.length) return { handled: 0 };

    let handled = 0;
    const nowSec = Math.floor(Date.now() / 1000);

    for (const msg of messages) {
      if (msg.botWxid && !this.botWxid) {
        this.botWxid = msg.botWxid;
      }

      // 消息 ID 去重
      if (msg.msgId) {
        if (this._seenMsgIds.has(msg.msgId)) continue;
        this._seenMsgIds.add(msg.msgId);
        if (this._seenMsgIds.size > 2000) {
          const first = this._seenMsgIds.values().next().value;
          this._seenMsgIds.delete(first);
        }
      }

      // 忽略服务启动前积压的历史离线消息，防止重启重复出卡
      if (msg.createTime > 0) {
        const isTooOld = nowSec - msg.createTime > this.config.ignoreOlderThanSec;
        const isBeforeBoot = msg.createTime < this.startedAtSec - 15;
        if (isTooOld || isBeforeBoot) {
          continue;
        }
      }

      this.lastMessageAt = new Date().toISOString();
      this.recentChats.set(msg.chatId, {
        chatId: msg.chatId,
        isGroup: msg.isGroup,
        lastSender: msg.senderId,
        preview: msg.text.slice(0, 40),
        lastAt: this.lastMessageAt,
      });

      let replyText = null;
      try {
        replyText = await this.onMessage(msg);
      } catch (err) {
        console.error("❌ [Bot] 处理消息出错:", err);
        replyText = `⚠️ 处理指令时发生内部错误：${err.message}`;
      }

      if (replyText) {
        handled++;
        await this.enqueueSendText(msg.chatId, replyText);
      }
    }
    return { handled };
  }

  /**
   * 带限频保护的串行发送队列
   */
  enqueueSendText(toUserName, content, atList = []) {
    const chunks = splitLongText(content, 3500);
    this._sendChain = this._sendChain
      .then(async () => {
        for (const chunk of chunks) {
          const wait = this.config.minSendIntervalMs - (Date.now() - this._lastSentAt);
          if (wait > 0) {
            await new Promise((r) => setTimeout(r, wait));
          }
          await this._sendTextOnce(toUserName, chunk, atList);
          this._lastSentAt = Date.now();
        }
      })
      .catch((err) => {
        console.error(`❌ [WeChat] 发送消息失败 (${toUserName}):`, err.message);
        this.lastError = `发信失败: ${err.message}`;
      });
    return this._sendChain;
  }

  async _sendTextOnce(toUserName, textContent, atList = []) {
    const { padUrl, key, sendPath, sendFormat } = this.config.wechat;
    if (!padUrl || !key) {
      throw new Error("未配置 WECHAT_PAD_URL 或 WECHAT_PAD_KEY");
    }

    const cleanPath = sendPath.startsWith("/") ? sendPath : `/${sendPath}`;
    const url = `${padUrl}${cleanPath}?key=${encodeURIComponent(key)}`;

    let body;
    if (sendFormat === "flat") {
      body = { ToUserName: toUserName, Content: textContent };
    } else if (sendFormat === "camel") {
      body = { toUserName, content: textContent };
    } else {
      // 标准 WeChatPadPro MsgItem 格式
      body = {
        MsgItem: [
          {
            ToUserName: toUserName,
            MsgType: 1,
            TextContent: textContent,
            AtWxIDList: atList.length ? atList : [""],
          },
        ],
      };
    }

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    const respText = await res.text().catch(() => "");
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${respText.slice(0, 200)}`);
    }
    return respText;
  }
}
