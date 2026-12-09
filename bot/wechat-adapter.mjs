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
      hasDeviceKey: Boolean(this.config.wechat.key),
      deviceKeyMasked: this.config.wechat.key
        ? `${this.config.wechat.key.slice(0, 6)}...${this.config.wechat.key.slice(-4)}`
        : "",
      hasAdminKey: Boolean(this.config.wechat.adminKey),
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

  _buildWsUrl(key) {
    const clean = (this.config.wechat.padUrl || "").replace(/\/+$/, "");
    if (!clean || !key) return "";
    const wsBase = clean.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    return `${wsBase}/ws/GetSyncMsg?key=${encodeURIComponent(key)}`;
  }

  /**
   * 运行期热更新设备 Key 并立即建立 WebSocket 连接
   */
  updateKeyAndReconnect(newKey) {
    const key = String(newKey || "").trim();
    if (!key) return;
    this.config.wechat.key = key;
    this.config.wechat.wsUrl = this._buildWsUrl(key);
    if (this.config.wechat.mode === "off") {
      this.config.wechat.mode = "ws";
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._stopped = false;
    this._reconnectDelayMs = 2000;
    this._connectWs();
  }

  /**
   * 若尚未持有设备授权 Key，则自动用 ADMIN_KEY 调 WeChatPadPro 生成 365 天设备 Key
   */
  async ensureDeviceKey(forceNew = false) {
    if (!forceNew && this.config.wechat.key) {
      return { ok: true, key: this.config.wechat.key, created: false };
    }
    const { padUrl, adminKey } = this.config.wechat;
    if (!padUrl) return { ok: false, error: "未配置 WECHAT_PAD_URL" };
    if (!adminKey) return { ok: false, error: "未配置 WECHAT_ADMIN_KEY，无法自动生成设备 Key" };

    const extractKey = (obj) => {
      if (!obj || typeof obj !== "object") return "";
      const d = obj.Data ?? obj.data ?? obj;
      if (typeof d === "string" && d.length >= 6) return d.trim();
      if (Array.isArray(d) && typeof d[0] === "string") return d[0].trim();
      if (d && typeof d === "object") {
        for (const field of ["authKeys", "AuthKeys", "keys", "Keys"]) {
          if (Array.isArray(d[field]) && typeof d[field][0] === "string") return d[field][0].trim();
        }
        for (const field of ["key", "Key", "authKey", "AuthKey", "token", "Token"]) {
          if (typeof d[field] === "string" && d[field].length >= 6) return d[field].trim();
        }
      }
      return "";
    };

    const attempts = [
      {
        url: `${padUrl}/admin/GenAuthKey1?key=${encodeURIComponent(adminKey)}`,
        opts: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Count: 1, Days: 365 }),
        },
      },
      {
        url: `${padUrl}/admin/GenAuthKey2?key=${encodeURIComponent(adminKey)}`,
        opts: { method: "GET" },
      },
    ];

    let lastDetail = "";
    for (const req of attempts) {
      try {
        const res = await fetch(req.url, { ...req.opts, signal: AbortSignal.timeout(12000) });
        const text = await res.text();
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          lastDetail = `HTTP ${res.status}: ${text.slice(0, 160)}`;
          continue;
        }
        const genKey = extractKey(parsed);
        if (genKey) {
          this.config.wechat.key = genKey;
          this.config.wechat.wsUrl = this._buildWsUrl(genKey);
          return { ok: true, key: genKey, created: true, raw: parsed };
        }
        lastDetail = parsed?.Text || parsed?.message || text.slice(0, 200);
      } catch (err) {
        lastDetail = err.message;
      }
    }
    return { ok: false, error: `生成设备 Key 失败：${lastDetail}` };
  }

  /**
   * 调 WeChatPadPro 获取登录二维码（同时兼容 POST GetLoginQrCodeNew 与 ShowQrCode 透传）
   */
  async requestLoginQrCode(forceNewKey = false) {
    let keyRes = await this.ensureDeviceKey(forceNewKey);
    if (!keyRes.ok) return keyRes;
    const { padUrl } = this.config.wechat;

    const callQrApi = async (deviceKey) => {
      const res = await fetch(
        `${padUrl}/login/GetLoginQrCodeNew?key=${encodeURIComponent(deviceKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ Check: false, Proxy: "" }),
          signal: AbortSignal.timeout(15000),
        }
      );
      const text = await res.text();
      let parsed = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text.slice(0, 300) };
      }
      return { res, parsed, text };
    };

    try {
      let deviceKey = keyRes.key;
      let { res, parsed } = await callQrApi(deviceKey);

      // 若旧设备 Key 已失效/过期且具备 adminKey，自动重新生成一个新设备 Key 再试一次
      const errMsg = String(parsed?.Text || parsed?.message || "");
      const keyInvalid =
        !forceNewKey &&
        this.config.wechat.adminKey &&
        (res.status === 401 ||
          res.status === 403 ||
          /授权码|key.*(无效|过期|不存在)|invalid.*key|auth.*key/i.test(errMsg));
      if (keyInvalid) {
        keyRes = await this.ensureDeviceKey(true);
        if (keyRes.ok) {
          deviceKey = keyRes.key;
          ({ res, parsed } = await callQrApi(deviceKey));
        }
      }

      const d = parsed?.Data ?? parsed?.data ?? parsed ?? {};
      const qrCodeUrl = String(
        d.QrCodeUrl || d.qrcodeUrl || d.QrUrl || d.qrUrl || d.QrCode || d.qrcode || ""
      ).trim();
      const rawImg = String(
        d.QrCodeImg || d.qrcodeImage || d.QrImg || d.ImgBase64 || d.imgBase64 || ""
      ).trim();
      const qrCodeImg =
        rawImg && !rawImg.startsWith("data:image") && !/^https?:\/\//i.test(rawImg) && rawImg.length > 64
          ? `data:image/png;base64,${rawImg}`
          : rawImg;
      const qrText = String(d.Txt || d.txt || d.Code || d.code || "").trim();
      const uuid = String(d.Uuid || d.uuid || d.Key || "").trim();

      return {
        ok: true,
        key: deviceKey,
        createdKey: keyRes.created,
        qrCodeUrl,
        qrCodeImg,
        qrText,
        uuid,
        showQrPath: `/api/wechat/show-qr?t=${Date.now()}`,
        raw: parsed,
      };
    } catch (err) {
      return { ok: false, key: keyRes.key, error: `获取登录二维码失败：${err.message}` };
    }
  }

  /**
   * 轮询检测当前设备 Key 的登录状态
   */
  async checkLoginStatus() {
    const { padUrl, key } = this.config.wechat;
    if (!padUrl || !key) {
      return { ok: true, loggedIn: false, stateText: "尚未生成设备 Key" };
    }
    try {
      const res = await fetch(
        `${padUrl}/login/CheckLoginStatus?key=${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(10000) }
      );
      const text = await res.text();
      let parsed = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text.slice(0, 200) };
      }
      const d = parsed?.Data ?? parsed?.data ?? {};
      const stateNum = Number(d.state ?? d.State ?? d.status ?? d.Status ?? -1);
      const msgText = String(d.text || d.Text || parsed?.Text || parsed?.message || "");
      const wxid = String(d.wxid || d.Wxid || d.userName || d.UserName || "").trim();
      const nickName = String(d.nickName || d.NickName || "").trim();
      const loggedIn =
        stateNum === 2 ||
        Boolean(wxid) ||
        /登录成功|已登录|在线|online/i.test(msgText);

      if (wxid && !this.botWxid) this.botWxid = wxid;
      if (loggedIn && this.wsState !== "connected" && this.wsState !== "connecting") {
        this.updateKeyAndReconnect(key);
      }

      return {
        ok: true,
        loggedIn,
        state: stateNum,
        wxid,
        nickName,
        stateText: msgText || (loggedIn ? "已登录" : "等待扫码"),
        raw: parsed,
      };
    } catch (err) {
      return { ok: false, loggedIn: false, error: err.message };
    }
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
        if (this.config.wechat.padUrl && this.config.wechat.adminKey) {
          this.wsState = "awaiting_login";
          this.lastError = "";
          console.log("ℹ️ [WeChat] 已配置 WeChatPadPro 地址与 ADMIN_KEY，请在控制台扫码登录后自动连接。");
          return;
        }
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

      if (Array.isArray(replyText)) {
        const list = replyText.map((x) => String(x || "").trim()).filter(Boolean);
        if (list.length) {
          handled++;
          for (const item of list) {
            await this.enqueueSendText(msg.chatId, item);
          }
        }
      } else if (replyText) {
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
