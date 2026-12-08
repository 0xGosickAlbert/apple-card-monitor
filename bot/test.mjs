import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./config.mjs";
import { InventoryDB, getShanghaiTimeParts } from "./db.mjs";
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

  console.log("🧪 开始运行 Apple 礼品卡机器人端到端自测...\n");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-bot-test-"));
  const dbPath = path.join(tmpDir, "inventory.db");
  const db = new InventoryDB(dbPath);
  const monitorStore = new MonitorDataStore(MONITOR_DATA_PATH);
  const config = {
    defaultBrand: "apple",
    defaultMarginFactor: 1.17,
    platformFeeRate: 0.016,
    allowedGroups: ["Card 库存管理"],
    allowPrivate: true,
    requireAtInGroup: true,
    wechat: { mode: "off", botName: "小六机器人", botWxid: "wxid_bot_self" },
  };
  const engine = new CommandEngine({ db, monitorStore, config });
  const orderNos = new Set();

  try {
    await test("1. 极简苹果单张入库（AT/IE/GB 免系列名、兼容+与连写、参考图格式、LK+12位唯一单号）", async () => {
      const r1 = engine.handleMessage({
        text: "@小六机器人\u2005入库 AT 10 AT10-CODE-0001 成本80",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(r1, /----入库成功------/);
      assert.match(r1, /#AT 10 EUR × 1张/);
      assert.match(r1, /--------------------/);
      assert.match(r1, /卡密: AT10-CODE-0001/);
      assert.match(r1, /当前库存: 1张/);
      assert.match(r1, /记录客服: LM/);
      const m1 = r1.match(/订单编号: (LK\d{12})/);
      assert.ok(m1, "应生成 LK + 12位随机数字订单编号");
      orderNos.add(m1[1]);

      // 兼容 + 号分隔与国家面值连写
      const r2 = engine.handleMessage({
        text: "@小六机器人 入库+IE+20+IE20-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(r2, /#IE 20 EUR × 1张/);
      const m2 = r2.match(/订单编号: (LK\d{12})/);
      assert.ok(m2 && !orderNos.has(m2[1]), "订单编号不可重复");
      orderNos.add(m2[1]);

      const r3 = engine.handleMessage({
        text: "@小六机器人 入库 GB20 GB20-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(r3, /#GB 20 GBP × 1张/);
      assert.match(r3, /记录客服: 柯总/);
      const m3 = r3.match(/订单编号: (LK\d{12})/);
      assert.ok(m3 && !orderNos.has(m3[1]), "订单编号不可重复");
      orderNos.add(m3[1]);

      // 重复卡密自动拦截且不新增订单号
      const rDup = engine.handleMessage({
        text: "@小六机器人 入库 AT 10 AT10-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(rDup, /----入库未新增------/);
      assert.doesNotMatch(rDup, /订单编号: LK/);
    });

    await test("2. 批量换行入库 + 全部库存查询（@机器人 查询）", async () => {
      const rBatch = engine.handleMessage({
        text: [
          "@小六机器人 入库 AT 10 成本78",
          "AT10-CODE-0002",
          "AT10-CODE-0003",
          "AT10-CODE-0001", // 重复
        ].join("\n"),
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(rBatch, /#AT 10 EUR × 2张/);
      assert.match(rBatch, /重复跳过: 1张/);
      assert.match(rBatch, /当前库存: 3张/);

      const qAll = engine.handleMessage({
        text: "@小六机器人 查询",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qAll, /----库存查询结果------/);
      assert.match(qAll, /AT \(奥地利\):/);
      assert.match(qAll, /10 EUR × 3张/);
      assert.match(qAll, /IE \(爱尔兰\):/);
      assert.match(qAll, /20 EUR × 1张/);
      assert.match(qAll, /GB \(英国\):/);
      assert.match(qAll, /20 GBP × 1张/);
      assert.match(qAll, /当前库存: 5张/);
      assert.match(qAll, /记录客服: LM/);
    });

    await test("3. 出库 FIFO + 订单编号反查 + 凭 LK 单号退回 + 作废", async () => {
      const ex = engine.handleMessage({
        text: "@小六机器人 出库 AT 10 2 备注客户A",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(ex, /----出库成功------/);
      assert.match(ex, /#AT 10 EUR × 2张/);
      assert.match(ex, /1\. AT10-CODE-0001/);
      assert.match(ex, /2\. AT10-CODE-0002/);
      assert.doesNotMatch(ex, /AT10-CODE-0003/);
      assert.match(ex, /当前库存: 1张/);
      assert.match(ex, /记录客服: 柯总/);
      const mEx = ex.match(/订单编号: (LK\d{12})/);
      assert.ok(mEx && !orderNos.has(mEx[1]));
      const exOrderNo = mEx[1];
      orderNos.add(exOrderNo);

      // 超量出库拦截
      const exOver = engine.handleMessage({
        text: "@小六机器人 出库 AT 10 5",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(exOver, /----库存不足------/);
      assert.match(exOver, /当前库存: 1张/);

      // 查单 LK...
      const checkOrd = engine.handleMessage({
        text: `@小六机器人 查单 ${exOrderNo}`,
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(checkOrd, /----订单详情------/);
      assert.match(checkOrd, /#出库 · AT 10 EUR × 2张/);
      assert.match(checkOrd, new RegExp(`订单编号: ${exOrderNo}`));

      // 凭 LK 单号退回
      const ret = engine.handleMessage({
        text: `@小六机器人 退回 ${exOrderNo}`,
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(ret, /----退回库存成功------/);
      assert.match(ret, /当前库存: 3张/);
      const mRet = ret.match(/订单编号: (LK\d{12})/);
      assert.ok(mRet && !orderNos.has(mRet[1]));
      orderNos.add(mRet[1]);

      // 作废坏卡
      const v = engine.handleMessage({
        text: "@小六机器人 作废 AT10-CODE-0003 已自用",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(v, /----卡片已作废------/);
      assert.match(v, /当前库存: 2张/);
    });

    await test("4. 群内必须 @机器人 才触发（防普通闲聊误触）", async () => {
      // 未 @ 机器人，即使发「查询」也必须忽略
      const noAt = engine.handleMessage({
        text: "查询",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.equal(noAt, null);

      // 非白名单群即使 @ 也不响应业务指令
      const otherGroup = engine.handleMessage({
        text: "@小六机器人 查询",
        chatId: "闲聊群",
        senderName: "LM",
        isGroup: true,
      });
      assert.equal(otherGroup, null);

      // 私聊无需 @ 可直接执行
      const dm = engine.handleMessage({
        text: "查询 AT",
        chatId: "LM",
        senderName: "LM",
        isGroup: false,
      });
      assert.match(dm, /AT \(奥地利\):/);

      const stripped = stripAtPrefix("@小六机器人\u2005出库 GB 20", "小六机器人");
      assert.equal(stripped.mentioned, true);
      assert.equal(stripped.text, "出库 GB 20");
    });

    await test("5. 默认 Apple 联动监控站查价 + 统计指令（按时间/国家/面值）", async () => {
      const qNl = engine.handleMessage({
        text: "@小六机器人 查价 NL 100",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qNl, /----查价结果------/);
      assert.match(qNl, /#NL 荷兰 100 EUR/);
      assert.match(qNl, /净利率 12\.93%/);

      // 免前缀极速查价
      const qQuick = engine.handleMessage({
        text: "@小六机器人 NL 100 1.2",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qQuick, /系数 1\.2/);

      // 统计（今日 / 本月 / 按国家）
      const stToday = engine.handleMessage({
        text: "@小六机器人 统计 今日",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(stToday, /----进出库统计------/);
      assert.match(stToday, /AT 10 EUR: 入3 \/ 出2 \/ 余2/);
      assert.match(stToday, /GB 20 GBP: 入1 \/ 出0 \/ 余1/);

      const stCountry = engine.handleMessage({
        text: "@小六机器人 统计 今日 AT 10",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(stCountry, /AT 10 EUR/);
      assert.doesNotMatch(stCountry, /GB 20/);
    });

    await test("6. NAS 本地 CSV 台账落盘核验（order_book / stock_ledger / daily / stats_summary）", async () => {
      const logsDir = path.join(tmpDir, "logs");
      const today = getShanghaiTimeParts().date;
      const orderCsv = fs.readFileSync(path.join(logsDir, "order_book.csv"), "utf8");
      const ledgerCsv = fs.readFileSync(path.join(logsDir, "stock_ledger.csv"), "utf8");
      const dailyCsv = fs.readFileSync(path.join(logsDir, "daily", `${today}.csv`), "utf8");
      const statsCsv = fs.readFileSync(path.join(logsDir, "stats_summary.csv"), "utf8");

      assert.ok(orderCsv.startsWith("\uFEFF"), "CSV 应带 UTF-8 BOM 防 Excel 乱码");
      assert.match(orderCsv, /订单编号/);
      assert.match(orderCsv, /LK\d{12}/);
      assert.match(ledgerCsv, /AT,10,EUR/);
      assert.match(dailyCsv, /GB,20,GBP/);
      assert.match(statsCsv, /月份,系列,国家,面值,货币,入库张数,出库张数/);
      assert.match(statsCsv, /,apple,AT,10,EUR,3,2,2,1,2,/);
    });

    await test("7. 订单号批量唯一性压测（连续生成 200 个无碰撞且符合 LK+12位）", async () => {
      const set = new Set();
      for (let i = 0; i < 200; i++) {
        const no = db.generateOrderNo();
        assert.match(no, /^LK\d{12}$/);
        assert.ok(!set.has(no));
        set.add(no);
      }
    });

    await test("8. WeChatPadPro 报文解包向后兼容", async () => {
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
            Content: { string: "wxid_alice:\n@小六机器人 查询" },
          },
        },
        "wxid_bot_self"
      );
      assert.equal(pascal.length, 1);
      assert.equal(pascal[0].text, "@小六机器人 查询");
    });

    await test("9. HTTP 服务、Win10 桥接转发、统计导出与控制台前端脚本语法校验", async () => {
      const runtimeDbPath = path.join(tmpDir, "http_test.db");
      const runtime = await createBotRuntime({
        BOT_PORT: "0",
        BOT_HOST: "127.0.0.1",
        BOT_DB_PATH: runtimeDbPath,
        MONITOR_DATA_PATH: MONITOR_DATA_PATH,
        WECHAT_MODE: "off",
        BOT_CONSOLE_TOKEN: "",
        BOT_REQUIRE_AT_IN_GROUP: "true",
      });
      await runtime.start();
      try {
        const addr = runtime.server.address();
        const base = `http://127.0.0.1:${addr.port}`;

        // 1) 控制台页面与内联脚本语法检查
        const pageRes = await fetch(`${base}/`);
        assert.equal(pageRes.status, 200);
        const html = await pageRes.text();
        assert.match(html, /Win10 微信桥接/);
        const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch, "控制台页面应包含内联 script");
        new Function(scriptMatch[1]);

        // 2) Win10 桥接心跳
        const hb = await fetch(`${base}/api/bridge/heartbeat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            botName: "小六机器人",
            listenChats: ["Card 库存管理"],
            libName: "wxauto4",
            hostName: "WIN10-VM",
          }),
        }).then((r) => r.json());
        assert.equal(hb.ok, true);

        const health = await fetch(`${base}/health`).then((r) => r.json());
        assert.equal(health.bridgeOnline, true);

        // 3) 桥接消息转发（不 @ 忽略；@机器人 入库+出库+统计正常回复）
        const ignoreResp = await fetch(`${base}/api/bridge/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "Card 库存管理",
            senderName: "LM",
            text: "今天天气不错",
            isGroup: true,
          }),
        }).then((r) => r.json());
        assert.equal(ignoreResp.reply, null);

        const inResp = await fetch(`${base}/api/bridge/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "Card 库存管理",
            senderName: "LM",
            text: "@小六机器人 入库 AT 10 TEST-BRIDGE-01",
            isGroup: true,
          }),
        }).then((r) => r.json());
        assert.match(inResp.reply, /----入库成功------/);
        assert.match(inResp.reply, /订单编号: LK\d{12}/);

        // 4) 统计 API 与 CSV 导出接口
        const statsResp = await fetch(`${base}/api/stats?range=today`).then((r) => r.json());
        assert.equal(statsResp.ok, true);
        assert.equal(statsResp.stats.totals.inCount, 1);
        assert.equal(statsResp.orders.length, 1);

        const csvResp = await fetch(`${base}/api/export/order_book`);
        assert.equal(csvResp.status, 200);
        const csvText = await csvResp.text();
        assert.match(csvText, /LK\d{12}/);

        // 5) 下载 Win10 桥接脚本（自动注入当前地址）
        const batText = await fetch(`${base}/api/bridge/download/start_bridge.bat`).then((r) =>
          r.text()
        );
        assert.match(batText, new RegExp(`127\\.0\\.0\\.1:${addr.port}`));
        const pyText = await fetch(`${base}/api/bridge/download/bridge.py`).then((r) => r.text());
        assert.match(pyText, /WinWeChatBridge/);
      } finally {
        await runtime.stop();
      }
    });

    console.log(`\n🎉 全部 ${passed} 项端到端自测通过！`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\n❌ 测试失败:", err);
  process.exit(1);
});
