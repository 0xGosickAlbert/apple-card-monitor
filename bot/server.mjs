import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBotConfig } from "./config.mjs";
import { InventoryDB, getShanghaiTimeParts } from "./db.mjs";
import { MonitorDataStore } from "./pricing.mjs";
import { CommandEngine } from "./commands.mjs";
import { BitrefillClient, checkProxyExits, describeProxy, validateProxies } from "./bitrefill-client.mjs";
import { BarkMonitor, parseBarkUrl } from "./bark-monitor.mjs";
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
        <button class="qbtn" onclick="fillAndSend('余额')">Bitrefill余额</button>
        <button class="qbtn" onclick="fillAndSend('采购 测试 10')">采购测试卡</button>
        <button class="qbtn" onclick="fillAndSend('查买')">最近采购单</button>
        <button class="qbtn" onclick="fillAndSend('代办')">待办清单</button>
        <button class="qbtn" onclick="fillInput('入库 AT 10 CODE-AT10-0001')">单张入库模板</button>
        <button class="qbtn" onclick="fillInput('入库 GB 20 成本180\\nCODE-GB20-0001\\nCODE-GB20-0002')">批量入库模板</button>
      </div>
      <textarea id="cmdInput" placeholder="输入指令（Ctrl/Cmd + Enter 发送），如：入库 AT 10 兑换码 / 出库 GB 20 / 采购 GB 5+20 / 代办 补货..."></textarea>
      <div class="actions">
        <span class="sub">群内 @机器人 后发同样指令即可触发</span>
        <button class="btn" onclick="sendCmd()">发送执行</button>
      </div>
      <div class="box" style="margin-top:12px;margin-bottom:0;">
        <div class="sec-title" style="margin:0 0 6px;">
          <span>📌 待办事项提醒（群回复尾部自动展示）</span>
          <div style="display:flex;gap:6px;">
            <input id="todoQuickInput" placeholder="输入待办事项回车添加..." style="padding:4px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;width:190px;" />
            <button class="qbtn" onclick="addTodoQuick()">+ 添加</button>
          </div>
        </div>
        <div id="todoListBox" class="sub">加载中...</div>
      </div>
    </div>

    <div class="card">
      <div class="tabs">
        <button class="tab active" id="tabBridge" onclick="switchTab('bridge')">🪟 Win10 微信桥接</button>
        <button class="tab" id="tabBitrefill" onclick="switchTab('bitrefill')">🛒 Bitrefill 采购</button>
        <button class="tab" id="tabStats" onclick="switchTab('stats')">📊 统计 & 订单簿</button>
        <button class="tab" id="tabInv" onclick="switchTab('inv')">📦 库存汇总</button>
        <button class="tab" id="tabLogs" onclick="switchTab('logs')">📋 操作流水</button>
      </div>
      <div id="panelBridge">
        <div id="bridgeStatusBox"></div>
        <div id="monitorConfigBox" style="margin-top:12px;"></div>
        <div id="monitorLogsBox" style="margin-top:10px;"></div>
      </div>
      <div id="panelBitrefill" style="display:none;">
        <div id="bfRecordsBox"></div>
        <div id="bfConfigBox" style="margin-top:14px;"></div>
      </div>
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
    const list = Array.isArray(data.replies) && data.replies.length ? data.replies : [data.reply || data.error || '(无回复)'];
    for (const msg of list) { appendMsg('bot', msg); }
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
    ['bitrefill', 'tabBitrefill', 'panelBitrefill'],
    ['stats', 'tabStats', 'panelStats'],
    ['inv', 'tabInv', 'panelInv'],
    ['logs', 'tabLogs', 'panelLogs']
  ];
  for (const [k, btnId, panelId] of defs) {
    document.getElementById(btnId).classList.toggle('active', k === name);
    document.getElementById(panelId).style.display = k === name ? 'block' : 'none';
  }
}

let bfConfigRendered = false;
let monitorConfigRendered = false;

function renderMonitorConfigForm(mc) {
  const el = document.getElementById('monitorConfigBox');
  if (!el) return;
  el.innerHTML =
    '<div class="box" style="margin-bottom:0;">' +
      '<div style="font-size:13px;font-weight:700;margin-bottom:8px;">🔔 Bark 异常监控告警（容器OOM重启 / 端口掉线 / Win10锁屏 / 微信异常）</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">' +
        '<div style="grid-column:1 / -1;"><div class="sub">Bark 推送地址或 Device Key（留空不变；支持 https://api.day.app/你的Key 或自建地址）</div><input id="monBarkUrl" type="password" placeholder="' + (mc.configured ? ('已配置: ' + esc(mc.barkUrlMasked) + '（如需更换请粘贴新地址）') : '粘贴 https://api.day.app/你的BarkKey') + '" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">心跳超时(秒) / 冷却(秒)</div><div style="display:flex;gap:6px;"><input id="monTimeoutSec" type="number" min="30" max="600" value="' + esc(mc.heartbeatTimeoutSec || 75) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /><input id="monCooldownSec" type="number" min="60" max="86400" value="' + esc(mc.cooldownSec || 900) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div></div>' +
        '<div><div class="sub">内存预警(MB) / 通知分组</div><div style="display:flex;gap:6px;"><input id="monMemWarn" type="number" min="100" max="4096" value="' + esc(mc.memoryWarnMb || 350) + '" style="width:92px;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /><input id="monGroup" value="' + esc(mc.group || '微信机器人') + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div></div>' +
        '<div style="grid-column:1 / -1;display:flex;gap:14px;flex-wrap:wrap;">' +
          '<label class="sub" style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input id="monEnabled" type="checkbox" ' + (mc.enabled !== false ? 'checked' : '') + ' /> 启用 Bark 监控告警</label>' +
          '<label class="sub" style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input id="monManualRestart" type="checkbox" ' + (mc.notifyManualRestart !== false ? 'checked' : '') + ' /> 手动重启发静默上线提示</label>' +
          '<label class="sub" style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input id="monPreventSleep" type="checkbox" ' + (mc.preventSleep !== false ? 'checked' : '') + ' /> Win10 开启防自动息屏</label>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
        '<span id="monCfgMsg" class="sub">Win10 桥接自动同步 Bark 地址，NAS 3457 掉线也能直推告警。</span>' +
        '<div style="display:flex;gap:6px;">' +
          '<button class="qbtn" onclick="sendBarkTest()">🔔 发送测试通知</button>' +
          '<button class="btn" onclick="saveMonitorConfig()">保存并立即生效</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  monitorConfigRendered = true;
}

