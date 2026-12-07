import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadBotConfig } from "./config.mjs";
import { InventoryDB } from "./db.mjs";
import { MonitorDataStore } from "./pricing.mjs";
import { CommandEngine } from "./commands.mjs";
import { WeChatPadAdapter } from "./wechat-adapter.mjs";
import { getBrandMeta, getCountryMeta } from "./catalog.mjs";

function readRequestBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(obj));
}

function maskCode(code) {
  const s = String(code || "");
  if (s.length <= 6) return "******";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function buildConsoleHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>礼品卡微信机器人 · 内网调试与库存控制台</title>
  <style>
    :root { --bg:#f5f6f8; --card:#fff; --ink:#111827; --muted:#6b7280; --border:#e5e7eb; --accent:#0071e3; --ok:#059669; --warn:#d97706; --err:#dc2626; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--ink); }
    .wrap { max-width:1080px; margin:0 auto; padding:18px 16px 40px; }
    .head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; margin-bottom:16px; }
    .title { font-size:20px; font-weight:700; margin:0; }
    .badges { display:flex; gap:8px; flex-wrap:wrap; font-size:12px; }
    .pill { background:var(--card); border:1px solid var(--border); padding:4px 10px; border-radius:999px; color:var(--muted); }
    .pill.ok { color:var(--ok); border-color:#a7f3d0; background:#ecfdf5; }
    .pill.warn { color:var(--warn); border-color:#fde68a; background:#fffbeb; }
    .grid { display:grid; grid-template-columns:1.15fr 1fr; gap:16px; }
    @media (max-width:860px) { .grid { grid-template-columns:1fr; } }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; box-shadow:0 1px 2px rgba(0,0,0,0.03); }
    .card h2 { margin:0 0 12px; font-size:15px; display:flex; justify-content:space-between; align-items:center; }
    .chat-log { height:380px; overflow-y:auto; background:#f9fafb; border:1px solid var(--border); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:10px; }
    .msg { max-width:92%; padding:9px 12px; border-radius:10px; font-size:13px; line-height:1.55; white-space:pre-wrap; word-break:break-word; }
    .msg.user { align-self:flex-end; background:#0071e3; color:#fff; }
    .msg.bot { align-self:flex-start; background:#fff; border:1px solid var(--border); color:var(--ink); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; }
    .quick-row { display:flex; flex-wrap:wrap; gap:6px; margin:10px 0 8px; }
    .qbtn { border:1px solid var(--border); background:#fff; color:var(--ink); border-radius:8px; padding:5px 9px; font-size:12px; cursor:pointer; }
    .qbtn:hover { border-color:var(--accent); color:var(--accent); }
    textarea { width:100%; min-height:76px; padding:10px; border:1px solid var(--border); border-radius:10px; font:inherit; font-size:13px; resize:vertical; }
    .actions { display:flex; justify-content:space-between; align-items:center; margin-top:8px; gap:8px; }
    .btn { background:var(--accent); color:#fff; border:0; border-radius:9px; padding:8px 16px; font-size:13px; font-weight:600; cursor:pointer; }
    .btn:hover { opacity:0.92; }
    .btn.sec { background:#eef2f7; color:var(--ink); }
    table { width:100%; border-collapse:collapse; font-size:12.5px; }
    th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .sub { font-size:12px; color:var(--muted); }
    .tabs { display:flex; gap:6px; margin-bottom:10px; }
    .tab { padding:5px 11px; border-radius:8px; border:1px solid var(--border); background:#fff; font-size:12.5px; cursor:pointer; }
    .tab.active { background:var(--ink); color:#fff; border-color:var(--ink); }
  </style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <h1 class="title">🤖 礼品卡库存 & 监控联动机器人</h1>
    <div class="badges" id="statusBadges">
      <span class="pill">加载状态中...</span>
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>
        <span>💬 群聊指令模拟台（批量入库 / 查价 / 提取）</span>
        <button class="qbtn" onclick="clearChat()">清空记录</button>
      </h2>
      <div class="chat-log" id="chatLog"></div>
      <div class="quick-row">
        <button class="qbtn" onclick="fillAndSend('帮助')">帮助</button>
        <button class="qbtn" onclick="fillAndSend('库存')">查全部库存</button>
        <button class="qbtn" onclick="fillAndSend('查价 苹果 荷兰 100')">查价 苹果 荷兰 100</button>
        <button class="qbtn" onclick="fillAndSend('查价 ps 美区 50')">查价 PS 美区 50</button>
        <button class="qbtn" onclick="fillAndSend('流水 10')">最近流水</button>
        <button class="qbtn" onclick="fillInput('入库 苹果 美国 100 成本680 渠道Statero\\nCODE-TEST-0001\\nCODE-TEST-0002')">批量入库模板</button>
      </div>
      <textarea id="cmdInput" placeholder="输入指令（Ctrl/Cmd + Enter 发送），支持批量换行贴卡入库..."></textarea>
      <div class="actions">
        <span class="sub">无需扫码即可本地调试与电脑端批量导卡</span>
        <button class="btn" onclick="sendCmd()">发送执行</button>
      </div>
    </div>

    <div class="card">
      <div class="tabs">
        <button class="tab active" id="tabWx" onclick="switchTab('wx')">📱 微信扫码 & 群白名单</button>
        <button class="tab" id="tabInv" onclick="switchTab('inv')">📦 库存汇总</button>
        <button class="tab" id="tabLogs" onclick="switchTab('logs')">📋 操作流水</button>
      </div>
      <div id="panelWx"></div>
      <div id="panelInv" style="display:none;"></div>
      <div id="panelLogs" style="display:none;"></div>
    </div>
  </div>
</div>

<script>
let consoleToken = localStorage.getItem('bot_console_token') || '';
let qrPollTimer = null;
let currentQrHtml = '';

async function api(url, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (consoleToken) headers['X-Console-Token'] = consoleToken;
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401) {
    const tk = prompt('此控制台已启用访问口令 (BOT_CONSOLE_TOKEN)，请输入：');
    if (tk) {
      consoleToken = tk.trim();
      localStorage.setItem('bot_console_token', consoleToken);
      return api(url, opts);
    }
  }
  return res.json();
}

function appendMsg(role, text) {
  const log = document.getElementById('chatLog');
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}
function clearChat() { document.getElementById('chatLog').innerHTML = ''; }
function fillInput(text) {
  const el = document.getElementById('cmdInput');
  el.value = text;
  el.focus();
}
function fillAndSend(text) { fillInput(text); sendCmd(); }

async function sendCmd() {
  const el = document.getElementById('cmdInput');
  const text = el.value.trim();
  if (!text) return;
  appendMsg('user', text);
  el.value = '';
  try {
    const data = await api('/api/command', { method: 'POST', body: JSON.stringify({ text }) });
    appendMsg('bot', data.reply || data.error || '(无回复)');
    refreshAll();
  } catch (e) {
    appendMsg('bot', '请求失败: ' + e.message);
  }
}

document.getElementById('cmdInput').addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); sendCmd(); }
});

function switchTab(name) {
  for (const [k, btnId, panelId] of [['wx','tabWx','panelWx'],['inv','tabInv','panelInv'],['logs','tabLogs','panelLogs']]) {
    document.getElementById(btnId).classList.toggle('active', k === name);
    document.getElementById(panelId).style.display = k === name ? 'block' : 'none';
  }
}

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function fallbackQrIframe(imgEl, url) {
  const iframe = document.createElement('iframe');
  iframe.src = url;
  iframe.style.cssText = 'width:260px;height:280px;border:1px solid var(--border);border-radius:10px;background:#fff;';
  imgEl.replaceWith(iframe);
}

async function fetchQrCode() {
  const box = document.getElementById('qrBox');
  if (box) box.innerHTML = '<div class="sub">⏳ 正在自动申请设备 Key 并向微信请求登录二维码...</div>';
  try {
    const data = await api('/api/wechat/qrcode', { method: 'POST', body: JSON.stringify({}) });
    if (!data.ok) {
      currentQrHtml = '<div style="color:var(--err);font-size:12.5px;">❌ ' + esc(data.error || '获取二维码失败') + '</div>';
      if (box) box.innerHTML = currentQrHtml;
      return;
    }
    let imgBlock = '';
    const tokenQuery = consoleToken ? '&token=' + encodeURIComponent(consoleToken) : '';
    const showQrUrl = (data.showQrPath || '/api/wechat/show-qr?t=' + Date.now()) + tokenQuery;
    const isWxRawUrl = (u) => /^https?:\\/\\/([^/]*\\.)?weixin\\.qq\\.com\\//i.test(u || '');
    const isDirectImgUrl = (u) => /^https?:\\/\\//i.test(u || '') && !isWxRawUrl(u) && (/(\\.png|\\.jpg|\\.jpeg|\\.gif|\\.webp)(\\?|$)/i.test(u) || /qr|qrcode|create-qr-code|barcode/i.test(u));
    const wxRawLink = (isWxRawUrl(data.qrCodeUrl) ? data.qrCodeUrl : '') || (isWxRawUrl(data.qrText) ? data.qrText : '');
    if (data.qrCodeImg && data.qrCodeImg.startsWith('data:image')) {
      imgBlock = '<img src="' + esc(data.qrCodeImg) + '" alt="微信登录二维码" style="width:230px;height:230px;border:1px solid var(--border);border-radius:10px;background:#fff;" />';
    } else if (data.qrCodeUrl && isDirectImgUrl(data.qrCodeUrl)) {
      imgBlock = '<img src="' + esc(data.qrCodeUrl) + '" alt="微信登录二维码" data-fallback="' + esc(showQrUrl) + '" onerror="fallbackQrIframe(this, this.dataset.fallback)" style="width:230px;height:230px;border:1px solid var(--border);border-radius:10px;background:#fff;" />';
    } else if (wxRawLink) {
      const genUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=230x230&data=' + encodeURIComponent(wxRawLink);
      imgBlock = '<img src="' + esc(genUrl) + '" alt="微信登录二维码" data-fallback="' + esc(showQrUrl) + '" onerror="fallbackQrIframe(this, this.dataset.fallback)" style="width:230px;height:230px;border:1px solid var(--border);border-radius:10px;background:#fff;" />';
    } else {
      imgBlock = '<iframe src="' + esc(showQrUrl) + '" style="width:260px;height:280px;border:1px solid var(--border);border-radius:10px;background:#fff;"></iframe>';
    }
    currentQrHtml =
      '<div style="text-align:center;padding:10px;background:#f9fafb;border:1px solid var(--border);border-radius:10px;">' +
      imgBlock +
      '<div id="qrPollStatus" class="sub" style="margin-top:8px;">📱 请使用<strong>实名微信老小号</strong>扫码确认登录（每 3 秒自动检测状态）...</div>' +
      '<div class="sub mono" style="margin-top:4px;">设备 Key：' + esc(data.key || '') + '</div>' +
      '</div>';
    if (box) box.innerHTML = currentQrHtml;
    startQrPoll();
    refreshAll();
  } catch (e) {
    currentQrHtml = '<div style="color:var(--err);font-size:12.5px;">❌ 请求异常：' + esc(e.message) + '</div>';
    if (box) box.innerHTML = currentQrHtml;
  }
}

function startQrPoll() {
  if (qrPollTimer) clearInterval(qrPollTimer);
  qrPollTimer = setInterval(async () => {
    try {
      const st = await api('/api/wechat/login-status');
      const el = document.getElementById('qrPollStatus');
      if (st.loggedIn) {
        clearInterval(qrPollTimer);
        qrPollTimer = null;
        currentQrHtml = '<div style="padding:12px;border-radius:10px;background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46;font-size:13px;">✅ <strong>微信小号已登录成功并自动接入消息通道！</strong>' +
          (st.nickName || st.wxid ? '（' + esc(st.nickName || st.wxid) + '）' : '') + '<br/>现在把小号拉入群聊，在群里发一句「群ID」即可在下方一键加入白名单。</div>';
        const box = document.getElementById('qrBox');
        if (box) box.innerHTML = currentQrHtml;
        refreshAll();
      } else if (el) {
        el.textContent = '⏳ 登录状态：' + (st.stateText || '等待扫码') + '（自动检测中...）';
      }
    } catch {}
  }, 3000);
}

async function toggleWhitelist(chatId, add) {
  await api('/api/wechat/whitelist', { method: 'POST', body: JSON.stringify({ chatId, action: add ? 'add' : 'remove' }) });
  refreshAll();
}

async function addManualGroup() {
  const inp = document.getElementById('manualGroupInput');
  const gid = (inp?.value || '').trim();
  if (!gid) return;
  await toggleWhitelist(gid, true);
  if (inp) inp.value = '';
}

async function refreshAll() {
  try {
    const [st, inv, logs] = await Promise.all([api('/api/status'), api('/api/inventory'), api('/api/logs')]);
    const wx = st.wechat || {};
    const wsOk = wx.wsState === 'connected';
    document.getElementById('statusBadges').innerHTML =
      '<span class="pill ' + (wsOk ? 'ok' : 'warn') + '">微信: ' + esc(wx.mode) + ' / ' + esc(wx.wsState) + '</span>' +
      '<span class="pill">监控数据: ' + esc(st.monitorUpdatedAt ? new Date(st.monitorUpdatedAt).toLocaleString('zh-CN') : '未加载') + '</span>' +
      '<span class="pill">在库总数: ' + esc(inv.totalCards) + ' 张</span>';

    const rows = inv.summary || [];
    document.getElementById('panelInv').innerHTML = rows.length
      ? '<table><thead><tr><th>系列</th><th>国家</th><th>规格</th><th>余量</th><th>均价(¥)</th></tr></thead><tbody>' +
        rows.map(r => '<tr><td>' + esc(r.brandIcon + ' ' + r.brandName) + '</td><td>' + esc(r.countryFlag + ' ' + r.countryName) +
          '</td><td class="mono">' + esc(r.faceValue + ' ' + r.currency) + '</td><td><strong>' + esc(r.count) +
          '</strong></td><td class="mono">' + (r.avgCostCny != null ? '¥' + Number(r.avgCostCny).toFixed(2) : '-') + '</td></tr>').join('') +
        '</tbody></table>'
      : '<p class="sub">当前暂无在库礼品卡，可在左侧发送「入库」指令添加。</p>';

    const logList = logs.logs || [];
    document.getElementById('panelLogs').innerHTML = logList.length
      ? '<table><thead><tr><th>时间</th><th>操作</th><th>执行人</th></tr></thead><tbody>' +
        logList.map(l => '<tr><td class="mono">' + esc(new Date(l.created_at).toLocaleString('zh-CN')) +
          '</td><td>' + esc(l.summary) + '</td><td>' + esc(l.actor || '-') + '</td></tr>').join('') +
        '</tbody></table>'
      : '<p class="sub">暂无操作流水。</p>';

    const chats = wx.recentChats || [];
    const allowedSet = new Set(wx.allowedGroups || []);
    document.getElementById('panelWx').innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">' +
        '<div class="sub" style="line-height:1.7;">' +
          '<div><strong>通道状态：</strong>' + esc(wx.mode) + ' / <strong>' + esc(wx.wsState) + '</strong> ｜ <strong>设备Key：</strong><span class="mono">' + esc(wx.deviceKeyMasked || '未生成') + '</span></div>' +
          '<div><strong>机器人 wxid：</strong><span class="mono">' + esc(wx.botWxid) + '</span></div>' +
          (wx.lastError ? '<div style="color:var(--err);"><strong>最近提示：</strong>' + esc(wx.lastError) + '</div>' : '') +
        '</div>' +
        '<div style="display:flex;gap:6px;">' +
          '<button class="btn" onclick="fetchQrCode()">📱 获取/刷新微信登录二维码</button>' +
        '</div>' +
      '</div>' +
      '<div id="qrBox" style="margin-bottom:12px;">' + (currentQrHtml || (wsOk ? '<div style="padding:8px 12px;border-radius:8px;background:#ecfdf5;color:#065f46;font-size:12.5px;">✅ WebSocket 长连接已在线，可直接私聊或在白名单群内发指令。</div>' : '<div class="sub">点击上方按钮自动生成设备 Key 并获取登录二维码，手机扫码后将自动接通机器人。</div>')) + '</div>' +
      '<div style="margin-bottom:10px;">' +
        '<div style="font-size:13px;font-weight:600;margin-bottom:6px;">已授权白名单群（' + allowedSet.size + '）</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:6px;">' +
          '<input id="manualGroupInput" placeholder="手动填入群号 xxx@chatroom" style="flex:1;padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;" />' +
          '<button class="qbtn" onclick="addManualGroup()">添加白名单</button>' +
        '</div>' +
        (allowedSet.size ? [...allowedSet].map(g => '<span class="pill ok mono" style="display:inline-flex;align-items:center;gap:6px;margin:2px 4px 2px 0;">' + esc(g) + ' <a href="javascript:void(0)" onclick="toggleWhitelist(\\'' + esc(g) + '\\', false)" style="color:var(--err);text-decoration:none;">×</a></span>').join('') : '<span class="sub">尚未绑定群白名单（未绑定前拉进群发一句「群ID」，即可在下方一键加入）。</span>') +
      '</div>' +
      '<div style="font-size:13px;font-weight:600;margin:10px 0 6px;">最近收到消息的群 / 会话</div>' +
      (chats.length
        ? '<table><thead><tr><th>会话 ID</th><th>类型</th><th>最新消息</th><th>操作</th></tr></thead><tbody>' +
          chats.map(c => {
            const inWl = allowedSet.has(c.chatId);
            const btn = c.isGroup
              ? (inWl ? '<button class="qbtn" onclick="toggleWhitelist(\\'' + esc(c.chatId) + '\\', false)">移出</button>' : '<button class="qbtn" onclick="toggleWhitelist(\\'' + esc(c.chatId) + '\\', true)">+ 白名单</button>')
              : '-';
            return '<tr><td class="mono">' + esc(c.chatId) + '</td><td>' + (c.isGroup ? '群聊' : '私聊') + '</td><td>' + esc(c.preview) + '</td><td>' + btn + '</td></tr>';
          }).join('') +
          '</tbody></table>'
        : '<p class="sub">扫码登录后，在群里发一句话此处即会自动列出群 ID，支持一键加入白名单。</p>');
  } catch (e) {
    console.error(e);
  }
}

appendMsg('bot', '欢迎使用内网控制台！右侧可直接扫码登录微信小号与一键管理群白名单，左侧可随时测试入库、提取与查价指令。');
refreshAll();
setInterval(refreshAll, 15000);
</script>
</body>
</html>`;
}

export async function createBotRuntime(configOverrides = {}) {
  const config = await loadBotConfig(configOverrides);
  const db = new InventoryDB(config.dbPath);
  const monitorStore = new MonitorDataStore(config.monitorDataPath);

  // 从 SQLite 恢复持久化的设备 Key 与网页白名单配置
  if (!config.wechat.key) {
    const savedKey = db.getSetting("wechat_pad_key", "");
    if (savedKey) {
      config.wechat.key = savedKey;
      if (config.wechat.padUrl) {
        const clean = config.wechat.padUrl.replace(/\/+$/, "");
        const wsBase = clean.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
        config.wechat.wsUrl = `${wsBase}/ws/GetSyncMsg?key=${encodeURIComponent(savedKey)}`;
      }
    }
  }
  const savedGroupsRaw = db.getSetting("allowed_groups", "");
  if (savedGroupsRaw) {
    try {
      const arr = JSON.parse(savedGroupsRaw);
      if (Array.isArray(arr)) {
        config.allowedGroups = [...new Set([...config.allowedGroups, ...arr.filter(Boolean)])];
      }
    } catch {
      // ignore
    }
  }

  const engine = new CommandEngine({ db, monitorStore, config });

  const wechat = new WeChatPadAdapter({
    config,
    onMessage: async (msg) =>
      engine.handleMessage({
        text: msg.text,
        chatId: msg.chatId,
        senderId: msg.senderId,
        senderName: msg.senderId,
        isGroup: msg.isGroup,
        isDirectCommand: false,
      }),
  });

  const consoleHtml = buildConsoleHtml();

  const checkConsoleAuth = (req, res, urlObj) => {
    if (!config.consoleToken) return true;
    const token = String(
      req.headers["x-console-token"] || urlObj?.searchParams?.get("token") || ""
    ).trim();
    if (token === config.consoleToken) return true;
    sendJson(res, 401, { ok: false, error: "Unauthorized" });
    return false;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = urlObj.pathname;

      if (req.method === "GET" && pathname === "/health") {
        const latest = monitorStore.getSafe();
        const inv = db.getInventorySummary();
        const totalCards = inv.reduce((s, r) => s + Number(r.count || 0), 0);
        return sendJson(res, 200, {
          ok: true,
          wechatMode: config.wechat.mode,
          wechatState: wechat.wsState,
          monitorUpdatedAt: latest?.generatedAt || null,
          totalCards,
        });
      }

      // WeChatPadPro Webhook 回调端点
      if (req.method === "POST" && pathname === "/webhook/wechat") {
        const raw = await readRequestBody(req);
        const payload = raw ? JSON.parse(raw) : {};
        const result = await wechat.handleIncomingPayload(payload);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(consoleHtml);
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!checkConsoleAuth(req, res, urlObj)) return;

        if (req.method === "GET" && pathname === "/api/status") {
          const latest = monitorStore.getSafe();
          return sendJson(res, 200, {
            ok: true,
            dbPath: config.dbPath,
            monitorDataPath: config.monitorDataPath,
            monitorUpdatedAt: latest?.generatedAt || null,
            cnyRate: monitorStore.getCnyRate(),
            defaultMarginFactor: config.defaultMarginFactor,
            platformFeeRate: config.platformFeeRate,
            wechat: wechat.getStatus(),
          });
        }

        if (req.method === "GET" && pathname === "/api/inventory") {
          const latest = monitorStore.getSafe();
          const summary = db.getInventorySummary().map((r) => {
            const bMeta = getBrandMeta(r.brand);
            const cMeta = getCountryMeta(r.country, latest);
            return {
              ...r,
              brandName: bMeta.name,
              brandIcon: bMeta.icon,
              countryName: cMeta.name,
              countryFlag: cMeta.flag,
            };
          });
          const totalCards = summary.reduce((s, r) => s + Number(r.count || 0), 0);
          const recentCards = db.listCards({ status: "all", limit: 30 }).map((c) => ({
            ...c,
            codeMasked: maskCode(c.code),
            code: undefined,
          }));
          return sendJson(res, 200, { ok: true, totalCards, summary, recentCards });
        }

        if (req.method === "GET" && pathname === "/api/logs") {
          return sendJson(res, 200, { ok: true, logs: db.getRecentLogs(30) });
        }

        if (req.method === "POST" && pathname === "/api/command") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const text = String(body.text || "");
          const reply = engine.handleMessage({
            text,
            chatId: body.chatId || "web-console",
            senderId: body.senderId || "console-admin",
            senderName: body.senderName || "控制台",
            isGroup: Boolean(body.isGroup),
            isDirectCommand: true,
          });
          return sendJson(res, 200, { ok: true, reply });
        }

        if (req.method === "POST" && pathname === "/api/wechat/qrcode") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const qr = await wechat.requestLoginQrCode(Boolean(body.forceNewKey));
          if (qr.key) {
            db.setSetting("wechat_pad_key", qr.key);
          }
          return sendJson(res, 200, qr);
        }

        if (req.method === "GET" && pathname === "/api/wechat/show-qr") {
          const padUrl = (config.wechat.padUrl || "").replace(/\/+$/, "");
          if (!padUrl) {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            res.end(`<p style="font-family:sans-serif;color:#dc2626;padding:12px;">未配置 WECHAT_PAD_URL</p>`);
            return;
          }
          if (!config.wechat.key) {
            const keyRes = await wechat.ensureDeviceKey(false);
            if (!keyRes.ok) {
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
              res.end(`<p style="font-family:sans-serif;color:#dc2626;padding:12px;">${keyRes.error}</p>`);
              return;
            }
            db.setSetting("wechat_pad_key", keyRes.key);
          }
          const qrResp = await fetch(
            `${padUrl}/login/ShowQrCode?key=${encodeURIComponent(config.wechat.key)}`,
            { signal: AbortSignal.timeout(15000) }
          );
          const contentType = qrResp.headers.get("content-type") || "text/html; charset=utf-8";
          const buf = Buffer.from(await qrResp.arrayBuffer());
          res.writeHead(qrResp.status, {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
          });
          res.end(buf);
          return;
        }

        if (req.method === "GET" && pathname === "/api/wechat/login-status") {
          const status = await wechat.checkLoginStatus();
          if (status.loggedIn && config.wechat.key) {
            db.setSetting("wechat_pad_key", config.wechat.key);
          }
          return sendJson(res, 200, status);
        }

        if (req.method === "POST" && pathname === "/api/wechat/whitelist") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const chatId = String(body.chatId || "").trim();
          const action = String(body.action || "add").trim().toLowerCase();
          if (!chatId) {
            return sendJson(res, 400, { ok: false, error: "缺少 chatId" });
          }
          const set = new Set(config.allowedGroups);
          if (action === "remove") {
            set.delete(chatId);
          } else {
            set.add(chatId);
          }
          config.allowedGroups = [...set];
          db.setSetting("allowed_groups", JSON.stringify(config.allowedGroups));
          db.logOp({
            action: action === "remove" ? "whitelist_remove" : "whitelist_add",
            actor: "console-admin",
            chatId,
            summary: `${action === "remove" ? "移出" : "添加"}白名单群 ${chatId}`,
          });
          return sendJson(res, 200, { ok: true, allowedGroups: config.allowedGroups });
        }
      }

      sendJson(res, 404, { ok: false, error: "Not Found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  return {
    config,
    db,
    monitorStore,
    engine,
    wechat,
    server,
    async start() {
      await new Promise((resolve) => server.listen(config.port, config.host, resolve));
      wechat.start();
      console.log(`🤖 礼品卡微信机器人服务已启动: http://${config.host}:${config.port}`);
      console.log(`   SQLite 库路径: ${config.dbPath}`);
      console.log(`   监控数据源路径: ${config.monitorDataPath}`);
    },
    async stop() {
      wechat.stop();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

async function main() {
  const runtime = await createBotRuntime();
  await runtime.start();

  const shutdown = async () => {
    console.log("\n🛑 正在安全关闭机器人与数据库...");
    await runtime.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("❌ 机器人启动失败:", err);
    process.exit(1);
  });
}
