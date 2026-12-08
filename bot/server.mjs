import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBotConfig } from "./config.mjs";
import { InventoryDB, getShanghaiTimeParts } from "./db.mjs";
import { MonitorDataStore } from "./pricing.mjs";
import { CommandEngine } from "./commands.mjs";
import { WeChatPadAdapter } from "./wechat-adapter.mjs";
import { getBrandMeta, getCountryMeta } from "./catalog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIN_BRIDGE_DIR = path.join(__dirname, "win-bridge");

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

function shiftDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const pad = (v) => String(v).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function buildConsoleHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Apple 礼品卡库存机器人 · NAS 控制台</title>
  <style>
    :root { --bg:#f5f6f8; --card:#fff; --ink:#111827; --muted:#6b7280; --border:#e5e7eb; --accent:#0071e3; --ok:#059669; --warn:#d97706; --err:#dc2626; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--ink); }
    .wrap { max-width:1180px; margin:0 auto; padding:18px 16px 40px; }
    .head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; margin-bottom:16px; }
    .title { font-size:20px; font-weight:700; margin:0; }
    .badges { display:flex; gap:8px; flex-wrap:wrap; font-size:12px; }
    .pill { background:var(--card); border:1px solid var(--border); padding:4px 10px; border-radius:999px; color:var(--muted); }
    .pill.ok { color:var(--ok); border-color:#a7f3d0; background:#ecfdf5; }
    .pill.warn { color:var(--warn); border-color:#fde68a; background:#fffbeb; }
    .grid { display:grid; grid-template-columns:1.05fr 1.15fr; gap:16px; }
    @media (max-width:900px) { .grid { grid-template-columns:1fr; } }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; box-shadow:0 1px 2px rgba(0,0,0,0.03); }
    .card h2 { margin:0 0 12px; font-size:15px; display:flex; justify-content:space-between; align-items:center; }
    .chat-log { height:380px; overflow-y:auto; background:#f9fafb; border:1px solid var(--border); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:10px; }
    .msg { max-width:94%; padding:9px 12px; border-radius:10px; font-size:13px; line-height:1.55; white-space:pre-wrap; word-break:break-word; }
    .msg.user { align-self:flex-end; background:#0071e3; color:#fff; }
    .msg.bot { align-self:flex-start; background:#fff; border:1px solid var(--border); color:var(--ink); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12.5px; }
    .quick-row { display:flex; flex-wrap:wrap; gap:6px; margin:10px 0 8px; }
    .qbtn { border:1px solid var(--border); background:#fff; color:var(--ink); border-radius:8px; padding:5px 9px; font-size:12px; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; gap:4px; }
    .qbtn:hover { border-color:var(--accent); color:var(--accent); }
    .qbtn.active { background:var(--ink); color:#fff; border-color:var(--ink); }
    textarea { width:100%; min-height:78px; padding:10px; border:1px solid var(--border); border-radius:10px; font:inherit; font-size:13px; resize:vertical; }
    .actions { display:flex; justify-content:space-between; align-items:center; margin-top:8px; gap:8px; }
    .btn { background:var(--accent); color:#fff; border:0; border-radius:9px; padding:8px 14px; font-size:13px; font-weight:600; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; gap:4px; }
    .btn:hover { opacity:0.92; }
    .btn.sec { background:#eef2f7; color:var(--ink); }
    table { width:100%; border-collapse:collapse; font-size:12px; }
    th, td { text-align:left; padding:7px 6px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .sub { font-size:12px; color:var(--muted); line-height:1.6; }
    .tabs { display:flex; gap:6px; margin-bottom:12px; flex-wrap:wrap; }
    .tab { padding:5px 11px; border-radius:8px; border:1px solid var(--border); background:#fff; font-size:12.5px; cursor:pointer; }
    .tab.active { background:var(--ink); color:#fff; border-color:var(--ink); }
    .box { background:#f9fafb; border:1px solid var(--border); border-radius:10px; padding:12px; margin-bottom:12px; }
    .box.ok { background:#ecfdf5; border-color:#a7f3d0; color:#065f46; }
    .kpi-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-bottom:12px; }
    @media (max-width:600px) { .kpi-grid { grid-template-columns:repeat(2,1fr); } }
    .kpi { background:#f9fafb; border:1px solid var(--border); border-radius:10px; padding:10px; }
    .kpi .k { font-size:11.5px; color:var(--muted); }
    .kpi .v { font-size:18px; font-weight:700; margin-top:2px; }
    .sec-title { font-size:13px; font-weight:600; margin:12px 0 6px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  </style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <h1 class="title">🤖 Apple 礼品卡库存 & 监控联动机器人</h1>
    <div class="badges" id="statusBadges">
      <span class="pill">加载状态中...</span>
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>
        <span>💬 指令模拟台（默认 Apple · 无需写系列名）</span>
        <button class="qbtn" onclick="clearChat()">清空记录</button>
      </h2>
      <div class="chat-log" id="chatLog"></div>
      <div class="quick-row">
        <button class="qbtn" onclick="fillAndSend('帮助')">帮助</button>
        <button class="qbtn" onclick="fillAndSend('查询')">查询全部库存</button>
        <button class="qbtn" onclick="fillAndSend('查价 AT 10')">查价 AT 10</button>
        <button class="qbtn" onclick="fillAndSend('查价 GB 20')">查价 GB 20</button>
        <button class="qbtn" onclick="fillAndSend('统计')">本月统计</button>
        <button class="qbtn" onclick="fillAndSend('查单')">最近订单簿</button>
        <button class="qbtn" onclick="fillInput('入库 AT 10 CODE-AT10-0001')">单张入库模板</button>
        <button class="qbtn" onclick="fillInput('入库 GB 20 成本180\\nCODE-GB20-0001\\nCODE-GB20-0002')">批量入库模板</button>
      </div>
      <textarea id="cmdInput" placeholder="输入指令（Ctrl/Cmd + Enter 发送），如：入库 AT 10 兑换码 / 出库 GB 20 / 查询 / 统计..."></textarea>
      <div class="actions">
        <span class="sub">群内 @机器人 后发同样指令即可触发</span>
        <button class="btn" onclick="sendCmd()">发送执行</button>
      </div>
    </div>

    <div class="card">
      <div class="tabs">
        <button class="tab active" id="tabBridge" onclick="switchTab('bridge')">🪟 Win10 微信桥接</button>
        <button class="tab" id="tabStats" onclick="switchTab('stats')">📊 统计 & 订单簿</button>
        <button class="tab" id="tabInv" onclick="switchTab('inv')">📦 库存汇总</button>
        <button class="tab" id="tabLogs" onclick="switchTab('logs')">📋 操作流水</button>
      </div>
      <div id="panelBridge"></div>
      <div id="panelStats" style="display:none;"></div>
      <div id="panelInv" style="display:none;"></div>
      <div id="panelLogs" style="display:none;"></div>
    </div>
  </div>
</div>

<script>
let consoleToken = localStorage.getItem('bot_console_token') || '';
let statsRange = 'month';
let statsCountry = '';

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

function tokenSuffix(sep) {
  return consoleToken ? sep + 'token=' + encodeURIComponent(consoleToken) : '';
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
    const data = await api('/api/command', { method: 'POST', body: JSON.stringify({ text, senderName: '控制台' }) });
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
  const defs = [
    ['bridge', 'tabBridge', 'panelBridge'],
    ['stats', 'tabStats', 'panelStats'],
    ['inv', 'tabInv', 'panelInv'],
    ['logs', 'tabLogs', 'panelLogs']
  ];
  for (const [k, btnId, panelId] of defs) {
    document.getElementById(btnId).classList.toggle('active', k === name);
    document.getElementById(panelId).style.display = k === name ? 'block' : 'none';
  }
}

function setStatsRange(r) {
  statsRange = r;
  refreshAll();
}

function setStatsCountry(c) {
  statsCountry = c;
  refreshAll();
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function toggleWhitelist(chatId, add) {
  await api('/api/wechat/whitelist', { method: 'POST', body: JSON.stringify({ chatId, action: add ? 'add' : 'remove' }) });
  refreshAll();
}

async function addManualGroup() {
  const inp = document.getElementById('manualGroupInput');
  const gid = (inp ? inp.value : '').trim();
  if (!gid) return;
  await toggleWhitelist(gid, true);
  if (inp) inp.value = '';
}

async function refreshAll() {
  try {
    const qs = '?range=' + encodeURIComponent(statsRange) + (statsCountry ? '&country=' + encodeURIComponent(statsCountry) : '');
    const [st, inv, logs, stData] = await Promise.all([
      api('/api/status'),
      api('/api/inventory'),
      api('/api/logs'),
      api('/api/stats' + qs)
    ]);

    const br = st.bridge || {};
    const brOk = Boolean(br.online);
    document.getElementById('statusBadges').innerHTML =
      '<span class="pill ' + (brOk ? 'ok' : 'warn') + '">Win10桥接: ' + (brOk ? '在线 (' + esc(br.botName || br.libName || 'PC微信') + ')' : '等待连接') + '</span>' +
      '<span class="pill">监控数据: ' + esc(st.monitorUpdatedAt ? new Date(st.monitorUpdatedAt).toLocaleString('zh-CN') : '未加载') + '</span>' +
      '<span class="pill">在库总数: ' + esc(inv.totalCards) + ' 张</span>';

    // 1. Win10 桥接面板
    const allowedList = st.allowedGroups || [];
    const allowedSet = new Set(allowedList);
    const chats = br.recentChats || [];
    const batUrl = '/api/bridge/download/start_bridge.bat' + tokenSuffix('?');
    const pyUrl = '/api/bridge/download/bridge.py' + tokenSuffix('?');

    document.getElementById('panelBridge').innerHTML =
      '<div class="box ' + (brOk ? 'ok' : '') + '">' +
        '<div style="font-size:13.5px;font-weight:700;margin-bottom:4px;">' +
          (brOk ? '🟢 Win10 PC 微信桥接已在线' : '🟡 等待 Win10 虚拟机启动桥接脚本') +
        '</div>' +
        '<div class="sub" style="' + (brOk ? 'color:#065f46;' : '') + '">' +
          '小号昵称: <strong class="mono">' + esc(br.botName || '待连接自动识别') + '</strong> ｜ 驱动: <span class="mono">' + esc(br.libName || '-') + '</span><br/>' +
          '监听群聊: <span class="mono">' + esc((br.listenChats || []).join(', ') || '尚未上报') + '</span><br/>' +
          '最近心跳: ' + esc(br.lastHeartbeatAt ? new Date(br.lastHeartbeatAt).toLocaleString('zh-CN') : '无') + ' ｜ 收消息 ' + esc(br.totalMessages || 0) + ' / 回复 ' + esc(br.totalReplies || 0) +
        '</div>' +
      '</div>' +
      '<div class="box">' +
        '<div style="font-size:13px;font-weight:600;margin-bottom:6px;">🚀 Win10 虚拟机一键对接（仅需下载 1 个文件）</div>' +
        '<div class="sub" style="margin-bottom:10px;">在飞牛 Win10 虚拟机浏览器打开本页 → 点击下方按钮下载 <span class="mono">start_bridge.bat</span> 并双击运行（脚本会自动下载最新 <span class="mono">bridge.py</span>、安装 <span class="mono">wxauto4</span> 并连接已登录的小号 PC 微信）。</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<a class="btn" href="' + batUrl + '" download="start_bridge.bat">⬇️ 下载一键启动脚本 (start_bridge.bat)</a>' +
          '<a class="qbtn" href="' + pyUrl + '" download="bridge.py">📄 单独下载 bridge.py</a>' +
        '</div>' +
      '</div>' +
      '<div class="sec-title"><span>已授权群白名单（' + allowedSet.size + '）</span><span class="sub">留空时自动放行 Win10 桥接监听的群</span></div>' +
      '<div style="display:flex;gap:6px;margin-bottom:8px;">' +
        '<input id="manualGroupInput" placeholder="可选：填入群全称（如 Card 库存管理）" style="flex:1;padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;" />' +
        '<button class="qbtn" onclick="addManualGroup()">添加白名单</button>' +
      '</div>' +
      '<div style="margin-bottom:10px;">' +
        (allowedSet.size
          ? [...allowedSet].map(g => '<span class="pill ok mono" style="display:inline-flex;align-items:center;gap:6px;margin:2px 4px 2px 0;">' + esc(g) + ' <a href="javascript:void(0)" data-gid="' + esc(g) + '" onclick="toggleWhitelist(this.dataset.gid, false)" style="color:var(--err);text-decoration:none;">×</a></span>').join('')
          : '<span class="sub">未限制额外白名单（群内需 @机器人 触发，天然防闲聊误触）。</span>') +
      '</div>' +
      '<div class="sec-title"><span>最近桥接活跃群聊</span></div>' +
      (chats.length
        ? '<table><thead><tr><th>群名 / 会话</th><th>最后发言</th><th>消息预览</th><th>操作</th></tr></thead><tbody>' +
          chats.map(c => {
            const inWl = allowedSet.has(c.chatId);
            const btn = inWl
              ? '<button class="qbtn" data-gid="' + esc(c.chatId) + '" onclick="toggleWhitelist(this.dataset.gid, false)">移出</button>'
              : '<button class="qbtn" data-gid="' + esc(c.chatId) + '" onclick="toggleWhitelist(this.dataset.gid, true)">+ 白名单</button>';
            return '<tr><td class="mono">' + esc(c.chatId) + '</td><td>' + esc(c.lastSender) + '</td><td>' + esc(c.preview) + '</td><td>' + btn + '</td></tr>';
          }).join('') +
          '</tbody></table>'
        : '<p class="sub">Win10 桥接启动并在群里 @机器人 发消息后，此处会自动显示最近活跃会话。</p>');

    // 2. 统计 & 订单号簿面板
    const totals = (stData.stats && stData.stats.totals) || { inCount: 0, outCount: 0, currentStock: 0, inCostCny: 0 };
    const statItems = (stData.stats && stData.stats.items) || [];
    const orders = stData.orders || [];
    const actionMap = { in: '入库', out: '出库', return: '退回', void: '作废' };

    document.getElementById('panelStats').innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px;">' +
        '<div style="display:flex;gap:5px;flex-wrap:wrap;">' +
          [['today','今日'],['7d','近7天'],['month','本月'],['all','历史累计']].map(([k, lbl]) =>
            '<button class="qbtn ' + (statsRange === k ? 'active' : '') + '" onclick="setStatsRange(\\'' + k + '\\')">' + lbl + '</button>'
          ).join('') +
        '</div>' +
        '<div style="display:flex;gap:5px;flex-wrap:wrap;">' +
          '<a class="qbtn" href="/api/export/order_book' + tokenSuffix('?') + '" download="order_book.csv">⬇️ 订单号簿CSV</a>' +
          '<a class="qbtn" href="/api/export/ledger' + tokenSuffix('?') + '" download="stock_ledger.csv">⬇️ 进出库明细CSV</a>' +
          '<a class="qbtn" href="/api/export/stats' + tokenSuffix('?') + '" download="stats_summary.csv">⬇️ 月度汇总CSV</a>' +
        '</div>' +
      '</div>' +
      '<div class="kpi-grid">' +
        '<div class="kpi"><div class="k">入库张数</div><div class="v">' + esc(totals.inCount) + '</div></div>' +
        '<div class="kpi"><div class="k">出库张数</div><div class="v">' + esc(totals.outCount) + '</div></div>' +
        '<div class="kpi"><div class="k">当前在库</div><div class="v">' + esc(totals.currentStock) + '</div></div>' +
        '<div class="kpi"><div class="k">入库总成本</div><div class="v">¥' + Number(totals.inCostCny || 0).toFixed(0) + '</div></div>' +
      '</div>' +
      '<div class="sub" style="margin-bottom:8px;">📁 NAS 本地台账路径: <span class="mono">' + esc(stData.nasDisplayPath || '/紫盘1-NAS空间/card-monitor-bot/bot-data/logs/') + '</span></div>' +
      '<div class="sec-title"><span>按国家 & 面值统计</span></div>' +
      (statItems.length
        ? '<table><thead><tr><th>国家</th><th>规格</th><th>入库</th><th>出库</th><th>退/废</th><th>当前余量</th></tr></thead><tbody>' +
          statItems.map(r => '<tr><td class="mono">' + esc(r.country) + '</td><td class="mono">' + esc(r.faceValue + ' ' + r.currency) + '</td><td>' + esc(r.inCount) + '</td><td>' + esc(r.outCount) + '</td><td>' + esc(r.returnCount + '/' + r.voidCount) + '</td><td><strong>' + esc(r.currentStock) + '</strong></td></tr>').join('') +
          '</tbody></table>'
        : '<p class="sub">当前时间段暂无进出库统计数据。</p>') +
      '<div class="sec-title" style="margin-top:14px;"><span>订单号簿（LK + 12位唯一单号）</span></div>' +
      (orders.length
        ? '<table><thead><tr><th>订单编号</th><th>类型</th><th>国家/规格</th><th>数量</th><th>客服</th><th>时间</th></tr></thead><tbody>' +
          orders.slice(0, 20).map(o => '<tr><td class="mono">' + esc(o.order_no) + '</td><td>' + esc(actionMap[o.action] || o.action) + '</td><td class="mono">' + esc(o.country + ' ' + o.face_value + ' ' + o.currency) + '</td><td>' + esc(o.quantity) + '</td><td>' + esc(o.actor || '-') + '</td><td class="mono">' + esc((o.event_date || '') + ' ' + new Date(o.created_at).toLocaleTimeString('zh-CN', { hour12: false })) + '</td></tr>').join('') +
          '</tbody></table>'
        : '<p class="sub">暂无订单号簿记录。</p>');

    // 3. 库存汇总面板
    const rows = inv.summary || [];
    document.getElementById('panelInv').innerHTML = rows.length
      ? '<table><thead><tr><th>国家</th><th>规格</th><th>余量</th><th>均价(¥)</th></tr></thead><tbody>' +
        rows.map(r => '<tr><td>' + esc(r.countryFlag + ' ' + r.country + ' (' + r.countryName + ')') +
          '</td><td class="mono">' + esc(r.faceValue + ' ' + r.currency) + '</td><td><strong>' + esc(r.count) +
          '</strong></td><td class="mono">' + (r.avgCostCny != null ? '¥' + Number(r.avgCostCny).toFixed(2) : '-') + '</td></tr>').join('') +
        '</tbody></table>'
      : '<p class="sub">当前暂无在库礼品卡，可在左侧发送「入库 AT 10 兑换码」测试。</p>';

    // 4. 操作流水面板
    const logList = logs.logs || [];
    document.getElementById('panelLogs').innerHTML = logList.length
      ? '<table><thead><tr><th>时间</th><th>操作</th><th>客服</th></tr></thead><tbody>' +
        logList.map(l => '<tr><td class="mono">' + esc(new Date(l.created_at).toLocaleString('zh-CN')) +
          '</td><td>' + esc(l.summary) + '</td><td>' + esc(l.actor || '-') + '</td></tr>').join('') +
        '</tbody></table>'
      : '<p class="sub">暂无操作流水。</p>';
  } catch (e) {
    console.error(e);
  }
}

appendMsg('bot', '欢迎使用 NAS 控制台！默认聚焦 Apple 系列，左侧可直接测试「入库 AT 10 兑换码」「出库 AT 10」「查询」「统计」，右侧可一键下载 Win10 PC 微信桥接脚本并导出本地 CSV 台账。');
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

  // Win10 PC 微信桥接运行状态追踪
  const bridgeState = {
    lastHeartbeatAt: null,
    botName: config.wechat.botName || "",
    listenChats: [],
    libName: "",
    hostName: "",
    version: "",
    totalMessages: 0,
    totalReplies: 0,
    recentChats: new Map(),
  };

  const getBridgeSnapshot = () => {
    const online = Boolean(
      bridgeState.lastHeartbeatAt &&
        Date.now() - new Date(bridgeState.lastHeartbeatAt).getTime() < 65000
    );
    return {
      online,
      lastHeartbeatAt: bridgeState.lastHeartbeatAt,
      botName: bridgeState.botName,
      listenChats: bridgeState.listenChats,
      libName: bridgeState.libName,
      hostName: bridgeState.hostName,
      version: bridgeState.version,
      totalMessages: bridgeState.totalMessages,
      totalReplies: bridgeState.totalReplies,
      recentChats: [...bridgeState.recentChats.values()].slice(0, 15),
    };
  };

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
          bridgeOnline: getBridgeSnapshot().online,
          monitorUpdatedAt: latest?.generatedAt || null,
          totalCards,
        });
      }

      // WeChatPadPro Webhook 回调端点（保留兼容）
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
            logsDir: db.logsDir,
            monitorDataPath: config.monitorDataPath,
            monitorUpdatedAt: latest?.generatedAt || null,
            cnyRate: monitorStore.getCnyRate(),
            defaultBrand: config.defaultBrand,
            defaultMarginFactor: config.defaultMarginFactor,
            platformFeeRate: config.platformFeeRate,
            allowedGroups: config.allowedGroups,
            requireAtInGroup: config.requireAtInGroup,
            wechat: wechat.getStatus(),
            bridge: getBridgeSnapshot(),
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

        if (req.method === "GET" && pathname === "/api/stats") {
          const sh = getShanghaiTimeParts();
          const range = (urlObj.searchParams.get("range") || "month").trim().toLowerCase();
          const country = (urlObj.searchParams.get("country") || "").trim().toUpperCase() || null;
          const fvParam = urlObj.searchParams.get("faceValue");
          const faceValue = fvParam ? Number(fvParam) : null;

          let dateFrom = null;
          let dateTo = null;
          let month = null;
          if (range === "today") {
            dateFrom = sh.date;
            dateTo = sh.date;
          } else if (range === "7d") {
            dateFrom = shiftDays(sh.date, -6);
            dateTo = sh.date;
          } else if (range === "month") {
            month = sh.month;
          }

          const stats = db.getStockStats({
            dateFrom,
            dateTo,
            month,
            country,
            faceValue: Number.isFinite(faceValue) && faceValue > 0 ? faceValue : null,
          });
          const daily = db.getDailyStats({ dateFrom, dateTo, country, limit: 30 });
          const orders = db.listOrders({
            limit: 50,
            country,
            dateFrom: month ? `${month}-01` : dateFrom,
            dateTo: month ? `${month}-31` : dateTo,
          });
          return sendJson(res, 200, {
            ok: true,
            range,
            stats,
            daily,
            orders,
            logsDir: db.logsDir,
            nasDisplayPath: "/紫盘1-NAS空间/card-monitor-bot/bot-data/logs/",
          });
        }

        // CSV 本地台账一键下载
        if (req.method === "GET" && pathname.startsWith("/api/export/")) {
          if (!db.logsDir) {
            return sendJson(res, 400, { ok: false, error: "内存模式未启用本地 CSV 文件日志" });
          }
          const kind = pathname.replace("/api/export/", "").trim();
          let filePath = "";
          let fileName = "";
          if (kind === "order_book") {
            filePath = path.join(db.logsDir, "order_book.csv");
            fileName = "order_book.csv";
          } else if (kind === "ledger") {
            filePath = path.join(db.logsDir, "stock_ledger.csv");
            fileName = "stock_ledger.csv";
          } else if (kind === "stats") {
            db._rewriteStatsSummaryCsv();
            filePath = path.join(db.logsDir, "stats_summary.csv");
            fileName = "stats_summary.csv";
          } else if (kind === "daily") {
            const d = urlObj.searchParams.get("date") || getShanghaiTimeParts().date;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
              return sendJson(res, 400, { ok: false, error: "日期格式应为 YYYY-MM-DD" });
            }
            filePath = path.join(db.logsDir, "daily", `${d}.csv`);
            fileName = `daily_${d}.csv`;
          } else {
            return sendJson(res, 404, { ok: false, error: "Unknown export type" });
          }

          if (!fs.existsSync(filePath)) {
            res.writeHead(200, {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition": `attachment; filename="${fileName}"`,
            });
            res.end("\uFEFF");
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${fileName}"`,
            "Cache-Control": "no-store",
          });
          res.end(fs.readFileSync(filePath));
          return;
        }

        // Win10 PC 微信桥接心跳
        if (req.method === "POST" && pathname === "/api/bridge/heartbeat") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          bridgeState.lastHeartbeatAt = new Date().toISOString();
          if (body.botName) bridgeState.botName = String(body.botName).trim();
          if (Array.isArray(body.listenChats)) {
            bridgeState.listenChats = body.listenChats.map((x) => String(x).trim()).filter(Boolean);
          }
          if (body.libName) bridgeState.libName = String(body.libName).trim();
          if (body.hostName) bridgeState.hostName = String(body.hostName).trim();
          if (body.version) bridgeState.version = String(body.version).trim();
          return sendJson(res, 200, { ok: true, serverTime: bridgeState.lastHeartbeatAt });
        }

        // Win10 PC 微信桥接消息转发（执行群内 @机器人 门禁与白名单）
        if (req.method === "POST" && pathname === "/api/bridge/message") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const text = String(body.text || "");
          const chatId = String(body.chatId || body.chatName || "").trim();
          const senderName = String(body.senderName || body.senderId || "群成员").trim();
          const senderId = String(body.senderId || senderName).trim();
          const isGroup = body.isGroup !== undefined ? Boolean(body.isGroup) : true;
          const botNameOverride = String(body.botName || bridgeState.botName || "").trim();

          bridgeState.lastHeartbeatAt = new Date().toISOString();
          bridgeState.totalMessages += 1;
          if (botNameOverride && !bridgeState.botName) {
            bridgeState.botName = botNameOverride;
          }
          if (chatId) {
            bridgeState.recentChats.set(chatId, {
              chatId,
              isGroup,
              lastSender: senderName,
              preview: text.replace(/\s+/g, " ").slice(0, 40),
              lastAt: bridgeState.lastHeartbeatAt,
            });
          }

          const reply = engine.handleMessage({
            text,
            chatId,
            senderId,
            senderName,
            isGroup,
            isDirectCommand: false,
            botNameOverride,
          });
          if (reply) {
            bridgeState.totalReplies += 1;
          }
          return sendJson(res, 200, { ok: true, reply });
        }

        // 下载 Win10 桥接脚本（自动注入当前 NAS URL）
        if (req.method === "GET" && pathname === "/api/bridge/download/bridge.py") {
          const pyPath = path.join(WIN_BRIDGE_DIR, "bridge.py");
          if (!fs.existsSync(pyPath)) {
            return sendJson(res, 404, { ok: false, error: "bridge.py not found" });
          }
          res.writeHead(200, {
            "Content-Type": "text/x-python; charset=utf-8",
            "Content-Disposition": 'attachment; filename="bridge.py"',
            "Cache-Control": "no-store",
          });
          res.end(fs.readFileSync(pyPath));
          return;
        }

        if (req.method === "GET" && pathname === "/api/bridge/download/start_bridge.bat") {
          const batPath = path.join(WIN_BRIDGE_DIR, "start_bridge.bat");
          if (!fs.existsSync(batPath)) {
            return sendJson(res, 404, { ok: false, error: "start_bridge.bat not found" });
          }
          const proto = req.headers["x-forwarded-proto"] || "http";
          const origin = `${proto}://${req.headers.host || `127.0.0.1:${config.port}`}`;
          const content = fs
            .readFileSync(batPath, "utf8")
            .replace(/__NAS_URL__/g, origin)
            .replace(/\r?\n/g, "\r\n");
          res.writeHead(200, {
            "Content-Type": "application/x-bat; charset=utf-8",
            "Content-Disposition": 'attachment; filename="start_bridge.bat"',
            "Cache-Control": "no-store",
          });
          res.end(content);
          return;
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
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            });
            res.end(`<p style="font-family:sans-serif;color:#dc2626;padding:12px;">未配置 WECHAT_PAD_URL</p>`);
            return;
          }
          if (!config.wechat.key) {
            const keyRes = await wechat.ensureDeviceKey(false);
            if (!keyRes.ok) {
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
              });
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
      console.log(`🤖 Apple 礼品卡机器人服务已启动: http://${config.host}:${config.port}`);
      console.log(`   SQLite 库路径: ${config.dbPath}`);
      if (db.logsDir) {
        console.log(`   本地 CSV 台账目录: ${db.logsDir}`);
      }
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