async function saveMonitorConfig() {
  const msgEl = document.getElementById('monCfgMsg');
  const payload = {
    enabled: document.getElementById('monEnabled').checked,
    notifyManualRestart: document.getElementById('monManualRestart').checked,
    preventSleep: document.getElementById('monPreventSleep').checked,
    heartbeatTimeoutSec: Number(document.getElementById('monTimeoutSec').value) || 75,
    cooldownSec: Number(document.getElementById('monCooldownSec').value) || 900,
    memoryWarnMb: Number(document.getElementById('monMemWarn').value) || 350,
    group: document.getElementById('monGroup').value.trim() || '微信机器人'
  };
  const urlVal = document.getElementById('monBarkUrl').value.trim();
  if (urlVal) payload.barkUrl = urlVal;
  if (msgEl) msgEl.textContent = '保存中...';
  const res = await api('/api/monitor/config', { method: 'POST', body: JSON.stringify(payload) });
  if (res.ok) {
    document.getElementById('monBarkUrl').value = '';
    monitorConfigRendered = false;
    if (msgEl) msgEl.textContent = '✅ 已保存并生效！';
    refreshAll();
  } else {
    if (msgEl) msgEl.textContent = '❌ 保存失败: ' + (res.error || '未知错误');
  }
}

async function sendBarkTest() {
  const msgEl = document.getElementById('monCfgMsg');
  const urlVal = document.getElementById('monBarkUrl') ? document.getElementById('monBarkUrl').value.trim() : '';
  if (msgEl) msgEl.textContent = '发送测试推送中...';
  const res = await api('/api/monitor/test', { method: 'POST', body: JSON.stringify(urlVal ? { barkUrl: urlVal } : {}) });
  if (msgEl) {
    msgEl.textContent = res.ok ? '✅ 测试通知已发送，请查看手机 Bark！' : ('❌ 发送失败: ' + (res.error || '请检查 Bark 地址'));
  }
  refreshAll();
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) { const old = btn.textContent; btn.textContent = '已复制'; setTimeout(() => { btn.textContent = old; }, 1200); }
  } catch {
    prompt('请手动复制：', text);
  }
}

async function addTodoQuick() {
  const inp = document.getElementById('todoQuickInput');
  const content = (inp ? inp.value : '').trim();
  if (!content) return;
  await api('/api/todos', { method: 'POST', body: JSON.stringify({ action: 'add', content }) });
  if (inp) inp.value = '';
  refreshAll();
}

async function completeTodoQuick(id) {
  await api('/api/todos', { method: 'POST', body: JSON.stringify({ action: 'complete', id }) });
  refreshAll();
}

document.getElementById('todoQuickInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addTodoQuick(); }
});

