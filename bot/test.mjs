import assert from "node:assert/strict";
import path from "node:path";
import { REPO_ROOT } from "./config.mjs";
import { InventoryDB } from "./db.mjs";
import { MonitorDataStore } from "./pricing.mjs";
import { CommandEngine, stripAtPrefix } from "./commands.mjs";
import { parseWeChatPayload } from "./wechat-adapter.mjs";
import { createBotRuntime } from "./server.mjs";

const MONITOR_DATA_PATH = path.join(REPO_ROOT, "docs", "data", "latest.json");

async function runTests() {
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  };

  console.log("🧪 开始运行礼品卡微信机器人端到端自测...\n");

  const db = new InventoryDB(":memory:");
  const monitorStore = new MonitorDataStore(MONITOR_DATA_PATH);
  const config = {
    defaultMarginFactor: 1.17,
    platformFeeRate: 0.016,
    allowedGroups: ["12345@chatroom"],
    allowPrivate: true,
    requireAtInGroup: false,
    wechat: { mode: "off", botName: "卡密助手", botWxid: "wxid_bot_self" },
  };
  const engine = new CommandEngine({ db, monitorStore, config });

  await test("1. 单张入库 + 重复卡密自动去重", async () => {
    const r1 = engine.handleMessage({
      text: "入库 苹果 荷兰 100 NL-CODE-0001 成本740 渠道Statero 备注首批",
      chatId: "12345@chatroom",
      senderId: "wxid_owner",
      isGroup: true,
    });
    assert.match(r1, /成功入库：1 张/);
    assert.match(r1, /单张成本：¥740\.00/);
    assert.match(r1, /在库：1 张/);

    const rDup = engine.handleMessage({
      text: "入库 苹果 荷兰 100 NL-CODE-0001 成本740",
      chatId: "12345@chatroom",
      senderId: "wxid_owner",
      isGroup: true,
    });
    assert.match(rDup, /成功入库：0 张｜跳过重复：1 张/);
  });

  await test("2. 批量换行入库（美元成本自动换算）", async () => {
    const r = engine.handleMessage({
      text: [
        "入库 苹果 荷兰 100 成本$110 渠道Bitrefill",
        "NL-CODE-0002",
        "NL-CODE-0003",
        "NL-CODE-0001", // 重复，应跳过
      ].join("\n"),
      chatId: "12345@chatroom",
      senderId: "wxid_owner",
      isGroup: true,
    });
    assert.match(r, /成功入库：2 张｜跳过重复：1 张/);
    assert.match(r, /在库：3 张/);
  });

  await test("3. 按系列 / 国家 / 规格查询自持库存", async () => {
    engine.handleMessage({
      text: "入库 ps 美区 50 PSN-US-50-AAAA 成本310",
      chatId: "12345@chatroom",
      senderId: "wxid_owner",
      isGroup: true,
    });
    const allInv = engine.handleMessage({
      text: "库存",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(allInv, /总余量：4 张/);
    assert.match(allInv, /荷兰\(NL\)/);
    assert.match(allInv, /美国\(US\)/);

    const psOnly = engine.handleMessage({
      text: "库存 索尼 美国",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(psOnly, /50 USD：1 张/);
    assert.doesNotMatch(psOnly, /荷兰/);
  });

  await test("4. 联动监控站查价（含成本、售价、平台费、真实净利率与自持库存联动）", async () => {
    const q1 = engine.handleMessage({
      text: "查价 苹果 荷兰 100",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(q1, /Apple 系列 · 🇳🇱 荷兰\(NL\) · 100 EUR/);
    assert.match(q1, /成本价：\$/);
    assert.match(q1, /参考售价：¥/);
    assert.match(q1, /净利率 12\.93%/); // 1 - 1/1.17 = 14.5299%, 减 1.6% 平台费 = 12.93%
    assert.match(q1, /自持库存：在库 3 张/);
    assert.match(q1, /按现售价出自持卡：预计净赚/);

    // 免前缀快捷查价 + 临时系数
    const qQuick = engine.handleMessage({
      text: "苹果 荷兰 100 1.2",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(qQuick, /系数 1\.2/);

    // 整国面值速览
    const qCountry = engine.handleMessage({
      text: "查价 苹果 荷兰",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(qCountry, /报价速览/);
    assert.match(qCountry, /100 EUR/);
  });

  await test("5. 持久化修改利润系数与锁定基准站", async () => {
    const r1 = engine.handleMessage({
      text: "设系数 苹果 荷兰 1.15",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(r1, /利润系数为：1\.15/);

    const r2 = engine.handleMessage({
      text: "锁站 苹果 荷兰 statero",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(r2, /Statero/);

    const q = engine.handleMessage({
      text: "查价 苹果 荷兰 100",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(q, /系数 1\.15/);
    assert.match(q, /基准站：Statero（已锁定/);

    // 恢复默认
    engine.handleMessage({ text: "设系数 苹果 荷兰 默认", chatId: "12345@chatroom", isGroup: true });
    engine.handleMessage({ text: "锁站 苹果 荷兰 自动", chatId: "12345@chatroom", isGroup: true });
  });

  await test("6. FIFO 原子提取 + 库存不足拦截 + 退回库存 + 作废", async () => {
    const ex1 = engine.handleMessage({
      text: "提取 苹果 荷兰 100 2张 闲鱼单9988",
      chatId: "12345@chatroom",
      senderId: "wxid_staff",
      isGroup: true,
    });
    assert.match(ex1, /NL-CODE-0001/);
    assert.match(ex1, /NL-CODE-0002/);
    assert.doesNotMatch(ex1, /NL-CODE-0003/);
    assert.match(ex1, /剩余库存：1 张/);
    assert.match(ex1, /利润参考：实持成本/);

    // 超量提取应被拦截
    const exOver = engine.handleMessage({
      text: "提取 苹果 荷兰 100 5张",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(exOver, /库存不足！/);
    assert.match(exOver, /当前仅剩 1 张/);

    // 按批次号退回
    const batchMatch = ex1.match(/批次 (EX-[A-Z0-9-]+)/);
    assert.ok(batchMatch, "应返回提取批次号");
    const ret = engine.handleMessage({
      text: `退回 ${batchMatch[1]}`,
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(ret, /已将 2 张卡退回可售库存/);
    assert.equal(db.getSkuStats("apple", "NL", 100).count, 3);

    // 作废卡片
    const v = engine.handleMessage({
      text: "作废 NL-CODE-0003 卡密损坏",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.match(v, /已作废卡片/);
    assert.equal(db.getSkuStats("apple", "NL", 100).count, 2);
  });

  await test("7. 群白名单门禁、@昵称(U+2005)清理与闲聊防误触发", async () => {
    // 非白名单群的普通业务指令必须忽略
    const blocked = engine.handleMessage({
      text: "库存",
      chatId: "99999@chatroom",
      isGroup: true,
    });
    assert.equal(blocked, null);

    // 但非白名单群发「群ID」应返回群号以便配置
    const gid = engine.handleMessage({
      text: "群ID",
      chatId: "99999@chatroom",
      isGroup: true,
    });
    assert.match(gid, /99999@chatroom/);
    assert.match(gid, /未在白名单/);

    // 白名单群普通闲聊不误触发
    const chatter = engine.handleMessage({
      text: "今天中午吃啥？苹果挺好吃的",
      chatId: "12345@chatroom",
      isGroup: true,
    });
    assert.equal(chatter, null);

    // 微信 @ 特殊空格 U+2005 正常剥离
    const stripped = stripAtPrefix("@卡密助手\u2005查价 苹果 荷兰 100", "卡密助手");
    assert.equal(stripped.mentioned, true);
    assert.equal(stripped.text, "查价 苹果 荷兰 100");
  });

  await test("8. WeChatPadPro PascalCase & snake_case 报文解包兼容", async () => {
    const pascal = parseWeChatPayload(
      {
        Wxid: "wxid_bot_self",
        TypeName: "AddMsg",
        Data: {
          NewMsgId: 1001,
          MsgType: 1,
          CreateTime: Math.floor(Date.now() / 1000),
          FromUserName: { string: "12345@chatroom" },
          ToUserName: { string: "wxid_bot_self" },
          Content: { string: "wxid_alice:\n查价 苹果 荷兰 100" },
        },
      },
      "wxid_bot_self"
    );
    assert.equal(pascal.length, 1);
    assert.equal(pascal[0].isGroup, true);
    assert.equal(pascal[0].chatId, "12345@chatroom");
    assert.equal(pascal[0].senderId, "wxid_alice");
    assert.equal(pascal[0].text, "查价 苹果 荷兰 100");

    const snake = parseWeChatPayload(
      {
        msg_id: 1002,
        msg_type: 1,
        create_time: Math.floor(Date.now() / 1000),
        from_user_name: { str: "12345@chatroom" },
        to_user_name: { str: "wxid_bot_self" },
        content: { str: "wxid_bob:\n库存" },
      },
      "wxid_bot_self"
    );
    assert.equal(snake.length, 1);
    assert.equal(snake[0].senderId, "wxid_bob");
    assert.equal(snake[0].text, "库存");

    // 过滤机器人自己发送的消息
    const selfMsg = parseWeChatPayload(
      {
        Wxid: "wxid_bot_self",
        TypeName: "AddMsg",
        Data: {
          NewMsgId: 1003,
          MsgType: 1,
          FromUserName: { string: "12345@chatroom" },
          ToUserName: { string: "wxid_bot_self" },
          Content: { string: "wxid_bot_self:\n机器人自己的回复" },
        },
      },
      "wxid_bot_self"
    );
    assert.equal(selfMsg.length, 0);
  });

  await test("9. 内网 HTTP 服务与接口 (/health, /api/command, /api/inventory)", async () => {
    const runtime = await createBotRuntime({
      BOT_PORT: "0",
      BOT_HOST: "127.0.0.1",
      BOT_DB_PATH: ":memory:",
      MONITOR_DATA_PATH: MONITOR_DATA_PATH,
      WECHAT_MODE: "off",
      BOT_CONSOLE_TOKEN: "",
    });
    await runtime.start();
    try {
      const addr = runtime.server.address();
      const base = `http://127.0.0.1:${addr.port}`;

      const health = await fetch(`${base}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.ok(health.monitorUpdatedAt);

      const cmdResp = await fetch(`${base}/api/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "查价 苹果 荷兰 100" }),
      }).then((r) => r.json());
      assert.equal(cmdResp.ok, true);
      assert.match(cmdResp.reply, /参考售价：¥/);

      const pageRes = await fetch(`${base}/`);
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.match(html, /礼品卡库存/);
      assert.match(html, /获取\/刷新微信登录二维码/);
      // 校验内联 <script> 语法合法（防止模板字符串转义破坏浏览器端执行）
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, "控制台页面应包含内联 script");
      new Function(scriptMatch[1]);
      // 防止包含 weixin.qq.com 参数的图片生成器 URL（如 api.pwmqr.com）被二次套娃生成二维码
      assert.match(scriptMatch[1], /const isWxRawUrl = \(u\) => \/\^https\?:\\\/\\\/\(\[\^\/\]\*\\\.\)\?weixin\\\.qq\\\.com\\\//);

      // 动态增删群白名单并持久化至 kv_settings
      const wlAdd = await fetch(`${base}/api/wechat/whitelist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "88888@chatroom", action: "add" }),
      }).then((r) => r.json());
      assert.equal(wlAdd.ok, true);
      assert.ok(wlAdd.allowedGroups.includes("88888@chatroom"));
      assert.match(runtime.db.getSetting("allowed_groups", ""), /88888@chatroom/);

      const wlDel = await fetch(`${base}/api/wechat/whitelist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: "88888@chatroom", action: "remove" }),
      }).then((r) => r.json());
      assert.equal(wlDel.ok, true);
      assert.ok(!wlDel.allowedGroups.includes("88888@chatroom"));
    } finally {
      await runtime.stop();
    }
  });

  await test("10. kv_settings 持久化与未扫码等待状态", async () => {
    db.setSetting("wechat_pad_key", "KEY_TEST_123456");
    assert.equal(db.getSetting("wechat_pad_key"), "KEY_TEST_123456");
    const runtime = await createBotRuntime({
      BOT_PORT: "0",
      BOT_HOST: "127.0.0.1",
      BOT_DB_PATH: ":memory:",
      MONITOR_DATA_PATH: MONITOR_DATA_PATH,
      WECHAT_MODE: "ws",
      WECHAT_PAD_URL: "http://127.0.0.1:1238",
      WECHAT_ADMIN_KEY: "test_admin_key",
      WECHAT_PAD_KEY: "",
      BOT_CONSOLE_TOKEN: "",
    });
    await runtime.start();
    try {
      assert.equal(runtime.wechat.wsState, "awaiting_login");
      assert.equal(runtime.wechat.getStatus().hasAdminKey, true);
    } finally {
      await runtime.stop();
    }
  });

  db.close();
  console.log(`\n🎉 全部 ${passed} 项端到端自测通过！`);
}

runTests().catch((err) => {
  console.error("\n❌ 测试失败:", err);
  process.exit(1);
});