function renderBitrefillConfigForm(cfg) {
  const box = document.getElementById('bfConfigBox');
  if (!box) return;
  box.innerHTML =
    '<div class="box" style="margin-bottom:0;">' +
      '<div class="sec-title" style="margin:0 0 8px;">' +
        '<span>⚙️ Bitrefill 双账号快捷配置（免改 NAS .env，保存即热生效并持久化）</span>' +
        '<span style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '<span class="pill ' + (cfg.configured ? 'ok' : 'warn') + '">' + (cfg.configured ? '账号1 已配 ' + esc(cfg.apiKeyMasked || '') : '账号1 未配') + '</span>' +
          '<span class="pill ' + (cfg.configured2 ? 'ok' : 'warn') + '">' + (cfg.configured2 ? '账号2 已配 ' + esc(cfg.apiKey2Masked || '') : '账号2 未配') + '</span>' +
        '</span>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">' +
        '<div><div class="sub">账号1 API Key（采购 / 采购-1，留空不变）</div><input id="bfCfgKey" type="password" placeholder="' + (cfg.configured ? '已配置，如需更换请粘贴新 Key' : '粘贴 BITREFILL_API_KEY') + '" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">账号2 API Key（采购-2，留空不变）</div><input id="bfCfgKey2" type="password" placeholder="' + (cfg.configured2 ? '已配置，如需更换请粘贴新 Key' : '粘贴 BITREFILL_API_KEY_2') + '" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">账号1 代理 · ' + esc(cfg.proxy || '未设置') + '</div><input id="bfCfgProxy" type="password" autocomplete="new-password" placeholder="http://主机:端口，留空不变" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">账号2 代理 · ' + esc(cfg.proxy2 || '未设置') + '</div><input id="bfCfgProxy2" type="password" autocomplete="new-password" placeholder="http://主机:端口，留空不变" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div style="grid-column:1 / -1"><button class="btn" onclick="checkBitrefillProxies(this)">检测已保存的出口 IP</button> <span class="sub" id="bfExitResult">双账号请分别绑定固定节点。付款前通过 ipify 检测，出口相同或检测失败将暂停付款。</span></div>' +
        '<div><div class="sub">允许采购的店主微信（逗号分隔）</div><input id="bfCfgAdmins" value="' + esc((cfg.buyAdmins || []).join(',')) + '" placeholder="Guldan-Warlock" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">锁定采购工作群（逗号分隔）</div><input id="bfCfgGroups" value="' + esc((cfg.buyAllowedGroups || []).join(',')) + '" placeholder="Card库存管理" style="width:100%;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div>' +
        '<div><div class="sub">单笔最多张数 / 单笔上限($)</div><div style="display:flex;gap:6px;"><input id="bfCfgMaxQty" type="number" min="1" max="20" value="' + esc(cfg.maxQty || 5) + '" style="width:80px;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /><input id="bfCfgMaxUsd" type="number" min="1" value="' + esc(cfg.maxAmountUsd || 200) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div></div>' +
        '<div><div class="sub">24h限额：账号1 / 账号2 / 英国区</div><div style="display:flex;gap:6px;"><input id="bfCfgDailyLimit" type="number" min="1" max="500" title="账号1每日总限额" value="' + esc(cfg.dailyLimit || 25) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /><input id="bfCfgDailyLimit2" type="number" min="1" max="500" title="账号2每日总限额" value="' + esc(cfg.dailyLimit2 || 15) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /><input id="bfCfgUkLimit" type="number" min="1" max="100" title="英国区Apple每日限额" value="' + esc(cfg.ukDailyLimit || 5) + '" style="flex:1;padding:6px 8px;border:1px solid var(--border);border-radius:7px;font-size:12px;" /></div></div>' +
        '<div style="grid-column:1 / -1;display:flex;align-items:center;gap:10px;"><label class="sub" style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input id="bfCfgGroupOnly" type="checkbox" ' + (cfg.buyGroupOnly !== false ? 'checked' : '') + ' /> 仅限工作群 @机器人 可买</label><span class="sub">群指令：采购 GB 5+20 / 采购-1（账号1） · 采购-2（账号2） · 余额-1 / 余额-2</span></div>' +
      '</div>' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
        '<span id="bfCfgMsg" class="sub">配置存入 NAS SQLite，容器重启不丢失。</span>' +
        '<button class="btn" onclick="saveBitrefillConfig()">保存并立即生效</button>' +
      '</div>' +
    '</div>';
  bfConfigRendered = true;
}

async function checkBitrefillProxies(button) {
  const msg = document.getElementById('bfExitResult');
  button.disabled = true;
  msg.textContent = '正在检测两个代理，未发起付款…';
  try {
    const res = await api('/api/bitrefill/check-proxies', { method: 'POST' });
    msg.textContent = res.ok ? '账号1 ' + res.ips[0] + ' · 账号2 ' + res.ips[1] + ' · 出口不同' : res.error;
  } catch (e) {
    msg.textContent = '检测失败，请稍后重试';
  } finally {
    button.disabled = false;
  }
}

async function saveBitrefillConfig() {
  const msgEl = document.getElementById('bfCfgMsg');
  const payload = {
    apiKey: (document.getElementById('bfCfgKey')?.value || '').trim(),
    apiKey2: (document.getElementById('bfCfgKey2')?.value || '').trim(),
    proxy: (document.getElementById('bfCfgProxy')?.value || '').trim() || undefined,
    proxy2: (document.getElementById('bfCfgProxy2')?.value || '').trim() || undefined,
    buyAdmins: (document.getElementById('bfCfgAdmins')?.value || '').trim(),
    buyAllowedGroups: (document.getElementById('bfCfgGroups')?.value || '').trim(),
    maxQty: Number(document.getElementById('bfCfgMaxQty')?.value || 5),
    maxAmountUsd: Number(document.getElementById('bfCfgMaxUsd')?.value || 200),
    dailyLimit: Number(document.getElementById('bfCfgDailyLimit')?.value || 25),
    dailyLimit2: Number(document.getElementById('bfCfgDailyLimit2')?.value || 15),
    ukDailyLimit: Number(document.getElementById('bfCfgUkLimit')?.value || 5),
    buyGroupOnly: Boolean(document.getElementById('bfCfgGroupOnly')?.checked)
  };
  try {
    const res = await api('/api/bitrefill/config', { method: 'POST', body: JSON.stringify(payload) });
    if (res.ok) {
      bfConfigRendered = false;
      renderBitrefillConfigForm(res.config);
      const m = document.getElementById('bfCfgMsg');
      if (m) m.textContent = '✅ 已保存并热生效（无需重启容器）';
      refreshAll();
    } else if (msgEl) {
      msgEl.textContent = '❌ 保存失败: ' + (res.error || '未知错误');
    }
  } catch (e) {
    if (msgEl) msgEl.textContent = '❌ 请求失败: ' + e.message;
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
    const [st, inv, logs, stData, bfData, todoData] = await Promise.all([
      api('/api/status'),
      api('/api/inventory'),
      api('/api/logs'),
      api('/api/stats' + qs),
      api('/api/bitrefill/orders'),
      api('/api/todos')
    ]);

    const openTodos = (todoData && todoData.todos) || [];
    const todoBox = document.getElementById('todoListBox');
    if (todoBox) {
      todoBox.innerHTML = openTodos.length
        ? openTodos.map((t, i) =>
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0;border-bottom:1px dashed var(--border);">' +
              '<span><strong>' + (i + 1) + '. [#' + esc(t.id) + ']</strong> ' + esc(t.content) + '</span>' +
              '<button class="qbtn" style="padding:2px 7px;font-size:11px;" onclick="completeTodoQuick(' + Number(t.id) + ')">完成</button>' +
            '</div>'
          ).join('')
        : '待办事项: 无（群里发「@机器人 代办 事情」或右侧直接添加）';
    }

    const br = st.bridge || {};
    const brOk = Boolean(br.online);
    const bf = st.bitrefill || {};
    const mon = st.monitor || {};
    const activeAlerts = mon.activeAlerts || [];
    const monPillCls = !mon.configured ? 'warn' : (activeAlerts.length ? 'warn' : 'ok');
    const monPillText = !mon.configured
      ? '未配置'
      : (activeAlerts.length ? ('告警中(' + activeAlerts.length + ')') : ('正常(' + (mon.rssMb || 0) + 'MB)'));
    document.getElementById('statusBadges').innerHTML =
      '<span class="pill ' + (brOk ? 'ok' : 'warn') + '">Win10桥接: ' + (brOk ? '在线 (' + esc(br.botName || br.libName || 'PC微信') + ')' : '等待连接') + '</span>' +
      '<span class="pill ' + monPillCls + '">Bark监控: ' + esc(monPillText) + '</span>' +
      '<span class="pill ' + (bf.configured ? 'ok' : 'warn') + '">Bitrefill: ' + (bf.configured ? (bf.adminCount > 0 ? '就绪(店主白名单' + bf.adminCount + '人)' : '未绑店主白名单') : '未配置Key') + '</span>' +
      '<span class="pill">监控数据: ' + esc(st.monitorUpdatedAt ? new Date(st.monitorUpdatedAt).toLocaleString('zh-CN') : '未加载') + '</span>' +
      '<span class="pill">在库总数: ' + esc(inv.totalCards) + ' 张</span>';

    // 1. Win10 桥接面板
    const allowedList = st.allowedGroups || [];
    const allowedSet = new Set(allowedList);
    const chats = br.recentChats || [];
    const batUrl = '/api/bridge/download/start_bridge.bat' + tokenSuffix('?');
    const pyUrl = '/api/bridge/download/bridge.py' + tokenSuffix('?');
    const bh = mon.bridgeHealth || {};
    const healthLine = brOk
      ? ('桌面: ' + (bh.screenLocked ? '🔒已锁屏' : '🟢已解锁') +
         ' ｜ PC微信: ' + (bh.wechatAlive && bh.wechatWindowOk ? '🟢正常' : '🚨异常') +
         ' ｜ 防息屏: ' + (bh.preventSleep !== false ? '已开启' : '未开启') +
         ' ｜ 容器内存: ' + esc(mon.rssMb || 0) + ' MB')
      : ('容器内存: ' + esc(mon.rssMb || 0) + ' MB ｜ 已运行 ' + esc(Math.round((mon.uptimeSec || 0) / 60)) + ' 分钟');
    const alertBanner = activeAlerts.length
      ? '<div class="box" style="background:#fef2f2;border-color:#fecaca;color:#991b1b;">' +
          '<strong>🚨 当前活跃异常告警 (' + activeAlerts.length + ')</strong>' +
          activeAlerts.map(a => '<div class="sub" style="color:#991b1b;">• ' + esc(a.title) + ' — ' + esc(a.summary) + '（持续 ' + esc(a.durationText) + '）</div>').join('') +
        '</div>'
      : '';

    document.getElementById('bridgeStatusBox').innerHTML =
      alertBanner +
      '<div class="box ' + (brOk ? 'ok' : '') + '">' +
        '<div style="font-size:13.5px;font-weight:700;margin-bottom:4px;">' +
          (brOk ? '🟢 Win10 PC 微信桥接已在线' : '🟡 等待 Win10 虚拟机启动桥接脚本') +
        '</div>' +
        '<div class="sub" style="' + (brOk ? 'color:#065f46;' : '') + '">' +
          '小号昵称: <strong class="mono">' + esc(br.botName || '待连接自动识别') + '</strong> ｜ 驱动: <span class="mono">' + esc(br.libName || '-') + '</span><br/>' +
          '监听群聊: <span class="mono">' + esc((br.listenChats || []).join(', ') || '尚未上报') + '</span><br/>' +
          '健康状态: ' + healthLine + '<br/>' +
          '最近心跳: ' + esc(br.lastHeartbeatAt ? new Date(br.lastHeartbeatAt).toLocaleString('zh-CN') : '无') + ' ｜ 收消息 ' + esc(br.totalMessages || 0) + ' / 回复 ' + esc(br.totalReplies || 0) +
        '</div>' +
      '</div>' +
      '<div class="box">' +
        '<div style="font-size:13px;font-weight:600;margin-bottom:6px;">🚀 Win10 虚拟机一键对接（仅需下载 1 个文件）</div>' +
        '<div class="sub" style="margin-bottom:10px;">在飞牛 Win10 虚拟机浏览器打开本页 → 点击下方按钮下载 <span class="mono">start_bridge.bat</span> 并双击运行（脚本会自动拉取最新 <span class="mono">bridge.py</span>、启用防息屏与 Bark 断连监控，并连接已登录的小号 PC 微信）。</div>' +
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

    if (!monitorConfigRendered) {
      renderMonitorConfigForm(mon);
    }
    const monLogs = mon.recentNotifications || [];
    const monLogsEl = document.getElementById('monitorLogsBox');
    if (monLogsEl) {
      monLogsEl.innerHTML = monLogs.length
        ? '<div class="sec-title"><span>最近 Bark 推送记录</span></div><table><thead><tr><th>时间</th><th>通知标题</th><th>结果</th></tr></thead><tbody>' +
          monLogs.slice(0, 6).map(n =>
            '<tr><td class="mono">' + esc((n.time || '').slice(5, 16)) + '</td><td>' + esc(n.title) + '</td><td>' + (n.ok ? '✅成功' : ('❌' + esc(n.error || '失败'))) + '</td></tr>'
          ).join('') +
          '</tbody></table>'
        : '';
    }

    // 1.5 Bitrefill 采购兑换码独立管理页（无需入库）
    const bfRecords = (bfData && bfData.records) || [];
    const bfCfg = (bfData && bfData.config) || {};
    document.getElementById('bfRecordsBox').innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">' +
        '<div><strong>Bitrefill 兑换码专表（独立记账，不入库存）</strong><div class="sub">📁 自动落盘: <span class="mono">/紫盘1-NAS空间/card-monitor-bot/bot-data/logs/bitrefill_purchases.csv</span></div></div>' +
        '<a class="btn" href="/api/export/bitrefill' + tokenSuffix('?') + '" download="bitrefill_purchases.csv">⬇️ 下载 Bitrefill 兑换码 CSV</a>' +
      '</div>' +
      (bfRecords.length
        ? '<table><thead><tr><th>采购时间</th><th>国家/面值</th><th>兑换码 / 链接</th><th>成本</th><th>状态</th></tr></thead><tbody>' +
          bfRecords.slice(0, 40).map(r => {
            const codeVal = r.code || r.link || '';
            const codeHtml = codeVal
              ? '<span class="mono">' + esc(codeVal) + '</span>' + (r.pin ? '<div class="sub mono">PIN: ' + esc(r.pin) + '</div>' : '') + ' <button class="qbtn" style="padding:1px 6px;font-size:11px;" data-c="' + esc(codeVal) + '" onclick="copyText(this.dataset.c, this)">复制</button>'
              : '<span class="sub">' + esc(r.note || '-') + '</span>';
            const costHtml = r.isTest
              ? '免费(测)'
              : (r.unitPay != null ? esc(r.unitPay + ' ' + r.payCurrency) : '-') + (r.unitCny != null ? '<div class="sub">¥' + Number(r.unitCny).toFixed(2) + '</div>' : '');
            const accTag = Number(r.account) === 2 ? '[账2]' : '';
            return '<tr><td class="mono">' + esc((r.time || '').slice(5, 16)) +
              '</td><td class="mono">' + esc(accTag + (r.isTest ? '[测]' : '') + r.country + ' ' + r.faceValue + ' ' + r.currency) +
              '</td><td>' + codeHtml +
              '</td><td class="mono">' + costHtml +
              '</td><td>' + esc(r.statusLabel) + '</td></tr>';
          }).join('') +
          '</tbody></table>'
        : '<p class="sub">暂无 Bitrefill 采购记录。可在群内 @机器人 发送「采购 测试 10」免费演练，或「采购 AT 10」正式采购。</p>');
    if (!bfConfigRendered) {
      renderBitrefillConfigForm(bfCfg);
    }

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
          '<a class="qbtn" href="/api/export/bitrefill' + tokenSuffix('?') + '" download="bitrefill_purchases.csv">⬇️ Bitrefill采购CSV</a>' +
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

export async function createBotRuntime(
  configOverrides = {},
  {
    bitrefillClient: customBitrefill = null,
    bitrefillClients: customBitrefillClients = null,
    barkMonitor: customBarkMonitor = null,
    monitorFetch: customMonitorFetch = null,
  } = {}
) {
  const config = await loadBotConfig(configOverrides);
  const db = new InventoryDB(config.dbPath);
  const monitorStore = new MonitorDataStore(config.monitorDataPath);

  const buildAccount2ClientCfg = (bfCfg) => ({
    ...bfCfg,
    apiKey: bfCfg?.apiKey2 || "",
    apiId: bfCfg?.apiId2 || "",
    apiSecret: bfCfg?.apiSecret2 || "",
    proxy: bfCfg.proxy2,
  });

  const bitrefillClient =
    customBitrefillClients?.[1] || customBitrefill || new BitrefillClient(config.bitrefill);
  const bitrefillClient2 =
    customBitrefillClients?.[2] || new BitrefillClient(buildAccount2ClientCfg(config.bitrefill));
  const bitrefillClients = { 1: bitrefillClient, 2: bitrefillClient2 };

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

  // 从 SQLite 恢复后台网页保存的 Bitrefill 热配置（免去手动编辑 NAS .env）
  const savedBfRaw = db.getSetting("bitrefill_settings", "");
  if (savedBfRaw) {
    try {
      const savedBf = JSON.parse(savedBfRaw);
      if (savedBf && typeof savedBf === "object") {
        if (savedBf.apiKey) config.bitrefill.apiKey = String(savedBf.apiKey).trim();
        if (savedBf.apiKey2) config.bitrefill.apiKey2 = String(savedBf.apiKey2).trim();
        if (savedBf.proxy !== undefined) config.bitrefill.proxy = String(savedBf.proxy || "").trim();
        if (savedBf.proxy2 !== undefined) config.bitrefill.proxy2 = String(savedBf.proxy2 || "").trim();
        if (Array.isArray(savedBf.buyAdmins)) config.bitrefill.buyAdmins = savedBf.buyAdmins;
        if (Array.isArray(savedBf.buyAllowedGroups)) {
          config.bitrefill.buyAllowedGroups = savedBf.buyAllowedGroups;
        }
        if (typeof savedBf.buyGroupOnly === "boolean") {
          config.bitrefill.buyGroupOnly = savedBf.buyGroupOnly;
        }
        if (Number(savedBf.maxQty) > 0) {
          config.bitrefill.maxQty = Math.min(20, Math.floor(Number(savedBf.maxQty)));
        }
        if (Number(savedBf.maxAmountUsd) > 0) {
          config.bitrefill.maxAmountUsd = Number(savedBf.maxAmountUsd);
        }
        if (Number(savedBf.dailyLimit) > 0) {
          config.bitrefill.dailyLimit = Math.min(500, Math.max(1, Math.floor(Number(savedBf.dailyLimit))));
        }
        if (Number(savedBf.dailyLimit2) > 0) {
          config.bitrefill.dailyLimit2 = Math.min(500, Math.max(1, Math.floor(Number(savedBf.dailyLimit2))));
        }
        if (Number(savedBf.ukDailyLimit) > 0) {
          config.bitrefill.ukDailyLimit = Math.min(100, Math.max(1, Math.floor(Number(savedBf.ukDailyLimit))));
        }
        if (!customBitrefill && !customBitrefillClients?.[1] && typeof bitrefillClient.updateConfig === "function") {
          bitrefillClient.updateConfig(config.bitrefill);
        }
        if (!customBitrefillClients?.[2] && typeof bitrefillClient2.updateConfig === "function") {
          bitrefillClient2.updateConfig(buildAccount2ClientCfg(config.bitrefill));
        }
      }
    } catch {
      // ignore
    }
  }

  // 从 SQLite 恢复后台网页保存的 Bark 监控热配置（免改 NAS .env，重启不丢失）
  const savedMonRaw = db.getSetting("monitor_settings", "");
  if (savedMonRaw) {
    try {
      const savedMon = JSON.parse(savedMonRaw);
      if (savedMon && typeof savedMon === "object") {
        if (typeof savedMon.enabled === "boolean") config.monitor.enabled = savedMon.enabled;
        if (savedMon.barkUrl !== undefined) config.monitor.barkUrl = String(savedMon.barkUrl || "").trim();
        if (Number(savedMon.heartbeatTimeoutSec) > 0) {
          config.monitor.heartbeatTimeoutSec = Math.max(30, Math.min(600, Math.floor(Number(savedMon.heartbeatTimeoutSec))));
        }
        if (Number(savedMon.cooldownSec) > 0) {
          config.monitor.cooldownSec = Math.max(60, Math.min(86400, Math.floor(Number(savedMon.cooldownSec))));
        }
        if (Number(savedMon.memoryWarnMb) > 0) {
          config.monitor.memoryWarnMb = Math.max(100, Math.min(4096, Math.floor(Number(savedMon.memoryWarnMb))));
        }
        if (savedMon.group) config.monitor.group = String(savedMon.group).trim();
        if (typeof savedMon.notifyManualRestart === "boolean") {
          config.monitor.notifyManualRestart = savedMon.notifyManualRestart;
        }
        if (typeof savedMon.preventSleep === "boolean") {
          config.monitor.preventSleep = savedMon.preventSleep;
        }
      }
    } catch {
      // ignore
    }
  }

  const barkMonitor =
    customBarkMonitor || new BarkMonitor({ db, config, fetchImpl: customMonitorFetch });

  const maskApiKey = (k) => {
    const s = String(k || "");
    return s.length > 10 ? `${s.slice(0, 5)}...${s.slice(-4)}` : s ? "已设置" : "";
  };

  const getSafeBitrefillConfig = () => {
    return {
      configured: bitrefillClient.isConfigured(),
      authMode: bitrefillClient.getAuthMode(),
      apiKeyMasked: maskApiKey(config.bitrefill?.apiKey),
      configured2: bitrefillClient2.isConfigured(),
      authMode2: bitrefillClient2.getAuthMode(),
      apiKey2Masked: maskApiKey(config.bitrefill?.apiKey2),
      proxy: describeProxy(config.bitrefill.proxy),
      proxy2: describeProxy(config.bitrefill.proxy2),
      hasProxy: Boolean(describeProxy(config.bitrefill.proxy)),
      hasProxy2: Boolean(describeProxy(config.bitrefill.proxy2)),
      buyGroupOnly: config.bitrefill?.buyGroupOnly !== false,
      buyAdmins: config.bitrefill?.buyAdmins || [],
      adminCount: (config.bitrefill?.buyAdmins || []).length,
      buyAllowedGroups: config.bitrefill?.buyAllowedGroups || [],
      maxQty: config.bitrefill?.maxQty || 5,
      maxAmountUsd: config.bitrefill?.maxAmountUsd || 200,
      dailyLimit: config.bitrefill?.dailyLimit || 25,
      dailyLimit2: config.bitrefill?.dailyLimit2 || 15,
      ukDailyLimit: config.bitrefill?.ukDailyLimit || 5,
    };
  };

  const engine = new CommandEngine({ db, monitorStore, config, bitrefillClient, bitrefillClients });

  const wechat = new WeChatPadAdapter({
    config,
    onMessage: async (msg) => {
      const { replies } = await engine.handleMessageEx({
        text: msg.text,
        chatId: msg.chatId,
        senderId: msg.senderId,
        senderName: msg.senderId,
        isGroup: msg.isGroup,
        isDirectCommand: false,
      });
      return replies.length ? replies : null;
    },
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
        const monSnap = barkMonitor.getStatusSnapshot();
        return sendJson(res, 200, {
          ok: true,
          wechatMode: config.wechat.mode,
          wechatState: wechat.wsState,
          bridgeOnline: getBridgeSnapshot().online,
          monitorUpdatedAt: latest?.generatedAt || null,
          totalCards,
          rssMb: monSnap.rssMb,
          activeAlerts: monSnap.activeAlerts.length,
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
            bitrefill: getSafeBitrefillConfig(),
            monitor: barkMonitor.getStatusSnapshot(),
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

        if (req.method === "GET" && pathname === "/api/bitrefill/orders") {
          return sendJson(res, 200, {
            ok: true,
            records: db.listBitrefillCodeRecords({ limit: 100 }),
            config: getSafeBitrefillConfig(),
          });
        }

        if (req.method === "POST" && pathname === "/api/bitrefill/check-proxies") {
          const { proxy, proxy2 } = config.bitrefill;
          try {
            const ips = await checkProxyExits(proxy, proxy2);
            if (proxy !== config.bitrefill.proxy || proxy2 !== config.bitrefill.proxy2) {
              throw new Error("代理已更新，请重新检测");
            }
            return sendJson(res, 200, { ok: true, ips });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: err.message });
          }
        }

        if (req.method === "POST" && pathname === "/api/bitrefill/config") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const splitList = (v) =>
            Array.isArray(v)
              ? v.map((s) => String(s).trim()).filter(Boolean)
              : String(v || "")
                  .split(/[,，;；]+/)
                  .map((s) => s.trim())
                  .filter(Boolean);

          const bf = config.bitrefill;
          const proxy = body.proxy === undefined ? bf.proxy : String(body.proxy || "").trim();
          const proxy2 = body.proxy2 === undefined ? bf.proxy2 : String(body.proxy2 || "").trim();
          const apiKey2 = typeof body.apiKey2 === "string" && body.apiKey2.trim() || bf.apiKey2;
          try {
            validateProxies(proxy, proxy2, Boolean(apiKey2 || (bf.apiId2 && bf.apiSecret2)));
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: err.message });
          }
          if (typeof body.apiKey === "string" && body.apiKey.trim()) {
            bf.apiKey = body.apiKey.trim();
          }
          Object.assign(bf, { apiKey2, proxy, proxy2 });
          if (body.buyAdmins !== undefined) {
            config.bitrefill.buyAdmins = splitList(body.buyAdmins);
          }
          if (body.buyAllowedGroups !== undefined) {
            config.bitrefill.buyAllowedGroups = splitList(body.buyAllowedGroups);
          }
          if (body.buyGroupOnly !== undefined) {
            config.bitrefill.buyGroupOnly = Boolean(body.buyGroupOnly);
          }
          if (Number(body.maxQty) > 0) {
            config.bitrefill.maxQty = Math.min(20, Math.max(1, Math.floor(Number(body.maxQty))));
          }
          if (Number(body.maxAmountUsd) > 0) {
            config.bitrefill.maxAmountUsd = Math.max(1, Number(body.maxAmountUsd));
          }
          if (Number(body.dailyLimit) > 0) {
            config.bitrefill.dailyLimit = Math.min(500, Math.max(1, Math.floor(Number(body.dailyLimit))));
          }
          if (Number(body.dailyLimit2) > 0) {
            config.bitrefill.dailyLimit2 = Math.min(500, Math.max(1, Math.floor(Number(body.dailyLimit2))));
          }
          if (Number(body.ukDailyLimit) > 0) {
            config.bitrefill.ukDailyLimit = Math.min(100, Math.max(1, Math.floor(Number(body.ukDailyLimit))));
          }

          if (typeof bitrefillClient.updateConfig === "function") {
            bitrefillClient.updateConfig(config.bitrefill);
          }
          if (typeof bitrefillClient2.updateConfig === "function") {
            bitrefillClient2.updateConfig(buildAccount2ClientCfg(config.bitrefill));
          }

          db.setSetting(
            "bitrefill_settings",
            JSON.stringify({
              apiKey: config.bitrefill.apiKey,
              apiKey2: config.bitrefill.apiKey2,
              proxy: config.bitrefill.proxy,
              proxy2: config.bitrefill.proxy2,
              buyAdmins: config.bitrefill.buyAdmins,
              buyAllowedGroups: config.bitrefill.buyAllowedGroups,
              buyGroupOnly: config.bitrefill.buyGroupOnly,
              maxQty: config.bitrefill.maxQty,
              maxAmountUsd: config.bitrefill.maxAmountUsd,
              dailyLimit: config.bitrefill.dailyLimit,
              dailyLimit2: config.bitrefill.dailyLimit2,
              ukDailyLimit: config.bitrefill.ukDailyLimit,
            })
          );
          db.logOp({
            action: "bf_config_update",
            actor: "console-admin",
            summary: `更新 Bitrefill 后台配置 (账号1:${bitrefillClient.isConfigured() ? "已配" : "未配"}, 账号2:${bitrefillClient2.isConfigured() ? "已配" : "未配"}, 限额:${config.bitrefill.dailyLimit}/${config.bitrefill.dailyLimit2}/UK${config.bitrefill.ukDailyLimit})`,
          });

          return sendJson(res, 200, { ok: true, config: getSafeBitrefillConfig() });
        }

        if (req.method === "GET" && pathname === "/api/todos") {
          return sendJson(res, 200, {
            ok: true,
            todos: db.listTodos({ status: "open", limit: 30 }),
          });
        }

        if (req.method === "POST" && pathname === "/api/todos") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const action = String(body.action || "add").trim().toLowerCase();
          if (action === "complete") {
            const resTodo = db.completeTodo(body.id, { actor: "控制台", chatId: "web-console" });
            return sendJson(res, 200, { ...resTodo, todos: db.listTodos({ status: "open" }) });
          }
          if (action === "clear") {
            const resClr = db.clearTodos({ actor: "控制台", chatId: "web-console" });
            return sendJson(res, 200, { ...resClr, todos: [] });
          }
          const content = String(body.content || "").trim();
          if (!content) {
            return sendJson(res, 400, { ok: false, error: "待办内容不能为空" });
          }
          const created = db.addTodo({ content, actor: "控制台", chatId: "web-console" });
          return sendJson(res, 200, {
            ok: true,
            todo: created,
            todos: db.listTodos({ status: "open" }),
          });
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
          } else if (kind === "bitrefill") {
            db._rewriteBitrefillCsv();
            filePath = path.join(db.logsDir, "bitrefill_purchases.csv");
            fileName = "bitrefill_purchases.csv";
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

        // Bark 监控热配置保存与测试推送
        if (req.method === "POST" && pathname === "/api/monitor/config") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          if (body.barkUrl !== undefined) {
            const val = String(body.barkUrl || "").trim();
            if (val && !parseBarkUrl(val)) {
              return sendJson(res, 400, { ok: false, error: "Bark 地址格式无效（示例: https://api.day.app/你的Key）" });
            }
            config.monitor.barkUrl = val;
          }
          if (typeof body.enabled === "boolean") config.monitor.enabled = body.enabled;
          if (typeof body.notifyManualRestart === "boolean") {
            config.monitor.notifyManualRestart = body.notifyManualRestart;
          }
          if (typeof body.preventSleep === "boolean") config.monitor.preventSleep = body.preventSleep;
          if (Number(body.heartbeatTimeoutSec) > 0) {
            config.monitor.heartbeatTimeoutSec = Math.max(30, Math.min(600, Math.floor(Number(body.heartbeatTimeoutSec))));
          }
          if (Number(body.cooldownSec) > 0) {
            config.monitor.cooldownSec = Math.max(60, Math.min(86400, Math.floor(Number(body.cooldownSec))));
          }
          if (Number(body.memoryWarnMb) > 0) {
            config.monitor.memoryWarnMb = Math.max(100, Math.min(4096, Math.floor(Number(body.memoryWarnMb))));
          }
          if (body.group !== undefined) {
            config.monitor.group = String(body.group || "").trim() || "微信机器人";
          }

          db.setSetting("monitor_settings", JSON.stringify(config.monitor));
          db.logOp({
            action: "monitor_config",
            actor: "console-admin",
            summary: `更新 Bark 监控配置（${barkMonitor.isConfigured() ? "已启用" : "未启用/未配URL"}）`,
          });
          return sendJson(res, 200, { ok: true, monitor: barkMonitor.getStatusSnapshot() });
        }

        if (req.method === "POST" && pathname === "/api/monitor/test") {
          const raw = await readRequestBody(req);
          const body = raw ? JSON.parse(raw) : {};
          const prevUrl = config.monitor.barkUrl;
          const prevEnabled = config.monitor.enabled;
          try {
            if (body.barkUrl) {
              const testUrl = String(body.barkUrl).trim();
              if (!parseBarkUrl(testUrl)) {
                return sendJson(res, 400, { ok: false, error: "Bark 地址格式无效" });
              }
              config.monitor.barkUrl = testUrl;
              config.monitor.enabled = true;
            }
            const monSnap = barkMonitor.getStatusSnapshot();
            const resPush = await barkMonitor.sendBark({
              title: "🔔 微信机器人 Bark 监控测试成功",
              body: [
                "这是一条来自飞牛 NAS 微信机器人的测试通知。",
                `Win10 桥接: ${monSnap.bridgeHealth.online ? `在线 (${monSnap.bridgeHealth.botName || "PC微信"})` : "离线/待连接"}`,
                `容器内存: ${monSnap.rssMb} MB`,
                `检测项: 容器OOM重启 / 端口掉线 / Win10锁屏 / 微信异常`,
              ].join("\n"),
              level: "active",
            });
            return sendJson(res, resPush.ok ? 200 : 400, resPush);
          } finally {
            if (body.barkUrl) {
              config.monitor.barkUrl = prevUrl;
              config.monitor.enabled = prevEnabled;
            }
          }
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

          await barkMonitor.recordBridgeHeartbeat(body).catch((err) => {
            console.warn("⚠️ 处理心跳健康检查失败:", err.message);
          });

          const monCfg = barkMonitor.getSettings();
          return sendJson(res, 200, {
            ok: true,
            serverTime: bridgeState.lastHeartbeatAt,
            monitor: {
              barkUrl: barkMonitor.isConfigured() ? monCfg.barkUrl : "",
              cooldownSec: monCfg.cooldownSec,
              group: monCfg.group,
              preventSleep: monCfg.preventSleep,
            },
          });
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

          const { reply, replies, deposit } = await engine.handleMessageEx({
            text,
            chatId,
            senderId,
            senderName,
            isGroup,
            isDirectCommand: false,
            botNameOverride,
            depositBridge: body.depositBridge === true,
          });
          if (reply) {
            bridgeState.totalReplies += replies.length || 1;
          }
          return sendJson(res, 200, { ok: true, reply, replies, deposit });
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
          const { reply, replies } = await engine.handleMessageEx({
            text,
            chatId: body.chatId || "web-console",
            senderId: body.senderId || "console-admin",
            senderName: body.senderName || "控制台",
            isGroup: Boolean(body.isGroup),
            isDirectCommand: true,
          });
          return sendJson(res, 200, { ok: true, reply, replies });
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
    barkMonitor,
    server,
    async start() {
      await new Promise((resolve) => server.listen(config.port, config.host, resolve));
      wechat.start();
      barkMonitor.handleStartup().catch((err) => {
        console.warn("⚠️ Bark 启动通知异常:", err.message);
      });
      barkMonitor.start(15000);
      console.log(`🤖 Apple 礼品卡机器人服务已启动: http://${config.host}:${config.port}`);
      console.log(`   SQLite 库路径: ${config.dbPath}`);
      if (db.logsDir) {
        console.log(`   本地 CSV 台账目录: ${db.logsDir}`);
      }
      console.log(`   监控数据源路径: ${config.monitorDataPath}`);
      if (barkMonitor.isConfigured()) {
        console.log(`   🔔 Bark 异常监控已启用 (${barkMonitor.getStatusSnapshot().barkUrlMasked})`);
      }
    },
    async stop() {
      barkMonitor.markCleanShutdown();
      barkMonitor.stop();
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
